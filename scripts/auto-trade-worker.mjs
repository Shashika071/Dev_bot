/** Rise/Fall worker. Browser and VPS share the same signal and recovery engine. */
import { createServer } from 'node:http'
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, openSync, closeSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { createServer as createViteServer } from 'vite'
import WebSocket from 'ws'

globalThis.WebSocket = WebSocket
const dataRoot = process.env.AUTO_TRADE_DATA_ROOT || join(process.cwd(), 'auto-trade-data')
const port = Number(process.env.AUTO_TRADE_API_PORT || 8788)
const host = process.env.AUTO_TRADE_API_HOST || '127.0.0.1'
const apiToken = String(process.env.AUTO_TRADE_API_TOKEN || '').trim()
const allowInsecure = process.env.AUTO_TRADE_ALLOW_INSECURE === 'true'
mkdirSync(dataRoot, { recursive: true })
const lockPath = join(dataRoot, 'worker.lock')
try {
  const descriptor = openSync(lockPath, 'wx')
  writeFileSync(descriptor, String(process.pid))
  closeSync(descriptor)
} catch {
  const priorPid = Number(readFileSync(lockPath, 'utf8'))
  let running = true
  try { process.kill(priorPid, 0) } catch (error) { if (error.code === 'ESRCH') running = false }
  if (running) throw new Error('An Auto worker already owns this data directory')
  unlinkSync(lockPath)
  const descriptor = openSync(lockPath, 'wx')
  writeFileSync(descriptor, String(process.pid))
  closeSync(descriptor)
}
process.on('exit', () => {
  try { if (readFileSync(lockPath, 'utf8') === String(process.pid)) unlinkSync(lockPath) } catch { /* already removed */ }
})
const vite = await createViteServer({
  root: process.cwd(), configFile: false, logLevel: 'error',
  server: { middlewareMode: true, hmr: false }, appType: 'custom',
})
const { sanitizeServerAutoSettings, credentialsReady, publicServerAutoSettings } =
  await vite.ssrLoadModule('/src/lib/autoTrade/serverSettings.ts')
const { authorizeAutoApiRequest, readAutoApiTokenFromHeaders } =
  await vite.ssrLoadModule('/src/lib/autoTrade/autoApiAuth.ts')
const { createRecoveryState, normalizeRecoveryState, recoveryBlockReason } =
  await vite.ssrLoadModule('/src/lib/autoTrade/recovery.ts')
const { RiseFallEngine } = await vite.ssrLoadModule('/src/lib/autoTrade/riseFallEngine.ts')
const { DerivTradingClient } = await vite.ssrLoadModule('/src/lib/deriv/tradingClient.ts')
const { MarketFeed } = await vite.ssrLoadModule('/src/lib/deriv/marketFeed.ts')
const { DerivPublicClient } = await vite.ssrLoadModule('/src/lib/deriv/websocket.ts')
const { evaluateRiseFallSignal } = await vite.ssrLoadModule('/src/lib/strategy/riseFallSignal.ts')

