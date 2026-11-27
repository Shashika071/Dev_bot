import { describe, expect, it } from 'vitest'
import {
  applyRecoverySettlement, beginRecoveryPurchase, confirmRecoveryPurchase,
  createRecoveryState, DEFAULT_RECOVERY_SETTINGS as settings, normalizeRecoveryState,
  recoveryBlockReason, recoveryStake, validateRecoveryQuote,
} from './recovery'

describe('account recovery', () => {
  it('sizes all six losses and stops before a seventh purchase', () => {
    let state = createRecoveryState('demo')
    const stakes = [.35, .76, 1.64, 3.55, 7.68, 16.61]
    for (const [index, stake] of stakes.entries()) {
      expect(recoveryStake(state, settings, .86)).toBe(stake)
      state = beginRecoveryPurchase(state, { attemptId: String(index), stake, startedAt: 1000, contractId: null })
      state = confirmRecoveryPurchase(state, index + 1)
      state = applyRecoverySettlement(state, index + 1, -stake)
    }
    expect(state.cumulativeLosses).toBe(30.59)
    expect(recoveryBlockReason(state, settings)).toContain('6 losses')
    expect(() => recoveryStake(state, settings, .86)).toThrow()
  })

  it('uses actual settlements once and resets after a full recovery', () => {
    let state = beginRecoveryPurchase(createRecoveryState('demo'), { attemptId: 'first', stake: .35, startedAt: 1, contractId: 1 })
    state = applyRecoverySettlement(state, 1, -.35)
    expect(applyRecoverySettlement(state, 1, -.35)).toBe(state)
    state = beginRecoveryPurchase(state, { attemptId: 'second', stake: .76, startedAt: 2, contractId: 2 })
    state = applyRecoverySettlement(state, 2, .65)
    expect(state).toMatchObject({ cumulativeLosses: 0, consecutiveLosses: 0, pending: null })
    expect(recoveryStake(state, settings, .86)).toBe(.35)
  })

  it('allows cent-rounded 86% payout but rejects insufficient recovery profit', () => {
    const state = createRecoveryState('demo')
    expect(() => validateRecoveryQuote(state, settings, { ask: .35, payout: .65 }, 56)).not.toThrow()
    expect(() => validateRecoveryQuote(state, settings, { ask: .35, payout: .64 }, 56)).toThrow()
    expect(() => validateRecoveryQuote(state, settings, { ask: .35, payout: .65 }, .34)).toThrow(/balance/)
  })

  it('retains pending intent and halts on corrupt or wrong-account storage', () => {
    const state = beginRecoveryPurchase(createRecoveryState('demo'), { attemptId: 'unknown', stake: .35, startedAt: 1, contractId: null })
    expect(normalizeRecoveryState(JSON.parse(JSON.stringify(state)), 'demo')).toEqual(state)
    expect(recoveryBlockReason(state)).toContain('reconciliation')
    expect(normalizeRecoveryState(state, 'real').haltReason).toBeTruthy()
    expect(normalizeRecoveryState({ ...state, cumulativeLosses: NaN }, 'demo').haltReason).toBeTruthy()
  })
})
