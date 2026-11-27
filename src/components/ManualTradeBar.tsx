import type { useRiseFallTrading } from '../hooks/useRiseFallTrading'

export function ManualTradeBar({ trade }: { trade: ReturnType<typeof useRiseFallTrading> }) {
  const locked = trade.status !== 'CONNECTED' || trade.busy || trade.cooldownLeft > 0 || !!trade.blockReason
  const reason = trade.blockReason ?? (trade.status !== 'CONNECTED' ? 'Connect in Trade settings'
    : trade.cooldownLeft > 0 ? `Wait ${trade.cooldownLeft}s` : null)
  return <div className="shrink-0 border-t border-slate-800 bg-[#0c1118] p-3">
    <div className="mb-2 flex flex-wrap justify-between gap-2 text-xs text-slate-400">
      <span>Manual Rise/Fall · same recovery cycle</span>
      <span>Next stake estimate {trade.nextStake?.toFixed(2) ?? '—'} {trade.currency} · expiry {trade.duration}{trade.durationUnit}</span>
    </div>
    <div className="grid grid-cols-2 gap-3">{(['RISE', 'FALL'] as const).map(side =>
      <button key={side} type="button" disabled={locked} onClick={() => void trade.placeManualTrade(side, crypto.randomUUID())}
        className={`rounded-lg px-4 py-3 font-bold text-white disabled:cursor-not-allowed disabled:opacity-40 ${side === 'RISE' ? 'bg-emerald-700 hover:bg-emerald-600' : 'bg-rose-700 hover:bg-rose-600'}`}>
        {trade.busy ? 'WORKING…' : side}
      </button>)}</div>
    {(reason || trade.error) && <p className="mt-2 text-xs text-amber-200">{trade.error || reason}</p>}
  </div>
}