function atomicWrite(path, value) {
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600, flush: true })
  renameSync(temporary, path)
}
function readJson(path, fallback) {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : fallback
}
const settingsPath = join(dataRoot, 'settings.json')
const logPath = join(dataRoot, 'trades-v3.json')
const disk = readJson(settingsPath, {})
let settings = sanitizeServerAutoSettings({
  ...disk,
  appId: process.env.AUTO_TRADE_APP_ID || disk.appId,
  token: process.env.AUTO_TRADE_TOKEN || disk.token,
  accountId: process.env.AUTO_TRADE_ACCOUNT_ID || disk.accountId,
})
atomicWrite(settingsPath, settings)
let log = readJson(logPath, [])
let client = null
let engine = null
let connecting = null
let currentOrder = null
let controlBusy = false
let market = null
let lastError = null
let lastSignal = null
const seen = new Set()
const recoveryPath = account => join(dataRoot, `recovery-${encodeURIComponent(account)}.json`)
function loadRecovery(account = settings.accountId) {
  try { return normalizeRecoveryState(readJson(recoveryPath(account), null), account) }
  catch { return { ...createRecoveryState(account), haltReason: 'Recovery file cannot be read. Reconcile the account before trading.' } }
}
function saveRecovery(state) { atomicWrite(recoveryPath(state.accountId), state) }
function saveSettings(next) {
  const sanitized = sanitizeServerAutoSettings(next)
  atomicWrite(settingsPath, sanitized)
  settings = sanitized
}
function event(message, ok = false, side = 'NO_TRADE') {
  log = [{ id: `vps:${Date.now()}:${Math.random()}`, at: Date.now(), signal: side, barrier: '—', ok, message }, ...log].slice(0, 500)
  atomicWrite(logPath, log)
}
function contractChanged(row) {
  const existing = log.find(item => item.contractId === row.contractId && item.accountId === row.accountId)
  const updated = {
    ...existing, ...row, id: existing?.id || `contract:${row.accountId}:${row.contractId}`,
    at: existing?.at || Date.now(), signal: row.side, barrier: row.side, ok: true,
    message: row.settled ? `Rise/Fall ${row.status}` : `Bought Rise/Fall ${row.side}`,
  }
  log = existing ? log.map(item => item === existing ? updated : item) : [updated, ...log].slice(0, 500)
  atomicWrite(logPath, log)
  if (row.settled && row.accountId === settings.accountId) {
    saveSettings({ ...settings, cooldownUntil: Date.now() + settings.cooldownSec * 1000 })
  }
}
function payload() {
  return {
    ok: true, worker: 'autotrade', protocolVersion: 3, contractType: 'RISE_FALL',
    accountId: settings.accountId, symbol: settings.symbol, recoveryState: loadRecovery(),
    autoEnabled: settings.autoEnabled, credentialsReady: credentialsReady(settings),
    tradeStatus: client?.connectionStatus || 'DISCONNECTED', feedHealthy: market?.ready === true,
    settings: publicServerAutoSettings(settings), lastError, lastSignal, log: log.slice(0, 50),
    cooldownLeftSec: Math.max(0, Math.ceil((settings.cooldownUntil - Date.now()) / 1000)),
    candleCount: market?.candles.length || 0,
  }
}
async function connectTrade() {
  if (connecting) return connecting
  if (!credentialsReady(settings)) return
  if (client?.connectionStatus === 'CONNECTED') return
  connecting = (async () => {
    engine?.dispose()
    client?.close()
    const account = settings.accountId
    const next = new DerivTradingClient(settings.token, settings.appId, account)
    client = next
    const nextEngine = new RiseFallEngine({
      client: next, accountId: account, load: () => loadRecovery(account), save: saveRecovery,
      settings: () => settings, onContract: contractChanged,
      onError: message => { lastError = message },
    })
    engine = nextEngine
    next.setStatusHandler(status => {
      if (client === next && status === 'CONNECTED') void nextEngine.refresh().catch(error => { lastError = String(error) })
    })
    await next.connect()
    await nextEngine.refresh()
  })()
  try { await connecting } finally { connecting = null }
}
function mergeRecovery(account, incomingRaw) {
  const current = loadRecovery(account)
  if (incomingRaw == null) return current
  const incoming = normalizeRecoveryState(incomingRaw, account)
  if (incoming.haltReason) throw new Error(incoming.haltReason)
  if (current.haltReason) throw new Error(current.haltReason)
  if (JSON.stringify(current) === JSON.stringify(incoming)) return current
  const pristine = state => !state.pending && !state.cumulativeLosses && !state.consecutiveLosses && !state.settledContractIds.length
  if (pristine(current)) return incoming
  if (pristine(incoming)) return current
  const extendsCurrent = current.settledContractIds.every(id => incoming.settledContractIds.includes(id))
  const newSettlements = incoming.settledContractIds.length > current.settledContractIds.length
  if (extendsCurrent && newSettlements && (!current.pending || incoming.settledContractIds.includes(current.pending.contractId))) return incoming
  const serverIsNewer = incoming.settledContractIds.every(id => current.settledContractIds.includes(id))
    && current.settledContractIds.length > incoming.settledContractIds.length
  if (serverIsNewer && !incoming.pending) return current
  throw new Error('Browser and VPS recovery histories conflict. Stop both and reconcile before transferring execution.')
}

const feed = new MarketFeed(new DerivPublicClient(process.env.VITE_DERIV_PUBLIC_WS || 'wss://api.derivws.com/trading/v1/options/ws/public'))
feed.subscribe((snapshot, feedEvent) => {
  market = snapshot
  if (!feedEvent || feedEvent.type !== 'candle_close' || !snapshot.ready || !settings.autoEnabled || currentOrder || controlBusy) return
  const signal = evaluateRiseFallSignal(snapshot.candles)
  if (!signal.qualified || !signal.side || signal.candleTime !== feedEvent.candle.time) return
  const expiresAt = signal.candleTime + 70
  const key = `${settings.accountId}:${signal.candleTime}:${signal.side}`
  if (seen.has(key) || Date.now() / 1000 > expiresAt || (snapshot.lastTickEpoch ?? Infinity) > expiresAt) return
  seen.add(key)
  if (seen.size > 1000) seen.delete(seen.values().next().value)
  lastSignal = { side: signal.side, candleTime: signal.candleTime, source: 'closed', at: Date.now(), expiresAt }
  currentOrder = (async () => {
    try {
      await connectTrade()
      if (!engine) throw new Error('Trading connection unavailable')
      const account = settings.accountId
      const currentEngine = engine
      await engine.execute(signal.side, {
        source: 'auto', attemptId: `vps:${Date.now()}:${signal.candleTime}`,
        beforeBuy: () => {
          if (!settings.autoEnabled || settings.accountId !== account || engine !== currentEngine) throw new Error('Auto settings changed')
          if (Date.now() < settings.cooldownUntil) throw new Error('Post-settlement cooldown is active')
          if (!market?.ready || market.status !== 'CONNECTED' || market.lastTickEpoch == null
            || Math.abs(Date.now() / 1000 - market.lastTickEpoch) > 10) throw new Error('Market feed is stale')
          if (Date.now() / 1000 > expiresAt) throw new Error('Signal expired before purchase')
        },
      })
      lastError = null
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
      event(lastError, false, signal.side)
    }
  })().finally(() => { currentOrder = null })
})

