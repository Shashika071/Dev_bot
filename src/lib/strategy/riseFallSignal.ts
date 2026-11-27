import type { Candle, SignalEvaluation } from '../types'
import { closedSegments, isValidCandle } from '../deriv/candles'
import { cci } from '../indicators/cci'
import { evaluateC5All, evaluateC5LatestClosed } from './c5Strategy'

export const REACTOR_STRATEGY_ID = 'C5_REACTOR' as const
export const REACTOR_WARMUP_BARS = 200

export type RiseFallSignal = {
  strategyId: typeof REACTOR_STRATEGY_ID
  side: 'RISE' | 'FALL' | null
  candleTime: number | null
  close: number | null
  cci: number | null
  ema: number | null
  bias: 1 | -1 | 0
  qualified: boolean
  closedBars: number
  reason: string
  c5: SignalEvaluation | null
}

function waitingSignal(reason: string): RiseFallSignal {
  return {
    strategyId: REACTOR_STRATEGY_ID, side: null, candleTime: null,
    close: null, cci: null, ema: null, bias: 0, qualified: false, closedBars: 0, reason, c5: null,
  }
}

/**
 * Confirmed-minute adaptation of Binary Campus Trend Reactor.
 * Original indicator © BigBeluga, enhanced by Binary Campus, CC BY-NC-SA 4.0.
 * https://creativecommons.org/licenses/by-nc-sa/4.0/
 * CCI uses close. EMA is seeded from the first close, matching Pine's ta.ema.
 * State resets at data gaps. Forming candles never generate an entry.
 */
function reactorStates(candles: Candle[]): RiseFallSignal[] {
  const output: RiseFallSignal[] = []
  const alpha = 2 / 201
  for (const segment of closedSegments(candles)) {
    const closes = segment.map(candle => candle.close)
    const cciValues = cci(closes, closes, closes, 25)
    let emaValue = closes[0]!
    let bias: 1 | -1 | 0 = 0

    for (let index = 0; index < segment.length; index++) {
      const candle = segment[index]!
      const previousCci = index > 0 ? cciValues[index - 1] : null
      const currentCci = cciValues[index] ?? null
      if (index > 0) emaValue = alpha * candle.close + (1 - alpha) * emaValue
      if (currentCci != null && previousCci != null) {
        if (currentCci > 50 && previousCci <= 50) bias = 1
        if (currentCci < -50 && previousCci >= -50) bias = -1
      }
      let side: 'RISE' | 'FALL' | null = null
      if (bias === 1 && candle.close > emaValue) {
        side = 'RISE'
      } else if (bias === -1 && candle.close < emaValue) {
        side = 'FALL'
      }

      const ready = index + 1 >= REACTOR_WARMUP_BARS
      const qualified = ready && side != null
      const reason = !ready
        ? `Warming up · ${index + 1}/${REACTOR_WARMUP_BARS} completed minutes`
        : qualified
          ? `Confirmed ${side} · CCI bias and EMA200 agree`
          : 'Waiting for a fresh CCI and EMA200 signal'
      output.push({
        strategyId: REACTOR_STRATEGY_ID,
        side: qualified ? side : null,
        candleTime: candle.time,
        close: candle.close,
        cci: currentCci,
        ema: emaValue,
        bias,
        qualified,
        closedBars: index + 1,
        reason,
        c5: null,
      })
    }
  }
  return output
}

function confirmC5(signal: RiseFallSignal, c5: SignalEvaluation | null): RiseFallSignal {
  const qualified = signal.qualified && !!c5?.isQualified && c5.final === signal.side
  return {
    ...signal, c5, qualified,
    side: qualified ? signal.side : null,
    reason: signal.closedBars < REACTOR_WARMUP_BARS ? signal.reason
      : qualified ? `Confirmed ${signal.side} · C5 and CCI/EMA200 agree`
        : !c5?.isQualified ? 'Waiting for a fresh completed-candle C5 signal'
          : 'C5 signal is waiting for matching CCI bias and EMA200',
  }
}

export function evaluateRiseFallSignals(candles: Candle[]): RiseFallSignal[] {
  const c5ByTime = new Map(evaluateC5All(candles).map(signal => [signal.time, signal]))
  return reactorStates(candles).map(signal => confirmC5(signal, c5ByTime.get(signal.candleTime!) ?? null))
}

export function evaluateRiseFallSignal(candles: Candle[]): RiseFallSignal {
  const latestClosed = candles.filter(candle => candle.isClosed).at(-1)
  if (!latestClosed) return waitingSignal('Waiting for completed minute candles')
  if (!isValidCandle(latestClosed)) return waitingSignal('Latest completed candle is invalid')
  const latest = reactorStates(candles).at(-1)
  if (!latest || latest.candleTime !== latestClosed.time) {
    return waitingSignal('Waiting for continuous completed minute candles')
  }
  return confirmC5(latest, evaluateC5LatestClosed(candles))
}
