// Offline replay of the live C5 context code. Run: node scripts/research-c5-zone-context.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createJiti } from 'jiti'
import { auditCandles, observeOpportunity, dayBlockIntervals } from './lib/c5-filter-screen.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const output = resolve(root, 'research-output/c5-manual-evidence-2026-11-15')
const jiti = createJiti(import.meta.url, { fsCache: false })
const { freezeC5ContextSnapshots } = await jiti.import('../src/lib/research/c5ContextStudy.ts')
const { computeMultiTimeframeContext } = await jiti.import('../src/lib/timeframes/timeframeContext.ts')
const { evaluateC5LatestClosed, C5_CALC_WINDOW } = await jiti.import('../src/lib/strategy/c5Strategy.ts')
const { CONTEXT_M1_HISTORY } = await jiti.import('../src/lib/timeframes/candleAggregation.ts')
const tests = [
  ['baseline', 'All confirmed C5'],
  ['allow15', 'Skip near opposing M15 zone (primary)'],
  ['allow5', 'Skip near opposing M5 zone'],
  ['allowBoth', 'Skip near opposing zone on either chart'],
  ['support5', 'M5 Supports'],
  ['support15', 'M15 Supports'],
  ['supportBoth', 'M5 and M15 both Support'],
  ['rejectEither', 'Aligned wick rejection on either chart'],
  ['breakEither', 'Aligned closed breakout on either chart'],
]
const iso = x => new Date(x*1000).toISOString()
const pct = x => x == null ? '—' : (100*x).toFixed(2)+'%'
const read = path => readFile(resolve(root, path))
const hash = contents => createHash('sha256').update(contents).digest('hex')
async function loadArchive(path, type) {
  const rawManifest = await read(path)
  const manifest = JSON.parse(rawManifest)
  assert.equal(manifest.symbol, 'R_100')
  assert.equal(manifest.complete, true)
  const digest = createHash('sha256').update(rawManifest)
  const candles = [], times = [], prices = []
  for (const page of manifest.pages.toSorted((a,b) => a.first-b.first)) {
    const raw = await read(resolve(root, dirname(path), page.file))
    digest.update(page.file).update(raw)
    const batch = JSON.parse(raw)
    if (type === 'm1') {
      assert.equal(batch.length, page.bars)
      assert.equal(batch[0].time, page.first)
      assert.equal(batch.at(-1).time, page.last)
      candles.push(...batch)
    } else {
      assert.equal(batch.times.length, page.ticks)
      assert.equal(batch.prices.length, page.ticks)
      assert.equal(batch.times[0], page.first)
      assert.equal(batch.times.at(-1), page.last)
      times.push(...batch.times)
      for (const p of batch.prices) {
        const units = Math.round(p*100)
        assert(Math.abs(p*100-units)<1e-7 && units>0)
        prices.push(units)
      }
    }
  }
  return { manifest, digest: digest.digest('hex'), candles, times, prices }
}
function nearOpposing(card, side) {
  const zone = side === 'RISE' ? card.resistance : card.support
  return zone?.distance === 'Inside' || zone?.distance === 'Near'
}
function passRules(side, m5, m15) {
  const near5 = nearOpposing(m5, side), near15 = nearOpposing(m15, side)
  const supports5 = m5.agreement === 'Supports', supports15 = m15.agreement === 'Supports'
  const rejection = side === 'RISE' ? 'rejection_support' : 'rejection_resistance'
  const breakout = card => card.behavior === 'breakout'
    && (side === 'RISE' ? card.behaviorText === 'Last candle closed above resistance.' :
                          card.behaviorText === 'Last candle closed below support.')
  const flags = { baseline:true, allow15:!near15, allow5:!near5, allowBoth:!near15 && !near5,
    support5:supports5, support15:supports15, supportBoth:supports5 && supports15,
    rejectEither:m5.behavior===rejection || m15.behavior===rejection,
    breakEither:breakout(m5) || breakout(m15) }
  return tests.filter(([key]) => flags[key]).map(([key]) => key)
}
function cohort(rows) {
  const totalHits = rows.reduce((s,r) => s+Number(r.hit), 0)
  return Object.fromEntries(tests.map(([key]) => {
    const chosen = rows.filter(r => r.passes.includes(key))
    const n = chosen.length, hits = chosen.filter(r => r.hit).length
    const opposite = chosen.filter(r => r.oppositeHit).length
    return [key, { n, hits, misses:n-hits, rate:n ? hits/n:null,
      hitsForgone:totalHits-hits, missesAvoided:rows.length-totalHits-(n-hits),
      randomAtSameEntries:n ? (hits+opposite)/(2*n):null,
      paired95UTCday: key==='allow15' ? dayBlockIntervals(rows,key,10000):null }]
  }))
}
function lowerBound(xs, x) {
  let a = 0, b = xs.length
  while (a < b) {
    const m = Math.floor((a+b)/2)
    if (xs[m]<x) a=m+1
    else b=m
  }
  return a
}