const server = createServer(async (request, response) => {
  const send = (code, body) => {
    response.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    response.end(JSON.stringify(body))
  }
  const path = new URL(request.url || '/', 'http://localhost').pathname
  if (path === '/health') return send(200, { ok: true, protocolVersion: 3 })
  const authorized = authorizeAutoApiRequest(readAutoApiTokenFromHeaders(request.headers), apiToken, allowInsecure)
  if (!authorized.ok) return send(authorized.status, { ok: false, error: authorized.error })
  if (request.method === 'GET' && path === '/status') return send(200, payload())
  if (request.method !== 'POST') return send(404, { ok: false, error: 'Unknown endpoint' })
  if (controlBusy) return send(409, { ok: false, error: 'Another control request is still in progress' })
  controlBusy = true
  try {
    let raw = ''
    for await (const chunk of request) {
      raw += chunk
      if (raw.length > 1_000_000) throw new Error('Request is too large')
    }
    const body = raw ? JSON.parse(raw) : {}
    if (path === '/control/disable') {
      saveSettings({ ...settings, autoEnabled: false })
      await currentOrder
      await connecting
    } else if (path === '/control/settings') {
      if (settings.autoEnabled || currentOrder) throw new Error('Disable Auto before transferring settings')
      await connecting
      if (body.protocolVersion !== 3 || body.contractType !== 'RISE_FALL' || body.strategyId !== 'C5_REACTOR') throw new Error('Rise/Fall protocol 3 is required')
      if (body.symbol && body.symbol !== 'R_100') throw new Error('This strategy currently uses R_100')
      if (loadRecovery().pending && body.accountId !== settings.accountId) throw new Error('Settle the current account before switching')
      const next = sanitizeServerAutoSettings({ ...body, autoEnabled: false })
      const merged = mergeRecovery(next.accountId, body.recoveryState)
      saveRecovery(merged)
      engine?.dispose()
      client?.close()
      engine = null
      client = null
      saveSettings(next)
    } else if (path === '/control/enable') {
      if (!credentialsReady(settings)) throw new Error('Trading credentials are incomplete')
      await connectTrade()
      const recovery = loadRecovery()
      if (!recovery.pending) {
        const reason = recoveryBlockReason(recovery, settings)
        if (reason) throw new Error(reason)
      }
      saveSettings({ ...settings, autoEnabled: true })
    } else if (path === '/control/reset-recovery') {
      if (settings.autoEnabled || currentOrder || body.accountId !== settings.accountId) throw new Error('Stop Auto on the selected account before resetting')
      await connectTrade()
      await engine?.refresh()
      const old = loadRecovery()
      if (old.pending) throw new Error('A purchase is still awaiting settlement or reconciliation')
      const portfolio = await client.request({ portfolio: 1 })
      if (!Array.isArray(portfolio.portfolio?.contracts) || portfolio.portfolio.contracts.length) throw new Error('Settle open contracts before resetting')
      saveRecovery({ ...createRecoveryState(settings.accountId), settledContractIds: old.settledContractIds })
    } else return send(404, { ok: false, error: 'Unknown endpoint' })
    return send(200, payload())
  } catch (error) {
    return send(409, { ok: false, error: error instanceof Error ? error.message : String(error) })
  } finally { controlBusy = false }
})
await new Promise((resolve, reject) => {
  server.once('error', reject)
  server.listen(port, host, resolve)
})
feed.start()
let polling = false
const poll = setInterval(async () => {
  if (polling || currentOrder || controlBusy || !credentialsReady(settings)) return
  polling = true
  try {
    await connectTrade()
    await engine?.refresh()
    const state = loadRecovery()
    if (settings.autoEnabled && !state.pending && recoveryBlockReason(state, settings)) {
      saveSettings({ ...settings, autoEnabled: false })
    }
  } catch (error) { lastError = String(error) }
  finally { polling = false }
}, 3000)
console.log(`Rise/Fall worker listening on ${host}:${port}. Auto ${settings.autoEnabled ? 'ON' : 'OFF'}.`)
async function stop() {
  saveSettings({ ...settings, autoEnabled: false })
  clearInterval(poll)
  feed.stop()
  await currentOrder
  engine?.dispose()
  client?.close()
  server.close()
  await vite.close()
  process.exit(0)
}
process.on('SIGTERM', () => void stop())
process.on('SIGINT', () => void stop())
