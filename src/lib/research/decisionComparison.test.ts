import { describe, expect, it } from 'vitest'
import { setupKey, type DecisionJournalState, type MilestoneSnapshot } from '../journal/decisionJournal'
import { compareC5Decisions, type C5Baseline } from './decisionComparison'

function skipSnapshot(): MilestoneSnapshot {
  const tf = (timeframe: 5 | 15) => ({
    timeframe,
    trend: 'Down' as const,
    support: null,
    resistance: null,
    behavior: 'no_clear_reaction' as const,
    behaviorText: 'No clear reaction.',
    agreement: 'Opposes' as const,
    agreementReason: 'M15 resistance',
    candleTime: 900,
    forming: false,
  })
  return {
    kind: 'skip',
    frozenAtEpoch: 1_001,
    receiptEpoch: 1_001,
    price: 100,
    skipReason: 'RISE near M15 resistance',
    m1: {
      side: 'RISE',
      candleTime: 960,
      passed: 4,
      total: 4,
      forming: false,
      state: 'CONFIRMED',
      flags: { ut: true, supertrend: true, sma: true, rsi: true, ao: false },
      missingCondition: null,
    },
    m5: tf(5),
    m15: tf(15),
  }
}

describe('compareC5Decisions', () => {
  it('keeps opposite-side purchases out of the C5 comparison, including their broker P/L', () => {
    const m = skipSnapshot()
    const id = setupKey(m.m1.candleTime, m.m1.side)
    const purchase = (clickedSide: 'RISE' | 'FALL', contractId: number) => ({
      ...m, kind: 'buy' as const, clickedSide, attemptId: String(contractId),
      execution: { contractId, entrySpot: 100, barrier: clickedSide === 'RISE' ? '+0.01' : '-0.01',
        buyPrice: 1, payout: 1.02, profit: null, status: 'open', currency: 'USD' },
    })
    const opposite = purchase('FALL', 10)
    const same = purchase('RISE', 11)
    const settlement = (buy: ReturnType<typeof purchase>, profit: number): MilestoneSnapshot => ({
      ...buy, kind: 'settlement', execution: { ...buy.execution, profit, status: 'sold' },
    })
    const baseline: C5Baseline[] = [{ id, quoted: 'hit', paperPnl: 0.02, resolvedAt: 1200 }]
    const journal: DecisionJournalState = {
      version: 2, storageError: false,
      setups: [{ id, side: 'RISE', candleTime: 960, createdAt: 1001, disposition: 'taken', legacy: false,
        milestones: [opposite, settlement(opposite, -1)] }],
    }
    expect(compareC5Decisions(baseline, journal)).toMatchObject({ groups: [], oppositeOnly: 1, unanswered: 0 })
    journal.setups[0]!.milestones.push(same, settlement(same, 0.02))
    expect(compareC5Decisions(baseline, journal)).toMatchObject({
      oppositeOnly: 0, unanswered: 0, groups: [{ taken: true, hits: 1, brokerTrades: 1,
        brokerByAccount: { 'Unspecified account · USD': 0.02 } }],
    })
  })
  it('matches a browser skip to the research candle key and reports an avoided miss', () => {
    const snapshot = skipSnapshot()
    const id = setupKey(snapshot.m1.candleTime, snapshot.m1.side)
    const journal: DecisionJournalState = {
      version: 2,
      storageError: false,
      setups: [{
        id,
        side: 'RISE',
        candleTime: 960,
        createdAt: 1_001,
        disposition: 'skipped',
        legacy: false,
        milestones: [snapshot],
      }],
    }
    const baselines: C5Baseline[] = [{
      id,
      quoted: 'miss',
      paperPnl: -1,
      resolvedAt: 1_500,
    }]

    const result = compareC5Decisions(baselines, journal)
    expect(result.unanswered).toBe(0)
    expect(result.groups[0]).toMatchObject({
      reason: 'RISE near M15 resistance',
      taken: false,
      setups: 1,
      misses: 1,
      paperLosses: 1,
    })
  })
})
