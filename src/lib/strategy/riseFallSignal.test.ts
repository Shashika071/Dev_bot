import { describe, expect, it } from 'vitest'
import { fixtureCandles } from '../testFixtures'
import { evaluateRiseFallSignal, evaluateRiseFallSignals } from './riseFallSignal'

describe('confirmed Rise/Fall signals', () => {
  it('waits for 200 valid consecutive completed minutes', () => {
    expect(evaluateRiseFallSignal(fixtureCandles(199)).qualified).toBe(false)
    expect(evaluateRiseFallSignal(fixtureCandles(199)).reason).toContain('199/200')
    const candles = fixtureCandles(400)
    candles.splice(250, 1)
    const result = evaluateRiseFallSignal(candles)
    expect(result.closedBars).toBe(149)
    expect(result.qualified).toBe(false)
  })

  it('seeds EMA from the first close and uses close-based CCI', () => {
    const candles = fixtureCandles(240)
    const result = evaluateRiseFallSignal(candles)
    const alpha = 2 / 201
    const expectedEma = candles.slice(1).reduce((value, candle) => alpha * candle.close + (1 - alpha) * value, candles[0]!.close)
    const closes = candles.slice(-25).map(candle => candle.close)
    const mean = closes.reduce((sum, close) => sum + close, 0) / 25
    const deviation = closes.reduce((sum, close) => sum + Math.abs(close - mean), 0) / 25
    expect(result.ema).toBeCloseTo(expectedEma, 10)
    expect(result.cci).toBeCloseTo((closes.at(-1)! - mean) / (0.015 * deviation), 8)
  })

  it('preserves past signals when future candles are added', () => {
    const candles = fixtureCandles(800)
    const before = evaluateRiseFallSignals(candles.slice(0, 400))
    const after = evaluateRiseFallSignals(candles)
    expect(after.slice(0, 400)).toEqual(before)
    expect(after.some(signal => signal.qualified && signal.side === 'RISE')).toBe(true)
    expect(after.some(signal => signal.qualified && signal.side === 'FALL')).toBe(true)
  })

  it('ignores changing values on a forming candle', () => {
    const candles = fixtureCandles(300)
    const expected = evaluateRiseFallSignal(candles.slice(0, -1))
    const forming = { ...candles.at(-1)!, isClosed: false }
    expect(evaluateRiseFallSignal([...candles.slice(0, -1), forming])).toEqual(expected)
    expect(evaluateRiseFallSignal([...candles.slice(0, -1), { ...forming, close: 5000, high: 5000 }])).toEqual(expected)
  })

  it('requires a fresh C5 signal and matching CCI bias plus EMA position', () => {
    const signals = evaluateRiseFallSignals(fixtureCandles(2000))
    for (const signal of signals) {
      if (signal.qualified) {
        expect(signal.c5?.isQualified).toBe(true)
        expect(signal.c5?.final).toBe(signal.side)
        expect(signal.side).toBe(signal.bias === 1 ? 'RISE' : 'FALL')
        expect(signal.side === 'RISE' ? signal.close! > signal.ema! : signal.close! < signal.ema!).toBe(true)
      }
    }
  })

  it('rejects an invalid latest completed candle instead of returning an older entry', () => {
    const candles = fixtureCandles(300)
    candles[candles.length - 1] = { ...candles.at(-1)!, close: NaN }
    expect(evaluateRiseFallSignal(candles)).toMatchObject({ qualified: false, side: null, reason: 'Latest completed candle is invalid' })
  })
})