const source = await loadArchive('research-output/touch-003/download-manifest.json', 'm1')
const {candles} = source
const audit = auditCandles(candles)
assert.equal(audit.bars, source.manifest.bars)
const saved = await read('research-output/c5-broad-screen-2026-11-12/observations.json')
const signals = JSON.parse(saved)
const split = candles[0].time + 0.7*(candles.at(-1).time+60-candles[0].time)
const rows = []
let oldT = 0
for (const s of signals) {
  assert(s.confirmedTime>oldT)
  oldT = s.confirmedTime
  const i = s.index
  assert.equal(candles[i].time, s.signalTime)
  assert.equal(candles[i].time+60, s.confirmedTime)
  const ev = evaluateC5LatestClosed(candles.slice(Math.max(0,i+1-C5_CALC_WINDOW),i+1))
  assert(ev?.isQualified && ev.final===s.side && ev.time===s.signalTime)
  const quote = candles[i+1].open
  const current = {time:s.confirmedTime,open:quote,high:quote,low:quote,close:quote,isClosed:false}
  const prefix = candles.slice(i+2-CONTEXT_M1_HISTORY,i+1)
  assert.equal(prefix.length, CONTEXT_M1_HISTORY-1)
  const {m5,m15} = freezeC5ContextSnapshots([...prefix,current],s.side,quote)
  if (rows.length%250===0) {
    const panel = computeMultiTimeframeContext({candles:[...prefix,current],m1Side:s.side,
      livePrice:quote,nowEpoch:s.confirmedTime,feedReady:true})
    for (const [snapshot,card] of [[m5,panel.m5],[m15,panel.m15]]) {
      assert.equal(snapshot.agreement,card.closed?.agreement)
      assert.equal(snapshot.behavior,card.closed?.behavior)
      assert.equal(snapshot.support?.distance,card.closed?.support?.distance)
      assert.equal(snapshot.resistance?.distance,card.closed?.resistance?.distance)
    }
  }
  assert(m5.candleTime+300<=s.confirmedTime && m15.candleTime+900<=s.confirmedTime)
  assert(m5.trend != null && m15.trend != null)
  const observed = observeOpportunity(candles,i,s.side)
  assert.equal(observed.hit,s.hit)
  assert.equal(observed.oppositeHit,s.oppositeHit)
  const passes = passRules(s.side,m5,m15)
  const opposing = s.side==='RISE' ? 'resistance':'support'
  rows.push({confirmedTime:s.confirmedTime,side:s.side,quote,hit:observed.hit,oppositeHit:observed.oppositeHit,passes,
    has5:!!m5[opposing],has15:!!m15[opposing]})
}

