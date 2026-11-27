import { useCallback, useEffect, useRef, useState } from 'react'
import { listDerivAccounts, type DerivAccount } from '../lib/deriv/tradingAuth'
import { DerivTradingClient } from '../lib/deriv/tradingClient'
import { brokerNumber, trackingKey, type TrackedContract } from '../lib/deriv/contractTracking'
import { quoteEconomicsFromProposal, QUOTE_MAX_AGE_SEC, type QuoteDisplay } from '../lib/deriv/quoteEconomics'
import {
  createRecoveryState, DEFAULT_RECOVERY_SETTINGS, normalizeRecoveryState,
  recoveryBlockReason, recoveryStake, type RecoverySettings, type RecoveryState,
} from '../lib/autoTrade/recovery'
import { RiseFallEngine } from '../lib/autoTrade/riseFallEngine'
import {
  fetchVpsAutoStatus, postVpsAutoControl, syncBrowserAutoToVps, type VpsAutoStatus,
} from '../lib/autoTrade/autoApi'
import type { ConnectionStatus } from '../lib/types'
import type { MarketState } from '../lib/deriv/marketFeed'
import type { TradeLogRow, ManualFillInfo } from './useAutoTrade'
import type { RiseFallSignal } from '../lib/strategy/riseFallSignal'

export const RISE_FALL_PREFS_KEY = 'v100_rise_fall_v3'
export const recoveryStorageKey = (account: string) => `v100_rise_fall_recovery:${encodeURIComponent(account)}`
const HISTORY_KEY = 'v100_trade_history_v1'
type Owner = 'browser' | 'vps' | 'checking'
type Prefs = {
  appId: string; token: string; accountId: string; currency: string
  duration: number; durationUnit: 's' | 'm' | 'h' | 'd'; cooldownSec: number
  autoEnabled: boolean; wantConnected: boolean; owner: Owner
  recoverySettings: RecoverySettings
}

function loadPrefs(): Prefs {
  const defaults: Prefs = {
    appId: '', token: '', accountId: '', currency: 'USD', duration: 9, durationUnit: 'm',
    cooldownSec: 0, autoEnabled: false, wantConnected: false, owner: 'browser',
    recoverySettings: { ...DEFAULT_RECOVERY_SETTINGS },
  }
  try {
    const saved = localStorage.getItem(RISE_FALL_PREFS_KEY)
    if (saved) {
      const raw = JSON.parse(saved) as Partial<Prefs>
      return { ...defaults, ...raw, recoverySettings: { ...defaults.recoverySettings, ...raw.recoverySettings } }
    }
    const old = JSON.parse(localStorage.getItem('v100_auto_trade_v2_c5')
      ?? localStorage.getItem('v100_auto_trade_v1') ?? '{}') as Partial<Prefs>
    return {
      ...defaults, appId: old.appId ?? '', token: old.token ?? '', accountId: old.accountId ?? '',
      currency: old.currency ?? 'USD', wantConnected: old.wantConnected === true,
      owner: localStorage.getItem('v100_vps_owns_auto_v1') === '1' ? 'vps' : 'browser',
    }
  } catch { return defaults }
}

function readRecovery(account: string): RecoveryState {
  try { return normalizeRecoveryState(JSON.parse(localStorage.getItem(recoveryStorageKey(account)) ?? 'null'), account) }
  catch { return { ...createRecoveryState(account), haltReason: 'Unable to read saved recovery state' } }
}

function loadHistory(): TradeLogRow[] {
  try {
    const rows = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? '[]')
    return Array.isArray(rows) ? rows.slice(0, 500) : []
  } catch { return [] }
}

