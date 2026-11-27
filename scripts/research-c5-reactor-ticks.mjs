// Replay the supplied Binary Campus Trend Reactor on closed R_100 C5 signals.
// See the attribution in c5-trend-reactor.mjs for the indicator adaptation.
import assert from 'node:assert/strict'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dayBlockIntervals } from './lib/c5-filter-screen.mjs'
import { trendReactorSeries } from './lib/c5-trend-reactor.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../research-output')
const out = resolve(root, 'c5-reactor-2026-11-15')
const evidence = resolve(root, 'c5-manual-evidence-2026-11-15')
const novDir = resolve(evidence, 'independent')
const octDir = resolve(root, 'c5-tick-rsi-2026-11-14/data')
const json = async path => JSON.parse(await readFile(path, 'utf8'))
const delays = [0, 2, 5]
const names = { all: 'Confirmed C5', regime: 'Matching Reactor regime', arrow: 'Matching same-candle Reactor arrow' }
const sideOf = side => side === 'RISE' ? 1 : -1

async function octoberQuotes() {
  const manifest = await json(resolve(octDir, 'manifest.json'))
  assert(manifest.complete && manifest.symbol === 'R_100')
  const times = [], prices = []
  for (const page of manifest.pages.toSorted((a, b) => a.first-b.first)) {
    const batch = await json(resolve(octDir, page.file))
    assert.equal(batch.times.length, page.ticks)
    assert.equal(batch.prices.length, page.ticks)
    times.push(...batch.times)
    for (const price of batch.prices) {
      const cents = Math.round(100*price)
      assert(Math.abs(cents-100*price) < 1e-7)
      prices.push(cents)
    }
  }
  assert.equal(times.length, manifest.ticks)
  return { times, prices }
}

function quoteIndex(times, time) {
  let lo = 0, hi = times.length
  while (lo < hi) {
    const mid = (lo+hi) >>> 1
    if (times[mid] < time) lo = mid+1
    else hi = mid
  }
  return lo
}

function tickOutcome(times, prices, decision, side, delay) {
  const processed = decision+delay
  const entryIndex = quoteIndex(times, processed+1)
  const expiry = processed+540
  const stop = quoteIndex(times, expiry+1)
  assert(entryIndex+1 < stop && times[entryIndex]-processed <= 2)
  let hi = prices[entryIndex], lo = hi
  for (let i=entryIndex+1; i<stop; i++) {
    hi = Math.max(hi, prices[i])
    lo = Math.min(lo, prices[i])
  }
  const up = hi >= prices[entryIndex]+1, down = lo <= prices[entryIndex]-1
  return { decision, processed, entry: times[entryIndex], cents: prices[entryIndex], expiry,
    hit: side === 'RISE' ? up : down, oppositeHit: side === 'RISE' ? down : up }
}

function checkPrior(fresh, prior) {
  assert.equal(fresh.entry, prior.fill ?? prior.entry)
  assert.equal(fresh.cents, prior.entryCents ?? Math.round(100*prior.price))
  assert.equal(fresh.expiry, prior.expiry)
  assert.equal(fresh.hit, prior.hit)
  assert.equal(fresh.oppositeHit, prior.opposite)
}

function scorePeriod(rows, states, times, prices) {
  const events = []
  const gaps = new Int32Array(times.length)
  for (let i=1; i<times.length; i++) {
    assert(times[i]>times[i-1])
    gaps[i] = gaps[i-1]+Number(times[i]-times[i-1] !== 2)
  }
  for (const row of rows) {
    const state = states.get(row.confirmed)
    assert(state && state.side === row.side)
    const { confirmed, side } = row
    const start = quoteIndex(times, confirmed)
    const last = quoteIndex(times, confirmed+605)
    assert(times[start]-confirmed < 2 && last < times.length && gaps[start] === gaps[last])
    const matches = Object.keys(names).filter(id => id === 'all' || state[id] === sideOf(side))
    assert(!matches.includes('arrow') || matches.includes('regime'))
    const event = { confirmedTime: confirmed, side, regime: state.regime, arrow: state.arrow, warmupBars:state.warmupBars,
      passes: matches, rsiTrigger: row.trigger, immediate: {}, rsi: {} }
    for (const lag of delays) {
      const immediate = tickOutcome(times,prices,times[start],side,lag)
      checkPrior(immediate, row.prior[lag].immediate)
      event.immediate[lag] = immediate
      if (row.trigger !== null) {
        assert(row.trigger >= confirmed && row.trigger < confirmed+60)
        const delayed = tickOutcome(times,prices,row.trigger,side,lag)
        checkPrior(delayed, row.prior[lag].rsi)
        event.rsi[lag] = delayed
      }
    }
    events.push(event)
  }
  assert(events.every((e,i) => !i || e.confirmedTime > events[i-1].confirmedTime))
  return events
}