const earlier = rows.filter(r=>r.confirmedTime+540<=split)
const later = rows.filter(r=>r.confirmedTime>=split)
const ticks = await loadArchive('research-output/c5-tick-rsi-2026-11-14/data/manifest.json','ticks')
assert.equal(ticks.times.length, ticks.manifest.ticks)
assert.equal(ticks.times.length, ticks.prices.length)
const gaps = new Uint32Array(ticks.times.length)
for (let i=1; i<gaps.length; i++) {
  assert(ticks.times[i]>ticks.times[i-1])
  gaps[i]=gaps[i-1]+Number(ticks.times[i]-ticks.times[i-1]!==2)
}
const tickStart = Date.parse(ticks.manifest.fromUTC)/1000
const tickEnd = Date.parse(ticks.manifest.untilUTC)/1000
const october = rows.filter(r=>r.confirmedTime>=tickStart && r.confirmedTime<tickEnd)
const delayed = {2:[],6:[]}
let skippedTickGaps=0
for (const r of october) {
  const first = lowerBound(ticks.times,r.confirmedTime)
  const end = first+3+270
  if (end>=ticks.times.length || ticks.times[first]-r.confirmedTime>=2 || gaps[first]!==gaps[end]) {
    skippedTickGaps++
    continue
  }
  assert.equal(ticks.prices[first],Math.round(r.quote*100))
  for (const delay of [2,6]) {
    const fill = first+delay/2
    let hi=ticks.prices[fill],lo=hi
    for (let j=fill+1; j<=fill+270; j++) {
      hi=Math.max(hi,ticks.prices[j])
      lo=Math.min(lo,ticks.prices[j])
    }
    const up=hi>=ticks.prices[fill]+1, down=lo<=ticks.prices[fill]-1
    delayed[delay].push({...r,hit:r.side==='RISE'?up:down,oppositeHit:r.side==='RISE'?down:up})
  }
}

const result = {protocol:{symbol:'R_100', primary:'allow15', rules:Object.fromEntries(tests),
  interval:'Paired 10,000 UTC-day bootstrap for the primary M15 veto only. Previously reviewed archive. Secondary rules are exploratory.',
  wickAndBreakout:'Production confirmed-zone context, wick >= half the range and opposite wick shorter. Missing opposing zonelines count as no veto.',
  entry:'C5 M1 closed at confirmation. Only following open supplied to the context as a flat forming M1. Nine subsequent complete M1 high/low ranges, absolute barrier 0.01.',
  tickEntry:'Same fixed candle-context rules, using first quote to observe signal. Fill 2 or 6 seconds after receiving it, start a fresh 540-second window at fill; subsequent 2-second ticks through expiry, integer-cent barrier. Equal common uninterrupted tick coverage.',
  contextVersion:hash(await read('src/lib/timeframes/timeframeContext.ts')),signalArchiveSHA256:hash(saved),
  marketArchiveSHA256:source.digest,tickArchiveSHA256:ticks.digest, tickPeriod:[iso(tickStart),iso(tickEnd)]},
  audit,start:iso(candles[0].time),endExclusive:iso(candles.at(-1).time+60),split:iso(split),
  purgedAtSplit:rows.length-earlier.length-later.length,octoberSignals:october.length,skippedTickGaps,
  levelAvailability:{n:rows.length,m5Opposing:rows.filter(r=>r.has5).length,m15Opposing:rows.filter(r=>r.has15).length},
  all:cohort(rows),earlier:cohort(earlier),later:cohort(later),
  octoberNextTick:cohort(delayed[2]),octoberThreeTicks:cohort(delayed[6])}
await mkdir(output,{recursive:true})
await writeFile(resolve(output,'zones.json'),JSON.stringify(result,null,2)+'\n')
const report=['# M5/M15 confirmation at closed M1 C5 signals','',
  'R_100, absolute One Touch barrier 0.01, nine minutes. The 12-month replay uses the saved common 1,000-minute warmup cohort. Each of its signals and both future price-touch outcomes were recomputed. C5 and the zone context use production code. The panel sees the next open, with its later prices hidden. Near means inside the opposing zone or within 0.25 ATR(14) on that timeframe.',
  '', 'The primary rule skips RISE near M15 resistance and FALL near M15 support. No opposing zone means no veto. The remaining rules are exploratory. All time periods have been reviewed in earlier studies; the later period is a chronological check on the same archive. Each arrow is considered separately and trade windows can overlap.',
  '', '| Rule | Earlier touches / kept | Later touches / kept | Later % | Later random side at same entries | Later misses avoided | Later touches forgone | Oct., 2s delayed touches / kept | Oct., 6s delayed touches / kept |',
  '|---|---:|---:|---:|---:|---:|---:|---:|---:|']