export function useRiseFallTrading(symbol: string) {
  const [prefs, setPrefs] = useState(loadPrefs)
  const prefsRef = useRef(prefs)
  const [accounts, setAccounts] = useState<DerivAccount[]>([])
  const [status, setStatus] = useState<ConnectionStatus>('DISCONNECTED')
  const [balance, setBalance] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [recoveryState, setRecoveryState] = useState(() => readRecovery(prefs.accountId))
  const [log, setLog] = useState(loadHistory)
  const [quoteSide, setQuoteSide] = useState<'RISE' | 'FALL' | null>(null)
  const [liveQuote, setLiveQuote] = useState<QuoteDisplay & { key?: string }>({ available: false, reason: 'Quote unavailable' })
  const [cooldownUntil, setCooldownUntil] = useState(0)
  const [now, setNow] = useState(Date.now)
  const engineRef = useRef<RiseFallEngine | null>(null)
  const clientRef = useRef<DerivTradingClient | null>(null)
  const sessionAccount = useRef('')
  const sessionGeneration = useRef(0)
  const tradedSignals = useRef(new Set<string>())
  const toggleBusy = useRef(false)
  const feedRef = useRef<MarketState | null>(null)

  const updatePrefs = useCallback((patch: Partial<Prefs>) => {
    const next = { ...prefsRef.current, ...patch }
    localStorage.setItem(RISE_FALL_PREFS_KEY, JSON.stringify(next))
    prefsRef.current = next
    setPrefs(next)
    return next
  }, [])

  const saveRecovery = useCallback((state: RecoveryState) => {
    localStorage.setItem(recoveryStorageKey(state.accountId), JSON.stringify(state))
    if (state.accountId === prefsRef.current.accountId) setRecoveryState(state)
    const current = prefsRef.current
    if (state.accountId === current.accountId && current.owner === 'browser'
      && current.autoEnabled && !state.pending && recoveryBlockReason(state, current.recoverySettings)) {
      updatePrefs({ autoEnabled: false })
    }
  }, [updatePrefs])

  const saveLog = useCallback((change: (rows: TradeLogRow[]) => TradeLogRow[]) => {
    setLog(previous => {
      const next = change(previous).slice(0, 500)
      try { localStorage.setItem(HISTORY_KEY, JSON.stringify(next)) }
      catch { setError('Unable to save trade history') }
      return next
    })
  }, [])

  const pushLog = useCallback((message: string, ok = false, side: 'RISE' | 'FALL' | 'NO_TRADE' = 'NO_TRADE') => {
    saveLog(rows => [{ id: crypto.randomUUID(), at: Date.now(), signal: side, barrier: '—', ok, message }, ...rows])
  }, [saveLog])

  const onContract = useCallback((row: TrackedContract) => {
    localStorage.setItem(trackingKey(row.accountId, row.contractId), JSON.stringify(row))
    saveLog(rows => {
      const existing = rows.find(item => item.contractId === row.contractId && item.accountId === row.accountId)
      const entry: TradeLogRow = {
        ...existing, id: existing?.id ?? `contract:${row.accountId}:${row.contractId}`,
        at: existing?.at ?? Date.now(), signal: row.side, barrier: row.side,
        contractType: row.contractType, ok: true, contractId: row.contractId,
        buyPrice: row.buyPrice, payout: row.payout, entrySpot: row.entrySpot,
        profit: row.profit, settled: row.settled, source: row.source,
        accountId: row.accountId, attemptId: row.attemptId ?? undefined,
        message: row.settled ? `Rise/Fall ${row.status}` : `Bought Rise/Fall ${row.side}`,
      }
      return existing ? rows.map(item => item === existing ? entry : item) : [entry, ...rows]
    })
    if (row.settled) setCooldownUntil(Date.now() + prefsRef.current.cooldownSec * 1000)
  }, [saveLog])

  const connect = useCallback(async () => {
    const p = prefsRef.current
    if (!p.appId.trim() || !p.token.trim() || !p.accountId.trim()) {
      setError('Enter App ID, API token and account first')
      return
    }
    const generation = ++sessionGeneration.current
    engineRef.current?.dispose()
    clientRef.current?.close()
    const client = new DerivTradingClient(p.token.trim(), p.appId.trim(), p.accountId)
    clientRef.current = client
    sessionAccount.current = p.accountId
    const engine = new RiseFallEngine({
      client, accountId: p.accountId,
      load: () => readRecovery(p.accountId), save: saveRecovery,
      settings: () => ({ ...prefsRef.current.recoverySettings, symbol,
        currency: prefsRef.current.currency, duration: prefsRef.current.duration, durationUnit: prefsRef.current.durationUnit }),
      onContract, onError: message => { if (generation === sessionGeneration.current) setError(message) },
    })
    engineRef.current = engine
    client.setStatusHandler(next => {
      if (generation !== sessionGeneration.current) return
      setStatus(next)
      if (next === 'CONNECTED') void engine.refresh().catch(err => setError(String(err)))
    })
    setBusy(true)
    setError(null)
    try {
      updatePrefs({ wantConnected: true })
      await client.connect()
      if (generation !== sessionGeneration.current) return
      const response = await client.request({ balance: 1 })
      const data = response.balance as { balance?: unknown; currency?: string } | undefined
      setBalance(brokerNumber(data?.balance))
      if (data?.currency) updatePrefs({ currency: data.currency })
      await engine.refresh()
    } catch (err) { if (generation === sessionGeneration.current) setError(String(err)) }
    finally { if (generation === sessionGeneration.current) setBusy(false) }
  }, [symbol, onContract, saveRecovery, updatePrefs])

  const loadAccounts = useCallback(async () => {
    const p = prefsRef.current
    setBusy(true)
    try {
      const rows = await listDerivAccounts(p.token.trim(), p.appId.trim())
      setAccounts(rows)
      // Never silently move an enabled strategy onto a different account.
      if (!p.accountId) {
        const selected = rows.find(row => row.account_type?.toLowerCase() === 'demo') ?? rows[0]
        if (selected) updatePrefs({ accountId: selected.account_id, currency: selected.currency || 'USD', autoEnabled: false })
      }
    } catch (err) { setError(String(err)) }
    finally { setBusy(false) }
  }, [updatePrefs])

  const mirrorRemote = useCallback((remote: VpsAutoStatus) => {
    if (remote.protocolVersion !== 3 || remote.accountId !== prefsRef.current.accountId || !remote.recoveryState) {
      throw new Error('The VPS needs the Rise/Fall update and matching account before execution can transfer')
    }
    saveRecovery(normalizeRecoveryState(remote.recoveryState, remote.accountId))
    if (remote.autoEnabled === false && prefsRef.current.owner === 'vps' && prefsRef.current.autoEnabled) {
      updatePrefs({ autoEnabled: false })
    }
    if (remote.cooldownLeftSec) setCooldownUntil(Date.now() + remote.cooldownLeftSec * 1000)
    if (remote.log) saveLog(rows => {
      const merged = new Map(rows.map(row => [row.id, row]))
      for (const item of remote.log!) merged.set(item.id, item as TradeLogRow)
      return [...merged.values()].sort((a, b) => b.at - a.at)
    })
  }, [saveRecovery, saveLog, updatePrefs])

  const setAutoEnabled = useCallback(async (enabled: boolean) => {
    if (toggleBusy.current) return
    toggleBusy.current = true
    const p = prefsRef.current
    try {
      updatePrefs({ autoEnabled: false, owner: 'checking' })
      if (!navigator.locks) throw new Error('Use a current browser with Web Locks to coordinate trading')
      const remote = await navigator.locks.request(`deriv-rise-fall:${p.accountId}`, { mode: 'exclusive' }, () => syncBrowserAutoToVps(enabled, {
        appId: p.appId, token: p.token, accountId: p.accountId,
        protocolVersion: 3, contractType: 'RISE_FALL', strategyId: 'C5_REACTOR',
        stake: p.recoverySettings.baseStake, ...p.recoverySettings,
        duration: p.duration, durationUnit: p.durationUnit, currency: p.currency,
        cooldownSec: p.cooldownSec, cooldownUntil, symbol,
        recoveryState: readRecovery(p.accountId),
      }))
      if (remote) {
        mirrorRemote(remote)
        updatePrefs({ autoEnabled: enabled && remote.autoEnabled === true, owner: enabled ? 'vps' : 'browser' })
      } else {
        if (p.owner !== 'browser') throw new Error('VPS status is unknown. Browser trading remains blocked until the worker confirms it stopped.')
        updatePrefs({ autoEnabled: enabled, owner: 'browser' })
      }
      setError(null)
      pushLog(enabled ? 'Rise/Fall Auto enabled' : 'Auto disabled', true)
    } catch (err) {
      // A remote control request may have succeeded even if its response was lost.
      updatePrefs({ autoEnabled: false, owner: 'vps' })
      setError(String(err))
    } finally { toggleBusy.current = false }
  }, [updatePrefs, cooldownUntil, symbol, mirrorRemote, pushLog])

  const disconnect = useCallback(async () => {
    await setAutoEnabled(false)
    updatePrefs({ wantConnected: false })
    ++sessionGeneration.current
    engineRef.current?.dispose()
    clientRef.current?.close()
    engineRef.current = null
    clientRef.current = null
    setStatus('DISCONNECTED')
    setBalance(null)
  }, [setAutoEnabled, updatePrefs])

  const closeSession = useCallback(() => {
    ++sessionGeneration.current
    engineRef.current?.dispose()
    clientRef.current?.close()
  }, [])
  const initialConnect = useRef(connect)
  useEffect(() => {
    if (prefsRef.current.wantConnected) void initialConnect.current()
    return closeSession
  }, [closeSession])

  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (event.key === recoveryStorageKey(prefsRef.current.accountId)) setRecoveryState(readRecovery(prefsRef.current.accountId))
      if (event.key === RISE_FALL_PREFS_KEY) {
        const next = loadPrefs(); prefsRef.current = next; setPrefs(next)
        setRecoveryState(readRecovery(next.accountId))
      }
    }
    window.addEventListener('storage', changed)
    return () => window.removeEventListener('storage', changed)
  }, [])

  useEffect(() => {
    let stopped = false
    let polling = false
    const poll = async () => {
      if (polling) return
      polling = true
      try {
        const p = prefsRef.current
        if (p.owner === 'vps') {
          const remote = await fetchVpsAutoStatus()
          if (remote && !stopped) mirrorRemote(remote)
        } else if (p.owner === 'browser' && clientRef.current?.connectionStatus === 'CONNECTED') {
          await engineRef.current?.refresh()
          const response = await clientRef.current.request({ balance: 1 })
          if (!stopped) setBalance(brokerNumber((response.balance as { balance?: unknown })?.balance))
        }
      } catch (err) { if (!stopped) setError(String(err)) }
      finally { polling = false }
    }
    const interval = setInterval(() => { setNow(Date.now()); void poll() }, 3000)
    return () => { stopped = true; clearInterval(interval) }
  }, [mirrorRemote])

  const execute = useCallback(async (
    side: 'RISE' | 'FALL', source: 'auto' | 'manual', attemptId: string, expiresAt?: number,
  ): Promise<ManualFillInfo[]> => {
    const engine = engineRef.current
    const account = prefsRef.current.accountId
    const guard = () => {
      const p = prefsRef.current
      if (p.owner !== 'browser') throw new Error('The VPS owns execution. Stop VPS Auto before placing a browser trade.')
      if (source === 'auto' && !p.autoEnabled) throw new Error('Auto is OFF')
      if (source === 'auto') {
        const feed = feedRef.current
        if (!feed?.ready || feed.status !== 'CONNECTED' || feed.lastTickEpoch == null
          || Math.abs(Date.now() / 1000 - feed.lastTickEpoch) > 10) throw new Error('Market feed is stale')
      }
      if (account !== p.accountId || sessionAccount.current !== account || engine !== engineRef.current) throw new Error('Account connection changed')
      if (clientRef.current?.connectionStatus !== 'CONNECTED') throw new Error('Trading socket is disconnected')
      if (Date.now() < cooldownUntil) throw new Error('Waiting for the post-settlement cooldown')
      if (expiresAt != null && Date.now() / 1000 > expiresAt) throw new Error('Signal expired before purchase')
    }
    try {
      guard()
      if (!engine) throw new Error('Connect the trading account first')
      if (!navigator.locks) throw new Error('This browser needs Web Locks for coordinated trading. Use a current browser or the VPS worker.')
      setBusy(true)
      const result = await navigator.locks.request(`deriv-rise-fall:${account}`, { ifAvailable: true }, async lock => {
        if (!lock) throw new Error('Another browser tab is preparing an account trade')
        const row = await engine.execute(side, { attemptId, source, beforeBuy: guard })
        return row
      })
      setError(null)
      return [{ side, contractId: result.contractId, accountId: account, currency: result.currency,
        absoluteBarrier: null, barrier: side, buyPrice: result.buyPrice, payout: result.payout, entrySpot: result.entrySpot }]
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setError(message)
      pushLog(message, false, side)
      return []
    } finally { setBusy(false) }
  }, [cooldownUntil, pushLog])

  const onSignal = useCallback(async (signal: RiseFallSignal, feedReady: boolean, tickEpoch: number | null) => {
    if (!signal.qualified || !signal.side || signal.candleTime == null || !feedReady) return
    if (!prefsRef.current.autoEnabled || prefsRef.current.owner !== 'browser') return
    const expiresAt = signal.candleTime + 70
    if (tickEpoch == null || tickEpoch > expiresAt || Date.now() / 1000 > expiresAt) return
    const key = `${prefsRef.current.accountId}:${signal.candleTime}:${signal.side}`
    if (tradedSignals.current.has(key)) return
    tradedSignals.current.add(key)
    await execute(signal.side, 'auto', crypto.randomUUID(), expiresAt)
  }, [execute])

  const quoteKey = JSON.stringify([prefs.accountId, prefs.duration, prefs.durationUnit, prefs.currency,
    prefs.recoverySettings, recoveryState.cumulativeLosses, recoveryState.consecutiveLosses, recoveryState.pending, quoteSide])
  useEffect(() => {
    let cancelled = false
    let running = false
    const update = async () => {
      if (running || !quoteSide || !engineRef.current || status !== 'CONNECTED') return
      running = true
      try {
        const quote = await engineRef.current.quote(quoteSide)
        if (!cancelled) setLiveQuote({ ...quoteEconomicsFromProposal({ ...quote, nowSec: Date.now() / 1000 }), key: quoteKey })
      } catch { if (!cancelled) setLiveQuote({ available: false, reason: 'Quote unavailable' }) }
      finally { running = false }
    }
    void update()
    const interval = setInterval(() => void update(), 3000)
    return () => { cancelled = true; clearInterval(interval) }
  }, [quoteKey, quoteSide, status])

  const resetRecovery = useCallback(async () => {
    try {
      if (!navigator.locks) throw new Error('Use a current browser with Web Locks to coordinate trading')
      setBusy(true)
      await navigator.locks.request(`deriv-rise-fall:${prefsRef.current.accountId}`, { ifAvailable: true }, async lock => {
      if (!lock) throw new Error('Another browser tab is preparing an account trade')
      const p = prefsRef.current
      const state = readRecovery(p.accountId)
      if (p.owner === 'checking' || p.autoEnabled || state.pending) throw new Error('Stop Auto and settle the pending contract before starting a new cycle')
      const remote = await fetchVpsAutoStatus()
      if (remote) {
        const result = await postVpsAutoControl('/control/reset-recovery', { accountId: p.accountId })
        mirrorRemote(result)
      } else {
        if (p.owner !== 'browser') throw new Error('Confirm the VPS stopped before resetting recovery')
        if (!clientRef.current || clientRef.current.connectionStatus !== 'CONNECTED') throw new Error('Connect before reconciling and resetting a cycle')
        await engineRef.current?.refresh()
        const portfolio = await clientRef.current.request({ portfolio: 1 })
        const contracts = (portfolio.portfolio as { contracts?: unknown[] })?.contracts
        if (!Array.isArray(contracts) || contracts.length) throw new Error('Settle open account contracts before resetting')
        const latest = readRecovery(p.accountId)
        if (latest.pending || prefsRef.current.owner !== 'browser' || prefsRef.current.autoEnabled
          || prefsRef.current.accountId !== p.accountId) throw new Error('Account state changed during reset')
        saveRecovery({ ...createRecoveryState(p.accountId), settledContractIds: latest.settledContractIds })
      }
      })
      setError(null)
    } catch (err) { setError(String(err)) }
    finally { setBusy(false) }
  }, [saveRecovery, mirrorRemote])

  let nextStake: number | null = null
  try { nextStake = recoveryStake(recoveryState, prefs.recoverySettings, prefs.recoverySettings.minNetReturn) } catch { /* paused */ }
  const blockReason = recoveryBlockReason(recoveryState, prefs.recoverySettings)
    ?? (prefs.owner !== 'browser' ? 'VPS execution owns this account' : null)
  const changeSetting = (patch: Partial<Prefs>) => {
    if (busy || prefsRef.current.autoEnabled || readRecovery(prefsRef.current.accountId).pending || prefsRef.current.owner !== 'browser') {
      setError('Stop Auto and finish the current trade before changing settings')
      return
    }
    try {
      if (patch.recoverySettings) {
        const reason = recoveryBlockReason(createRecoveryState(), patch.recoverySettings)
        if (reason || patch.recoverySettings.baseStake < .35) throw new Error(reason || 'Starting stake must be at least 0.35')
      }
      if (patch.duration != null && (!Number.isSafeInteger(patch.duration) || patch.duration <= 0)) throw new Error('Expiry must be a positive whole number')
      if (patch.cooldownSec != null && (!Number.isSafeInteger(patch.cooldownSec) || patch.cooldownSec < 0)) throw new Error('Wait time must be a nonnegative whole number')
      if (patch.accountId != null || patch.token != null || patch.appId != null) {
        closeSession()
        engineRef.current = null
        clientRef.current = null
        setStatus('DISCONNECTED')
        setBalance(null)
        patch = { ...patch, wantConnected: false }
      }
      updatePrefs(patch)
      if (patch.accountId != null) setRecoveryState(readRecovery(patch.accountId))
      setError(null)
    } catch (err) { setError(String(err)) }
  }

  return {
    ...prefs, accounts, status, balance, busy, error, log, currency: prefs.currency,
    recoveryState, recoverySettings: prefs.recoverySettings, nextStake, blockReason,
    executionOwner: prefs.owner, contractType: 'RISE_FALL' as const,
    cooldownUntil, cooldownLeft: Math.max(0, Math.ceil((cooldownUntil - now) / 1000)),
    stake: prefs.recoverySettings.baseStake,
    setAppId: (appId: string) => changeSetting({ appId }),
    setToken: (token: string) => changeSetting({ token }),
    setAccountId: (accountId: string) => changeSetting({ accountId, autoEnabled: false }),
    setDuration: (duration: number) => changeSetting({ duration }),
    setDurationUnit: (durationUnit: Prefs['durationUnit']) => changeSetting({ durationUnit }),
    setCooldownSec: (cooldownSec: number) => changeSetting({ cooldownSec }),
    setRecoverySettings: (settings: RecoverySettings) => changeSetting({ recoverySettings: settings }),
    setAutoEnabled, connect, disconnect, loadAccounts, resetRecovery, onSignal, setQuoteSide,
    updateMarket: useCallback((market: MarketState) => { feedRef.current = market }, []),
    quoteForSide: (side: 'RISE' | 'FALL' | null): QuoteDisplay => {
      if (side !== quoteSide || !side || !liveQuote.available || liveQuote.key !== quoteKey
        || status !== 'CONNECTED' || Date.now() / 1000 - liveQuote.responseEpoch > QUOTE_MAX_AGE_SEC) {
        return { available: false, reason: 'Quote unavailable' }
      }
      return liveQuote
    },
    placeManualTrade: (side: 'RISE' | 'FALL', attemptId: string) => execute(side, 'manual', attemptId),
    clearTradeHistory: () => saveLog(() => []),
  }
}
