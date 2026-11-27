import type { MarketState } from '../lib/deriv/marketFeed'
import type { RiseFallSignal } from '../lib/strategy/riseFallSignal'
import type { QuoteDisplay } from '../lib/deriv/quoteEconomics'
import type { RecoverySettings, RecoveryState } from '../lib/autoTrade/recovery'

export function RiseFallSignalPanel({ market, signal, quote, duration, durationUnit, recoveryState, recoverySettings, currency }: {
  market: MarketState | null
  signal: RiseFallSignal
  quote: QuoteDisplay
  duration: number
  durationUnit: string
  recoveryState: RecoveryState
  recoverySettings: RecoverySettings
  currency: string
}) {
  const fresh = market?.ready && market.status === 'CONNECTED'
  const checks = [ ['ut', 'Fresh UT crossover'], ['supertrend', 'Supertrend direction'],
    ['sma', 'SMA20 position and slope'], ['rsi', 'RSI14 range'] ] as const
  return <aside className="flex h-full flex-col gap-5 overflow-auto border-l border-slate-800 bg-[#0c131d] p-5">
    <div className="flex items-center justify-between"><h2 className="font-semibold">C5 + CCI / EMA</h2>
      <span className={fresh ? 'text-sm text-emerald-300' : 'text-sm text-amber-300'}>{fresh ? 'Live' : 'Waiting for feed'}</span></div>
    <section className="rounded-xl border border-slate-700 bg-slate-900 p-4">
      <p className="text-xs text-slate-400">Latest completed minute</p>
      <p className={`mt-2 text-3xl font-semibold ${signal.side === 'RISE' ? 'text-emerald-300' : signal.side === 'FALL' ? 'text-rose-300' : 'text-slate-300'}`}>
        {signal.qualified ? signal.side : 'WAIT'}
      </p>
      <p className="mt-2 text-sm text-slate-300">{signal.reason}</p>
      <p className="mt-3 text-xs text-slate-400">{signal.candleTime == null ? 'Loading history' : new Date((signal.candleTime + 60) * 1000).toLocaleTimeString()}
        {' · '}Rise/Fall expiry {duration}{durationUnit}</p>
    </section>
    <section className="space-y-2 text-sm">
      {checks.map(([key, label]) => <p key={key} className={signal.c5?.confirmations[key] ? 'text-emerald-200' : 'text-slate-500'}>
        {signal.c5?.confirmations[key] ? '✓' : '○'} {label}</p>)}
      <p className="border-t border-slate-800 pt-3 text-slate-300">CCI25 {signal.cci?.toFixed(1) ?? '—'} · {signal.bias === 1 ? 'Bullish bias' : signal.bias === -1 ? 'Bearish bias' : 'Neutral'}</p>
      <p className="text-slate-300">EMA200 {signal.ema?.toFixed(2) ?? '—'} · close {signal.close?.toFixed(2) ?? '—'}</p>
      <p className="text-xs text-slate-500">Auto enters only on a fresh closed C5 signal with matching CCI bias and EMA direction.</p>
    </section>
    <section className="rounded-xl border border-slate-800 p-4 text-sm">
      <h3 className="font-medium">Recovery cycle</h3>
      <p className="mt-2">Losses {recoveryState.consecutiveLosses} / {recoverySettings.maxConsecutiveLosses}</p>
      <p className="mt-1 text-rose-300">Unrecovered {recoveryState.cumulativeLosses.toFixed(2)} {currency}</p>
      <p className="mt-1 text-slate-400">Cycle profit target {recoverySettings.targetProfit.toFixed(2)} {currency}</p>
      {recoveryState.pending && <p className="mt-3 text-amber-300">{recoveryState.pending.contractId ? `Waiting for contract #${recoveryState.pending.contractId}` : 'Reconciling the previous purchase'}</p>}
      <p className="mt-3 text-xs text-slate-500">The price must finish above entry for Rise or below entry for Fall. A tie loses. Recovery waits for the broker result.</p>
    </section>
    <section className="text-sm">
      <h3 className="font-medium">Current quote</h3>
      {quote.available ? <div className="mt-2 grid grid-cols-2 gap-2">
        <p className="text-emerald-300">Win +{quote.winGain.toFixed(2)}</p>
        <p className="text-rose-300">Loss −{quote.maxLoss.toFixed(2)}</p>
        <p className="col-span-2 text-slate-400">Break-even {(quote.breakEven * 100).toFixed(2)}% wins</p>
      </div> : <p className="mt-2 text-slate-500">Connect an account to request a quote.</p>}
    </section>
    <p className="text-xs leading-relaxed text-amber-200/80">Six consecutive losses remain possible. The bot stops the recovery cycle at the loss limit. Profitability has not been established.</p>
  </aside>
}
