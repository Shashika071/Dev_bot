import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RiseFallEngine } from './riseFallEngine'
import { createRecoveryState, DEFAULT_RECOVERY_SETTINGS, type RecoveryState } from './recovery'
import { BrokerRequestError, type DerivTradingClient, type TradingMessage } from '../deriv/tradingClient'

function fixture(initial?: RecoveryState) {
  let state = initial ?? createRecoveryState('demo')
  let listener: (message: TradingMessage) => void = () => {}
  let id = 10
  const records: TradingMessage[] = []
  const request = vi.fn(async (payload: TradingMessage): Promise<TradingMessage> => {
    if (payload.portfolio) return { portfolio: { contracts: [] } }
    if (payload.balance) return { balance: { balance: 56, currency: 'USD' } }
    if (payload.proposal) return { proposal: { id: 'proposal', ask_price: payload.amount, payout: Math.floor(Number(payload.amount) * 186) / 100 } }
    if (payload.buy) return { buy: { contract_id: ++id, buy_price: payload.price, payout: Number(payload.price) * 1.86 } }
    if (payload.proposal_open_contract) return { proposal_open_contract: { contract_id: payload.contract_id, status: 'open' } }
    if (payload.statement) return { statement: { transactions: [] } }
    throw new Error('Unexpected request')
  })
  const client = { request, subscribe: (fn: typeof listener) => { listener = fn; return () => {} } } as unknown as DerivTradingClient
  const engine = new RiseFallEngine({ client, accountId: 'demo', load: () => state,
    save: value => { state = value }, settings: () => ({ ...DEFAULT_RECOVERY_SETTINGS, symbol: 'R_100', currency: 'USD', duration: 9, durationUnit: 'm' }),
    onContract: row => records.push(row), onError: () => {},
  })
  return { engine, request, state: () => state, emit: (message: TradingMessage) => listener(message), records }
}

beforeEach(() => { vi.useRealTimers() })
const execute = (test: ReturnType<typeof fixture>, side: 'RISE' | 'FALL' = 'RISE') =>
  test.engine.execute(side, { attemptId: crypto.randomUUID(), source: 'auto', beforeBuy: () => {} })

describe('Rise/Fall execution', () => {
  it('buys CALL/PUT without a Touch barrier and waits for broker settlement', async () => {
    const test = fixture()
    const fill = await execute(test)
    const proposal = test.request.mock.calls.find(([request]) => request.proposal)![0]
    expect(proposal).toMatchObject({ contract_type: 'CALL', amount: .35, duration: 9, duration_unit: 'm' })
    expect(proposal).not.toHaveProperty('barrier')
    await expect(execute(test)).rejects.toThrow(/settlement/)
    test.emit({ proposal_open_contract: { contract_id: fill.contractId, status: 'lost', is_sold: 1, profit: -.35 } })
    test.emit({ proposal_open_contract: { contract_id: fill.contractId, status: 'lost', is_sold: 1, profit: -.35 } })
    expect(test.state()).toMatchObject({ cumulativeLosses: .35, consecutiveLosses: 1, pending: null })
    await execute(test, 'FALL')
    const proposals = test.request.mock.calls.filter(([request]) => request.proposal)
    expect(proposals.at(-1)![0]).toMatchObject({ contract_type: 'PUT', amount: .76 })
  })

  it('blocks a purchase when any existing account contract is open', async () => {
    const test = fixture()
    test.request.mockResolvedValueOnce({ portfolio: { contracts: [{ contract_type: 'ONETOUCH' }] } })
    await expect(execute(test)).rejects.toThrow(/still open/)
    expect(test.request.mock.calls.some(([payload]) => payload.buy)).toBe(false)
  })

  it('persists an ambiguous buy and accepts its late tagged confirmation', async () => {
    const test = fixture()
    const original = test.request.getMockImplementation()!
    test.request.mockImplementation(async payload => {
      if (payload.buy) throw new Error('Request buy timed out')
      return original(payload)
    })
    await expect(execute(test)).rejects.toThrow(/timed out/)
    const pending = test.state().pending!
    expect(pending.contractId).toBeNull()
    test.emit({ buy: { contract_id: 90, buy_price: .35 }, echo_req: { passthrough: { recoveryAttemptId: pending.attemptId } } })
    expect(test.state().pending?.contractId).toBe(90)
  })

  it('clears only an explicitly rejected purchase', async () => {
    const test = fixture()
    const original = test.request.getMockImplementation()!
    test.request.mockImplementation(async payload => {
      if (payload.buy) throw new BrokerRequestError('Rejected', 'InvalidProposal')
      return original(payload)
    })
    await expect(execute(test)).rejects.toThrow('Rejected')
    expect(test.state().pending).toBeNull()
  })

  it('stops before buy when a slow quote outlives the signal', async () => {
    const test = fixture()
    let checks = 0
    await expect(test.engine.execute('RISE', { attemptId: 'expired', source: 'auto', beforeBuy: () => {
      if (++checks > 1) throw new Error('Signal expired')
    } })).rejects.toThrow('expired')
    expect(test.request.mock.calls.some(([payload]) => payload.buy)).toBe(false)
    expect(test.state().pending).toBeNull()
  })

  it('settles a known pending contract after restart without double counting', async () => {
    const state = { ...createRecoveryState('demo'), pending: { attemptId: 'old', contractId: 8, stake: .35, startedAt: 1 } }
    const test = fixture(state)
    const original = test.request.getMockImplementation()!
    test.request.mockImplementation(async payload => payload.proposal_open_contract
      ? { proposal_open_contract: { contract_id: 8, is_sold: 1, status: 'lost', profit: -.35 } }
      : original(payload))
    await test.engine.refresh()
    await test.engine.refresh()
    expect(test.state()).toMatchObject({ cumulativeLosses: .35, consecutiveLosses: 1, pending: null, settledContractIds: [8] })
  })

  it('retains an unknown buy when a matching statement row lacks its contract ID', async () => {
    const pending = { attemptId: 'unknown', contractId: null, stake: .35, startedAt: Date.now() - 120_000,
      symbol: 'R_100', contractType: 'CALL' as const }
    const test = fixture({ ...createRecoveryState('demo'), pending })
    test.request.mockResolvedValueOnce({ statement: { transactions: [{ amount: -.35, transaction_time: Math.floor(pending.startedAt / 1000) }] } })
    await expect(test.engine.refresh()).rejects.toThrow(/missing a contract ID/)
    expect(test.state().pending).toEqual(pending)
  })

  it('reconciles an ambiguous buy to its settled broker contract after restart', async () => {
    const pending = { attemptId: 'unknown', contractId: null, stake: .35, startedAt: Date.now() - 120_000,
      symbol: 'R_100', contractType: 'PUT' as const, side: 'FALL' as const }
    const test = fixture({ ...createRecoveryState('demo'), pending })
    const original = test.request.getMockImplementation()!
    test.request.mockImplementation(async payload => {
      if (payload.statement) return { statement: { transactions: [{ contract_id: 99, amount: -.35, transaction_time: Math.floor(pending.startedAt / 1000) }] } }
      if (payload.proposal_open_contract) return { proposal_open_contract: { contract_id: 99, contract_type: 'PUT', underlying_symbol: 'R_100', buy_price: .35, status: 'lost', is_sold: 1, profit: -.35 } }
      return original(payload)
    })
    await test.engine.refresh()
    expect(test.state()).toMatchObject({ pending: null, consecutiveLosses: 1, cumulativeLosses: .35, settledContractIds: [99] })
  })
})