function count(rows) {
  const n=rows.length, hits=rows.filter(r => r.hit).length, opposite=rows.filter(r=>r.oppositeHit).length
  return { n, hits, misses: n-hits, rate: n ? hits/n : null, randomSideRate: n ? (hits+opposite)/(2*n) : null }
}

function summarize(events, mode, lag) {
  const pool = events.filter(r => r[mode][lag]).map(r => ({...r, ...r[mode][lag]}))
  return Object.fromEntries(Object.keys(names).map(id => {
    const take = pool.filter(r => r.passes.includes(id))
    const skip = pool.filter(r => !r.passes.includes(id))
    const sequential = []
    let free = -Infinity
    for (const r of take) {
      if (r.decision < free) continue
      sequential.push(r)
      free = r.expiry
    }
    return [id, {...count(take), skipped: count(skip), oneOpenAtATime: count(sequential),
      bySide: Object.fromEntries(['RISE','FALL'].map(s=>[s,count(take.filter(r=>r.side===s))])),
      pairedDayBootstrap95: lag===2 && id!=='all' && take.length ? dayBlockIntervals(pool,id,10000) : null }]
  }))
}

function novemberStates(ticks, signals) {
  const candles = []
  for (let start=0; start<ticks.length;) {
    const minute = Math.floor(ticks[start][0]/60)*60
    let stop = start+1
    while (stop < ticks.length && ticks[stop][0]<minute+60) stop++
    if (stop-start===30 && ticks[stop-1][0]-ticks[start][0]===58 &&
        ticks.slice(start+1, stop).every(([t], k) => t===ticks[start][0]+(k+1)*2)) {
      candles.push({time:minute, close:ticks[stop-1][1]/100})
    }
    start=stop
  }
  const series = trendReactorSeries(candles)
  const consecutive = new Uint32Array(candles.length)
  for (let i=0; i<candles.length; i++) {
    consecutive[i] = i && candles[i].time===candles[i-1].time+60 ? consecutive[i-1]+1 : 1
  }
  const index = new Map(candles.map(({time},i) => [time+60,i]))
  const states = new Map()
  for (const {confirmed,side} of signals) {
    const i = index.get(confirmed)
    assert(i!==undefined)
    states.set(confirmed, {side, regime: series.regime[i], arrow: series.arrow[i], warmupBars:consecutive[i]})
  }
  return states
}

function analyze(events) {
  return Object.fromEntries(delays.map(d => [d, {
    immediate: summarize(events,'immediate',d), rsi: summarize(events,'rsi',d)
  }]))
}

function format(summary) {
  const rate = summary.n ? (summary.rate*100).toFixed(2)+'%' : '—'
  return `${summary.hits}/${summary.n} (${rate})`
}