for (const [key,label] of tests) {
  const a=result.earlier[key],b=result.later[key]
  const tick1=result.octoberNextTick[key],tick3=result.octoberThreeTicks[key]
  report.push(`| ${label} | ${a.hits}/${a.n} | ${b.hits}/${b.n} | ${pct(b.rate)} | ${pct(b.randomAtSameEntries)} | ${b.missesAvoided} | ${b.hitsForgone} | ${tick1.hits}/${tick1.n} | ${tick3.hits}/${tick3.n} |`)
}
report.push('',`Split at ${result.split}. The earlier segment excludes ${result.purgedAtSplit} signals whose nine-minute windows could cross the split. The raw-tick sensitivity uses October 1–30 2026 UTC, ${october.length} C5 signals with ${skippedTickGaps} excluded for shared tick coverage. Both side targets are evaluated at the same fill. Payouts, fees, contract availability and broker settlements were unavailable in this replay.`,
  '',`Confirmed opposing zones existed at ${result.levelAvailability.m5Opposing}/${rows.length} M5 readings and ${result.levelAvailability.m15Opposing}/${rows.length} M15 readings, including those zones too far from the entry quote to trigger a veto. Sparse M15 readings limit this result to the implemented settings.`,
  '',`Primary-rule touch-rate change relative to all C5 in the later period, 95% paired UTC-day interval: ${result.later.allow15.paired95UTCday.deltaVsC5.map(x=>(100*x).toFixed(3)).join(' to ')} percentage points. Positive means a higher rate on retained signals. No causal claim follows from comparing the filtered group with all C5.`,
  '', 'Counts for each rule, random-side controls and intervals are in [zones.json](zones.json). Run `node scripts/research-c5-zone-context.mjs` to reproduce.')
await writeFile(resolve(output,'zones.md'),report.join('\n')+'\n')
console.log(report.join('\n'))

