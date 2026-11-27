import { useEffect, useState } from 'react'
import { TradingChart } from './components/TradingChart'
import { RiseFallSignalPanel } from './components/RiseFallSignalPanel'
import { AutoTradePanel } from './components/AutoTradePanel'
import { ManualTradeBar } from './components/ManualTradeBar'
import { ResearchTab } from './components/ResearchTab'
import { useRiseFallTrading } from './hooks/useRiseFallTrading'
import { useRiseFallMarket } from './hooks/useRiseFallMarket'
import { exportJournalCsv, loadJournal, summarizeJournal } from './lib/journal/decisionJournal'

const SYMBOL = import.meta.env.VITE_DERIV_SYMBOL || 'R_100'
type Tab = 'chart' | 'trade' | 'research'

export default function App() {
  const [tab, setTab] = useState<Tab>('chart')
  const [journal] = useState(loadJournal)
  const trade = useRiseFallTrading(SYMBOL)
  const { market, signal, evaluations } = useRiseFallMarket(trade.onSignal, trade.updateMarket)
  const quoteSide = signal.side ?? (signal.bias === 1 ? 'RISE' : signal.bias === -1 ? 'FALL' : null)
  const { setQuoteSide } = trade
  useEffect(() => { setQuoteSide(quoteSide) }, [quoteSide, setQuoteSide])
  const downloadJournal = () => {
    const url = URL.createObjectURL(new Blob([exportJournalCsv(journal)], { type: 'text/csv' }))
    const link = document.createElement('a')
    link.href = url
    link.download = 'previous-touch-decision-journal.csv'
    link.click()
    URL.revokeObjectURL(url)
  }
  return <div className="flex h-screen min-h-[650px] flex-col bg-[#0b0f14] text-slate-100">
    <header className="flex shrink-0 flex-wrap items-center gap-4 border-b border-slate-800 px-4 py-3 text-sm">
      <h1 className="font-bold">Rise/Fall Bot</h1><span className="text-slate-400">{SYMBOL} · M1 · C5 + CCI/EMA</span>
      <nav className="flex gap-1" aria-label="Main navigation">
        {([['chart', 'Chart'], ['trade', 'Trade settings'], ['research', 'Previous Touch research']] as const).map(([id, label]) =>
          <button key={id} type="button" onClick={() => setTab(id)} className={`rounded px-3 py-1.5 ${tab === id ? 'bg-slate-700 text-white' : 'text-slate-400 hover:bg-slate-800'}`}>{label}</button>)}
      </nav>
      <div className="ml-auto flex gap-4 text-xs">
        <span className={trade.autoEnabled ? 'text-emerald-300' : 'text-slate-400'}>Auto {trade.autoEnabled ? 'ON' : 'OFF'} · {trade.executionOwner}</span>
        <span className={market?.ready ? 'text-emerald-300' : 'text-amber-300'}>{market?.ready ? 'READY' : 'SYNCING'}</span>
        <span className="font-mono text-amber-200">{market?.lastPrice?.toFixed(2) ?? '—'}</span>
      </div>
    </header>
    {tab === 'chart' ? <>
      <div className="flex min-h-0 flex-1 flex-col overflow-auto lg:grid lg:grid-cols-[minmax(0,1fr)_360px] lg:overflow-hidden">
        <main className="h-[55vh] min-h-[320px] lg:h-full lg:min-h-0"><TradingChart candles={market?.candles ?? []} evaluations={evaluations} lastPrice={market?.lastPrice ?? null} /></main>
        <RiseFallSignalPanel market={market} signal={signal} quote={trade.quoteForSide(quoteSide)} duration={trade.duration} durationUnit={trade.durationUnit}
          recoveryState={trade.recoveryState} recoverySettings={trade.recoverySettings} currency={trade.currency} />
      </div>
      <ManualTradeBar trade={trade} />
    </> : tab === 'trade' ? <div className="min-h-0 flex-1 overflow-auto"><AutoTradePanel trade={trade} /></div>
      : <div className="min-h-0 flex-1 overflow-auto"><p className="border-b border-slate-800 px-4 py-3 text-sm text-amber-200">These saved studies measure Touch contracts. Rise/Fall Auto uses the rules and broker settlements shown in Trade settings.</p>
        <ResearchTab market={market} journal={journal} journalSummary={summarizeJournal(journal)} onDownloadJournal={downloadJournal} /></div>}
  </div>
}
