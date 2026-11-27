import { useEffect, useRef, useState } from 'react'
import { MarketFeed, type MarketState } from '../lib/deriv/marketFeed'
import { evaluateRiseFallSignal, evaluateRiseFallSignals, type RiseFallSignal } from '../lib/strategy/riseFallSignal'
import type { SignalEvaluation } from '../lib/types'

export function useRiseFallMarket(
  onSignal: (signal: RiseFallSignal, ready: boolean, tick: number | null) => Promise<void>,
  onMarket: (market: MarketState) => void,
) {
  const [market, setMarket] = useState<MarketState | null>(null)
  const [signal, setSignal] = useState(() => evaluateRiseFallSignal([]))
  const [evaluations, setEvaluations] = useState<SignalEvaluation[]>([])
  const callback = useRef(onSignal)
  useEffect(() => { callback.current = onSignal }, [onSignal])
  useEffect(() => {
    const feed = new MarketFeed()
    let previousClosed: number | null = null
    let initialized = false
    const unsubscribe = feed.subscribe((snapshot, event) => {
      setMarket(snapshot)
      onMarket(snapshot)
      const closed = snapshot.candles.filter(candle => candle.isClosed).at(-1)?.time ?? null
      if (snapshot.ready && (!initialized || closed !== previousClosed)) {
        const latest = evaluateRiseFallSignal(snapshot.candles)
        setSignal(latest)
        if (!initialized) {
          setEvaluations(evaluateRiseFallSignals(snapshot.candles)
            .filter(row => row.qualified && row.c5).map(row => row.c5!))
        } else if (latest.qualified && latest.c5) {
          setEvaluations(rows => [...rows.filter(row => row.time !== latest.candleTime), latest.c5!].slice(-2000))
        }
        initialized = true
        previousClosed = closed
        // Synchronizing historical candles never emits an automatic entry.
        if (event?.type === 'candle_close' && latest.candleTime === event.candle.time) {
          void callback.current(latest, snapshot.ready, snapshot.lastTickEpoch)
        }
      }
      if (!snapshot.ready) initialized = false
    })
    feed.start()
    return () => { unsubscribe(); feed.stop() }
  }, [onMarket])
  return { market, signal, evaluations }
}