// The November check uses just the primary rule fixed on the older archive.
// Generate independent/series.json and entries.json first with the independent replay.
if (process.argv.includes('--november')) {
  const independent = resolve(output,'independent')
  const series = JSON.parse(await readFile(resolve(independent,'series.json')))
  const entries = JSON.parse(await readFile(resolve(independent,'entries.json')))['2']
  const manifest = JSON.parse(await readFile(resolve(independent,'data-manifest.json')))
  const novTimes = series.ticks.map(([t])=>t)
  const bars = []
  for (let i=0; i<series.ticks.length;) {
    const t0 = Math.floor(novTimes[i]/60)*60
    let j=i+1
    while (j<novTimes.length && novTimes[j]<t0+60) j++
    if (j-i===30 && novTimes[i]<t0+2 && novTimes[j-1]-novTimes[i]===58) {
      const part = series.ticks.slice(i,j)
      if (part.every(([t],k)=>t===novTimes[i]+k*2)) {
        const p=part.map(([,q])=>q/100)
        bars.push({time:t0,open:p[0],high:Math.max(...p),low:Math.min(...p),close:p.at(-1),isClosed:true})
      }
    }
    i=j
  }
  assert.equal(bars.length,manifest.fullMinutes)
  const byTime = new Map(bars.map((c,i)=>[c.time,i]))
  let shortHistory=0, presentLevel=0
  const evaluated = []
  for (const e of entries) {
    const i=byTime.get(e.confirmed-60), d=e.side==='RISE'?1:-1
    const tIndex=lowerBound(novTimes,e.confirmed)
    const eligibleBars=CONTEXT_M1_HISTORY-1
    if (i==null || i+1<eligibleBars || bars[i].time-bars[i+1-eligibleBars].time!==(eligibleBars-1)*60) {
      shortHistory++
      continue
    }
    assert(novTimes[tIndex]-e.confirmed<2)
    const quote=series.ticks[tIndex][1]/100
    const current={time:e.confirmed,open:quote,low:quote,high:quote,close:quote,isClosed:false}
    const prior=bars.slice(i+1-eligibleBars,i+1)
    const {m15}=freezeC5ContextSnapshots([...prior,current],e.side,quote)
    assert(m15.trend!=null && m15.candleTime+900<=e.confirmed)
    if (e.side==='RISE' ? m15.resistance : m15.support) presentLevel++
    const processing=novTimes[tIndex]+2
    const fill=lowerBound(novTimes,processing+1), stop=lowerBound(novTimes,processing+541)
    assert.equal(novTimes[fill],e.immediate.entry)
    assert.equal(processing+540,e.immediate.expiry)
    const entryPrice=series.ticks[fill][1], changes=series.ticks.slice(fill+1,stop).map(([,p])=>d*(p-entryPrice))
    const hit=changes.some(v=>v>=1), oppositeHit=changes.some(v=>v<=-1)
    assert.equal(hit,e.immediate.hit)
    assert.equal(oppositeHit,e.immediate.opposite)
    evaluated.push({confirmedTime:e.confirmed,side:e.side,passes:nearOpposing(m15,e.side)?['baseline']:['baseline','allow15'],hit,oppositeHit})
  }
  const {baseline,allow15} = cohort(evaluated)
  const summary = { dates:['2026-11-01T00:00:00Z','2026-11-14T00:00:00Z'],study:'Primary preselected M15 veto only',processingDelaySeconds:2,
    dataHashSHA256:manifest.dataHashSHA256, c5Total:series.signals.length,
    excludedRawCoverage:series.signals.length-entries.length, excludedSubsequentlyForShortContext:shortHistory,
    contextAvailable:evaluated.length, opposingZonePresent:presentLevel,
    baseline,allow15, observationsSkipped:evaluated.filter(r=>!r.passes.includes('allow15')) }
  await writeFile(resolve(output,'zones-november.json'),JSON.stringify(summary,null,2)+'\n')
  const lines=['# Fresh November replay of the M15 veto','',
    `November 1–13 2026 UTC. The primary rule on the earlier archive was fixed before this replay. Skip RISE near M15 resistance and FALL near M15 support. A zone counts if the initial decision quote is inside it or within 0.25 ATR(14) of it. No available opposing zone passes the veto. Other earlier filters were deliberately left out of this fresh comparison.`,
    '', `The independent tick replay had ${summary.c5Total} confirmed signals. ${summary.excludedRawCoverage} lacked common raw-tick/RSI outcome coverage and ${shortHistory} more lacked full context history after the start or a gap. Of the remaining ${evaluated.length}, ${presentLevel} had any opposing M15 zone and ${evaluated.length-allow15.n} were inside/near it.`,
    '', `At two seconds processing delay, all C5 produced ${baseline.hits}/${baseline.n} price touches (${pct(baseline.rate)}). The M15 veto retained ${allow15.hits}/${allow15.n} (${pct(allow15.rate)}). It avoided ${allow15.missesAvoided} misses and gave up ${allow15.hitsForgone} touches.`,
    '', 'The entry was the first quote strictly after signal receipt plus two seconds, expiry nine minutes after processing; barrier 0.01 price units. Results matched the independent tick outcomes on the common sample. Trade windows can overlap. This is a price-path check with hypothetical fills. Actual quotes, payouts and broker settlements were unavailable.']
  await writeFile(resolve(output,'zones-november.md'),lines.join('\n')+'\n')
  console.log(lines.join('\n'))
}
