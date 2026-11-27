// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ConnectionStatus } from '../lib/types'
import type { TradingMessage } from '../lib/deriv/tradingClient'

const fake = vi.hoisted(() => ({ request: vi.fn(), sync: vi.fn(), status: vi.fn(), listeners: [] as Array<(message: TradingMessage) => void> }))
vi.mock('../lib/deriv/tradingAuth', () => ({ listDerivAccounts: vi.fn(async () => [{ account_id: 'demo', account_type: 'demo', currency: 'USD' }]) }))
vi.mock('../lib/autoTrade/autoApi', () => ({ syncBrowserAutoToVps: fake.sync, fetchVpsAutoStatus: fake.status, postVpsAutoControl: vi.fn() }))
vi.mock('../lib/deriv/tradingClient', async original => ({
  ...await original<typeof import('../lib/deriv/tradingClient')>(),
  DerivTradingClient: class {
    connectionStatus: ConnectionStatus = 'DISCONNECTED'
    status = (_status: ConnectionStatus) => {}
    setStatusHandler(fn: typeof this.status) { this.status = fn }
    subscribe(fn: (message: TradingMessage) => void) { fake.listeners.push(fn); return () => {} }
    async connect() { this.connectionStatus = 'CONNECTED'; this.status('CONNECTED') }
    close() { this.connectionStatus = 'DISCONNECTED'; this.status('DISCONNECTED') }
    request = fake.request
  },
}))
import { recoveryStorageKey, RISE_FALL_PREFS_KEY, useRiseFallTrading } from './useRiseFallTrading'

function preferences(overrides: Record<string, unknown> = {}) {
  localStorage.setItem(RISE_FALL_PREFS_KEY, JSON.stringify({ appId: 'app', token: 'test', accountId: 'demo',
    wantConnected: true, autoEnabled: false, owner: 'browser', ...overrides }))
}
const flush = async () => { await act(async () => {}) }

beforeEach(() => {
  localStorage.clear()
  fake.listeners.length = 0
  fake.sync.mockReset().mockResolvedValue(null)
  fake.status.mockReset().mockResolvedValue(null)
  fake.request.mockReset().mockImplementation(async (payload: TradingMessage) => {
    if (payload.balance) return { balance: { balance: 56, currency: 'USD' } }
    if (payload.portfolio) return { portfolio: { contracts: [] } }
    if (payload.proposal) return { proposal: { id: 'quote', ask_price: payload.amount, payout: Math.floor(Number(payload.amount) * 186) / 100 } }
    if (payload.buy) return { buy: { contract_id: 42, buy_price: payload.price, payout: Number(payload.price) * 1.86 } }
    if (payload.proposal_open_contract) return { proposal_open_contract: { contract_id: payload.contract_id, status: 'open' } }
    return {}
  })
  Object.defineProperty(navigator, 'locks', { configurable: true, value: {
    request: async (_name: string, _options: unknown, run: (lock: object) => Promise<unknown>) => run({}),
  } })
})
afterEach(cleanup)

it('migrates old Touch credentials with full-balance staking and Auto disabled', () => {
  localStorage.setItem('v100_auto_trade_v2_c5', JSON.stringify({ appId: 'app', token: 'test', accountId: 'demo', autoEnabled: true, useFullStake: true, stake: 56 }))
  const { result } = renderHook(() => useRiseFallTrading('R_100'))
  expect(result.current).toMatchObject({ accountId: 'demo', autoEnabled: false, stake: .35, duration: 9, contractType: 'RISE_FALL' })
  expect(fake.request).not.toHaveBeenCalled()
})

it('places a manual Rise/Fall contract and persists one settlement for recovery', async () => {
  preferences()
  const { result } = renderHook(() => useRiseFallTrading('R_100'))
  await flush()
  await act(async () => { await result.current.placeManualTrade('FALL', 'manual') })
  expect(fake.request.mock.calls.find(([payload]) => payload.proposal)![0]).toMatchObject({ contract_type: 'PUT', amount: .35 })
  expect(result.current.recoveryState.pending?.contractId).toBe(42)
  const settled = { proposal_open_contract: { contract_id: 42, status: 'lost', is_sold: 1, profit: -.35 } }
  act(() => { fake.listeners.at(-1)!(settled); fake.listeners.at(-1)!(settled) })
  expect(result.current.recoveryState).toMatchObject({ pending: null, consecutiveLosses: 1, cumulativeLosses: .35 })
  expect(JSON.parse(localStorage.getItem(recoveryStorageKey('demo'))!).cumulativeLosses).toBe(.35)
  expect(result.current.log.filter(row => row.contractId === 42)).toHaveLength(1)
})

it('retains VPS ownership after an ambiguous enable response', async () => {
  preferences()
  fake.sync.mockRejectedValueOnce(new Error('Control request timed out'))
  const { result } = renderHook(() => useRiseFallTrading('R_100'))
  await flush()
  await act(async () => { await result.current.setAutoEnabled(true) })
  expect(result.current.executionOwner).toBe('vps')
  await act(async () => { await result.current.placeManualTrade('RISE', 'blocked') })
  expect(fake.request.mock.calls.some(([payload]) => payload.buy)).toBe(false)
})

it('does not release VPS ownership when disable cannot be confirmed', async () => {
  preferences({ owner: 'vps' })
  const { result } = renderHook(() => useRiseFallTrading('R_100'))
  await flush()
  await act(async () => { await result.current.setAutoEnabled(false) })
  expect(result.current.executionOwner).toBe('vps')
  expect(result.current.error).toContain('unknown')
})

it('keeps an unresolved purchase blocked after the hook remounts', async () => {
  preferences()
  const first = renderHook(() => useRiseFallTrading('R_100'))
  await flush()
  await act(async () => { await first.result.current.placeManualTrade('RISE', 'first') })
  first.unmount()
  const second = renderHook(() => useRiseFallTrading('R_100'))
  await flush()
  await act(async () => { await second.result.current.placeManualTrade('RISE', 'duplicate') })
  expect(fake.request.mock.calls.filter(([payload]) => payload.buy)).toHaveLength(1)
})

it('disconnects the old credential session before allowing a new trade', async () => {
  preferences()
  const { result } = renderHook(() => useRiseFallTrading('R_100'))
  await flush()
  act(() => result.current.setToken('changed-test-token'))
  expect(result.current.status).toBe('DISCONNECTED')
  await act(async () => { await result.current.placeManualTrade('RISE', 'stale-session') })
  expect(fake.request.mock.calls.some(([payload]) => payload.buy)).toBe(false)
})

it('rejects invalid durations and a recovery limit above six', async () => {
  preferences()
  const { result } = renderHook(() => useRiseFallTrading('R_100'))
  await flush()
  act(() => result.current.setDuration(0))
  expect(result.current.duration).toBe(9)
  act(() => result.current.setRecoverySettings({ ...result.current.recoverySettings, maxConsecutiveLosses: 7 }))
  expect(result.current.recoverySettings.maxConsecutiveLosses).toBe(6)
})
