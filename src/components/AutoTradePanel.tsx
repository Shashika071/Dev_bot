import type { ReactNode } from 'react'
import type { useRiseFallTrading } from '../hooks/useRiseFallTrading'
import { TradeHistory } from './TradeHistory'
import { VpsAutoPanel } from './VpsAutoPanel'

type AutoTrade = ReturnType<typeof useRiseFallTrading>

export function AutoTradePanel({ trade }: { trade: AutoTrade }) {
  const locked = trade.busy || trade.autoEnabled || !!trade.recoveryState.pending || trade.executionOwner !== 'browser'
  const selected = trade.accounts.find(account => account.account_id === trade.accountId)
  const settings = trade.recoverySettings
  return <section className="min-h-full bg-[#0c1118] p-5">
    <div className="flex flex-wrap items-center gap-4">
      <h2 className="text-lg font-semibold">Rise/Fall automatic trading</h2>
      <span className={trade.status === 'CONNECTED' ? 'text-emerald-300' : 'text-amber-300'}>{trade.status}</span>
      <span className="text-slate-400">{selected?.account_type ?? 'Account'} {trade.accountId}</span>
      {trade.balance != null && <span className="ml-auto font-mono text-amber-200">{trade.balance.toFixed(2)} {trade.currency}</span>}
    </div>
    <p className="mt-3 max-w-3xl text-sm leading-relaxed text-slate-400">C5 requires a fresh UT crossover, matching Supertrend, SMA20 position and slope, and RSI14 range. The completed candle must also agree with the CCI25 bias and EMA200. Auto waits for each contract to settle before considering another signal.</p>
    <div className="mt-5 grid gap-4 md:grid-cols-3">
      <Field label="App ID"><input disabled={locked} value={trade.appId} onChange={event => trade.setAppId(event.target.value)} autoComplete="off" /></Field>
      <Field label="API token"><input disabled={locked} type="password" value={trade.token} onChange={event => trade.setToken(event.target.value)} autoComplete="off" /></Field>
      <Field label="Account"><select disabled={locked} value={trade.accountId} onChange={event => trade.setAccountId(event.target.value)}>
        {!trade.accounts.length && <option value={trade.accountId}>{trade.accountId || 'Load accounts'}</option>}
        {trade.accounts.map(account => <option key={account.account_id} value={account.account_id}>{account.account_id} · {account.account_type} · {account.currency}</option>)}
      </select></Field>
    </div>
    <div className="mt-4 flex flex-wrap gap-3">
      <button className="control-button" disabled={locked} onClick={() => void trade.loadAccounts()}>Load accounts</button>
      <button className="control-button" disabled={trade.busy || !trade.accountId || trade.autoEnabled} onClick={() => void trade.connect()}>Connect</button>
      <button className="control-button" onClick={() => void trade.disconnect()}>Disconnect and stop Auto</button>
      <label className="ml-auto flex items-center gap-2 rounded border border-emerald-700 px-4 py-2 text-sm text-emerald-200">
        <input type="checkbox" checked={trade.autoEnabled} disabled={trade.executionOwner === 'checking' || (trade.status !== 'CONNECTED' && trade.executionOwner === 'browser')}
          onChange={event => void trade.setAutoEnabled(event.target.checked)} />Auto trade ON
      </label>
      {trade.executionOwner === 'vps' && !trade.autoEnabled && <button className="control-button" onClick={() => void trade.setAutoEnabled(false)}>Stop VPS and recover status</button>}
    </div>
    <div className="mt-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-5">
      <Field label={`Starting stake (${trade.currency})`}><input disabled={locked} type="number" min="0.35" step="0.01" value={settings.baseStake}
        onChange={event => trade.setRecoverySettings({ ...settings, baseStake: Number(event.target.value) })} /></Field>
      <Field label={`Cycle profit target (${trade.currency})`}><input disabled={locked} type="number" min="0.01" step="0.01" value={settings.targetProfit}
        onChange={event => trade.setRecoverySettings({ ...settings, targetProfit: Number(event.target.value) })} /></Field>
      <Field label="Minimum profit payout (%)"><input disabled={locked} type="number" min="1" step="1" value={Math.round(settings.minNetReturn * 100)}
        onChange={event => trade.setRecoverySettings({ ...settings, minNetReturn: Number(event.target.value) / 100 })} /></Field>
      <Field label="Expiry"><div className="flex gap-2"><input disabled={locked} type="number" min="1" step="1" value={trade.duration} onChange={event => trade.setDuration(Number(event.target.value))} />
        <select disabled={locked} value={trade.durationUnit} onChange={event => trade.setDurationUnit(event.target.value as 's' | 'm' | 'h' | 'd')}>
          <option value="s">seconds</option><option value="m">minutes</option><option value="h">hours</option><option value="d">days</option>
        </select></div></Field>
      <Field label="Wait after settlement (seconds)"><input disabled={locked} type="number" min="0" step="1" value={trade.cooldownSec} onChange={event => trade.setCooldownSec(Number(event.target.value))} /></Field>
    </div>
    <div className="mt-5 rounded-xl border border-slate-700 bg-slate-900/60 p-4">
      <div className="grid gap-3 text-sm sm:grid-cols-4">
        <p>Losses <strong>{trade.recoveryState.consecutiveLosses} / {settings.maxConsecutiveLosses}</strong></p>
        <p>Unrecovered <strong className="text-rose-300">{trade.recoveryState.cumulativeLosses.toFixed(2)} {trade.currency}</strong></p>
        <p>Next stake estimate <strong>{trade.nextStake?.toFixed(2) ?? 'Paused'} {trade.currency}</strong></p>
        <p>Execution <strong>{trade.executionOwner}</strong></p>
      </div>
      <p className="mt-3 text-xs text-slate-400">After a loss, the next quote must cover unrecovered losses plus the cycle profit target. A full recovery resets the stake. The actual quote determines the amount, including cent rounding.</p>
      <p className="mt-2 text-xs text-amber-200">Six consecutive losses remain possible. At the loss limit, the cycle stops and requires an explicit reset.</p>
      {trade.blockReason && <p className="mt-3 text-sm text-amber-300" role="status">{trade.blockReason}</p>}
      <button className="control-button mt-3" disabled={trade.autoEnabled || !!trade.recoveryState.pending || trade.busy}
        onClick={() => void trade.resetRecovery()}>Accept cycle losses and reset</button>
    </div>
    {trade.error && <p className="mt-4 rounded border border-rose-900 bg-rose-950/30 p-3 text-sm text-rose-200" role="alert">{trade.error}</p>}
    <VpsAutoPanel />
    <TradeHistory rows={trade.log} onClear={trade.clearTradeHistory} />
    <style>{`
      .trade-field input,.trade-field select { width:100%; min-width:0; border:1px solid #334155; border-radius:6px; background:#020617; color:#e2e8f0; padding:10px; font-size:14px; }
      .trade-field input:disabled,.trade-field select:disabled { opacity:.5; }
      .control-button { border:1px solid #334155; border-radius:6px; background:#1e293b; padding:8px 12px; color:#e2e8f0; font-size:13px; }
      .control-button:disabled { opacity:.4; cursor:not-allowed; }
    `}</style>
  </section>
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="trade-field block text-xs text-slate-400"><span className="mb-2 block">{label}</span>{children}</label>
}