function report(results,novemberAudit,warmupSensitivity) {
  const lines = ['# C5 + Trend Reactor on actual R_100 tick history','',
    'Primary comparison uses the CCI(25, close) regime after crossing +50 or −50, with close on the matching side of EMA(200), on the confirmed M1 C5 candle. The second comparison requires the indicator’s actual BUY/SELL arrow on that same candle. We did not search different lengths, thresholds or arrow-age windows.','',
    '## Immediate C5 entries, two seconds of processing','',
    '| Period (UTC) | Rule | Touches / entries | Misses | Misses skipped | Touches skipped |','|---|---|---:|---:|---:|---:|']
  for (const [period, result] of Object.entries(results)) {
    for (const id of Object.keys(names)) {
      const s=result[2].immediate[id]
      lines.push(`| ${period} | ${names[id]} | ${format(s)} | ${s.misses} | ${s.skipped.misses} | ${s.skipped.hits} |`)
    }
  }
  lines.push('','## Processing delay sensitivity','',
    '| Period | Added processing delay | All C5 | Matching regime | Matching arrow |','|---|---:|---:|---:|---:|')
  for (const [period,r] of Object.entries(results)) for (const delay of delays) {
    const s=r[delay].immediate
    lines.push(`| ${period} | ${delay}s | ${format(s.all)} | ${format(s.regime)} | ${format(s.arrow)} |`)
  }
  lines.push('','## Exploratory combination with tick RSI(10)','',
    'The Reactor decision stays frozen at C5 confirmation. The separate timing rule waits until the first tick with RSI ≤20 for RISE or ≥80 for FALL before the next minute closes. Comparator and filtered groups all enter at the RSI time.','',
    '| Period | C5 + RSI | Also matching regime | Also matching arrow |','|---|---:|---:|---:|')
  for (const [period,r] of Object.entries(results)) {
    const s=r[2].rsi
    lines.push(`| ${period} | ${format(s.all)} | ${format(s.regime)} | ${format(s.arrow)} |`)
  }
  const rsiArrows = Object.values(results).map(r=>r[2].rsi.arrow)
  if (rsiArrows.every(s=>s.n>0 && s.randomSideRate===1)) {
    const n = rsiArrows.reduce((sum,s)=>sum+s.n,0)
    lines.push('',`Both the RISE and FALL targets touched on all ${n} RSI-plus-arrow entries at this delay. Either direction would have produced the same result.`)
  }
  lines.push('','## Protocol','',
    'October 1–30 overlaps the annual candle study. November 1–13 follows that archive. For comparability with the previously frozen C5 tick-timing study, both filters share its eligibility pool (full contiguous two-second tick coverage through the possible entry and expiry, including tick RSI warmup). All comparisons within one period have identical opportunities before filtering. C5 confirms on the completed minute. Entries use the first tick strictly after the decision tick plus the named processing delay. The absolute ±0.01 target is measured from that simulated fill. Only quotes after the fill through processing + 540 seconds count; the price can touch and reverse before expiry. Entry and touch use integer cents.','',
    `The October C5 archive requires at least 1,000 uninterrupted M1 bars. For November we formed candles only from all 30 uninterrupted ticks, reset the indicator after a missing minute and required at least 200 uninterrupted M1 bars for EMA200. Of ${novemberAudit.signals} November C5s, ${novemberAudit.noTickCoverage} lack the common tick-timing coverage and a further ${novemberAudit.under200} lack 200 uninterrupted bars. As a sensitivity, requiring 1,000 uninterrupted bars on November yields ${format(warmupSensitivity.all)} without the filter, ${format(warmupSensitivity.regime)} with matching regime, and ${format(warmupSensitivity.arrow)} with an arrow.`,'',
    'The principal test permits overlapping signals. The JSON also contains a sensitivity allowing one open window until expiry, by-side counts, random direction at identical fills, and paired UTC-day bootstrap intervals. The latter compare kept touch rate against the all-C5 rate using the same resampled days. The 13-day November period has few misses, especially under the arrow rule. The broker’s actual fill, contract price, payout and settlement are unavailable.','',
    'Reproduce the annual event export first, then run `node scripts/research-c5-reactor-ticks.mjs` with the saved October and November price and entry archives present. Results include [summary JSON](tick-results.json) and [per-signal decisions and fills](tick-events.json).')
  return lines.join('\n')+'\n'
}

const annual = await json(resolve(out,'year-events.json'))
const octStates = new Map(annual.map(r=>[r.confirmedTime,r]))
const october = await octoberQuotes()
const octRows = (await json(resolve(evidence,'timing-events.json'))).map(r => ({
  confirmed:r.confirmed,side:r.side,trigger:r.rules.rsi20?.[2].decision ?? null,
  prior:Object.fromEntries(delays.map(d=>[d,{immediate:r.rules.immediate[d],rsi:r.rules.rsi20?.[d]}]))
}))
const november = await json(resolve(novDir,'series.json'))
const novPrior = await json(resolve(novDir,'entries.json'))
const novRows = novPrior[2].map((r,i) => ({
  confirmed:r.confirmed,side:r.side,trigger:r.trigger,
  prior:Object.fromEntries(delays.map(d=>{
    const s=novPrior[d][i]
    assert(s.confirmed===r.confirmed && s.side===r.side && s.trigger===r.trigger)
    return [d,{immediate:s.immediate,rsi:s.delayed}]
  }))
}))
const octEvents = scorePeriod(octRows,octStates,october.times,october.prices)
const novEvents = scorePeriod(novRows,novemberStates(november.ticks,november.signals),
  november.ticks.map(q=>q[0]),november.ticks.map(q=>q[1]))
const matureNovember = novEvents.filter(e=>e.warmupBars>=200)
const results = { October: analyze(octEvents), November: analyze(matureNovember) }
const novemberAudit = { signals:november.signals.length, noTickCoverage:november.signals.length-novRows.length,
  under200:novEvents.length-matureNovember.length }
const warmupSensitivity = summarize(novEvents.filter(e=>e.warmupBars>=1000),'immediate',2)
await mkdir(out,{recursive:true})
await writeFile(resolve(out,'tick-results.json'),JSON.stringify({...results,novemberAudit,warmupSensitivity},null,2)+'\n')
await writeFile(resolve(out,'tick-events.json'),JSON.stringify({ October:octEvents,November:novEvents }))
const markdown = report(results,novemberAudit,warmupSensitivity)
await writeFile(resolve(out,'ticks.md'),markdown)
console.log(markdown)
