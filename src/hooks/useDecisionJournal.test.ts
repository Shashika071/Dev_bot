// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { computeLiveSetupConfidence } from '../lib/strategy/liveConfidence'
import { emptyMultiTimeframeContext } from '../lib/timeframes/timeframeContext'
import type { EntryDisplay } from '../lib/strategy/entryDisplay'
import type { SignalEvaluation } from '../lib/types'
import { useDecisionJournal } from './useDecisionJournal'

afterEach(() => { cleanup(); localStorage.clear() })

it('keeps the confirmed bar flags, the watched side and each actual manual choice', () => {
  const liveSetup = computeLiveSetupConfidence([]) // Next forming minute has zero passed.
  const confirmed: SignalEvaluation = {
    time: 960, final: 'RISE', rawUt: 'BUY', close: 123, stDir: 1, smaRising: true,
    smaFalling: false, ao: 0, rsi: 58, failures: [], isQualified: true,
    confirmations: { ut: true, supertrend: true, sma: true, rsi: true, ao: false },
  }
  const entry: EntryDisplay = {
    state: 'CONFIRMED', side: 'RISE', watchSide: 'RISE', reason: '',
    expiresInSeconds: 4, entryReference: 123, target: 123.01, signalPrice: 123,
    drift: 0, durationLabel: '9 minutes', tickAgeSeconds: 0,
  }
  const data: Parameters<typeof useDecisionJournal>[0] = {
    confirmed, entry, liveSetup, context: emptyMultiTimeframeContext('RISE'),
    side: 'RISE', candleTime: 960, price: 123, tickEpoch: 1020, nowSec: 1020,
  }
  const { result, rerender } = renderHook(props => useDecisionJournal(props), { initialProps: data })
  act(() => { result.current.recordManualClick('FALL', 'opposite') })
  const row = result.current.journal.setups[0]!
  expect(row.id).toBe('C5:960:RISE')
  expect(row.milestones.map(m => m.kind)).toEqual(['qualify_4_4_confirmed', 'manual_click'])
  for (const m of row.milestones) {
    expect(m.m1).toMatchObject({ flags: confirmed.confirmations, passed: 4, forming: false })
  }
  expect(row.milestones[1]).toMatchObject({ clickedSide: 'FALL', setupId: row.id })

  rerender({ ...data, confirmed: null, side: null, entry: { ...entry, state: 'WAIT', side: null } })
  act(() => { result.current.recordManualClick('RISE', 'no-setup') })
  const outside = result.current.journal.setups[0]!
  expect(outside.id).toBe('manual:no-setup')
  expect(outside.milestones[0]).toMatchObject({ clickedSide: 'RISE', setupId: null })
})
