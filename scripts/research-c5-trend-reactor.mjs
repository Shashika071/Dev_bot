// Offline annual M1 replay. Run from the repository root with Node.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createJiti } from 'jiti'
import { trendReactorSeries } from './lib/c5-trend-reactor.mjs'
import { auditCandles, observeOpportunity, dayBlockIntervals } from './lib/c5-filter-screen.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const output = resolve(root, 'research-output/c5-reactor-2026-11-15')
const manifestPath = resolve(root, 'research-output/touch-003/download-manifest.json')
const signalPath = resolve(root, 'research-output/c5-broad-screen-2026-11-12/observations.json')
const jiti = createJiti(import.meta.url, { fsCache:false })
const { evaluateC5LatestClosed, C5_CALC_WINDOW } = await jiti.import('../src/lib/strategy/c5Strategy.ts')
const [rawManifest, rawSignals] = await Promise.all([readFile(manifestPath), readFile(signalPath)])
const manifest = JSON.parse(rawManifest)
assert(manifest.complete && manifest.symbol === 'R_100' && manifest.granularity === 60)
const candles = []
const digest = createHash('sha256').update(rawManifest)
for (const page of manifest.pages.toSorted((a, b) => a.first - b.first)) {
  const raw = await readFile(resolve(dirname(manifestPath), page.file))
  digest.update(page.file).update(raw)
  const batch = JSON.parse(raw)
  assert(batch.length === page.bars && batch[0].time === page.first && batch.at(-1).time === page.last)
  candles.push(...batch)
}
const audit = auditCandles(candles)
assert.equal(audit.bars, manifest.bars)

const series = trendReactorSeries(candles)
const rows = []
for (const signal of JSON.parse(rawSignals)) {
  const { index, side, confirmedTime } = signal
  assert(!rows.length || rows.at(-1).confirmedTime < confirmedTime)
  assert(candles[index].time + 60 === confirmedTime && candles[index].time === signal.signalTime)
  assert.equal(candles[index].time - candles[index - 999].time, 999 * 60)
  const ev = evaluateC5LatestClosed(candles.slice(index + 1 - C5_CALC_WINDOW, index + 1))
  assert(ev?.isQualified && ev.time === signal.signalTime && ev.final === side)
  const outcome = observeOpportunity(candles, index, side)
  assert(outcome.hit === signal.hit && outcome.oppositeHit === signal.oppositeHit)
  const regime = series.regime[index], arrow = series.arrow[index]
  const direction = side === 'RISE' ? 1 : -1
  const passes = ['baseline']
  if (regime === direction) passes.push('agreement')
  if (arrow === direction) passes.push('sameBarArrow')
  assert(!arrow || arrow === regime)
  rows.push({ confirmedTime, side, regime, arrow, trend:series.trend[index], passes,
    ema:series.ema[index], cci:series.cci[index], hit:outcome.hit, oppositeHit:outcome.oppositeHit })
}

await mkdir(output, { recursive:true })
await writeFile(resolve(output, 'year-events.json'), JSON.stringify(rows))
const start = candles[0].time, end = candles.at(-1).time + 60, split = start + 0.7 * (end - start)
const rules = { baseline:'All C5', agreement:'CCI bias and EMA200 agree with C5', sameBarArrow:'Matching arrow on the C5 candle' }
function stats(cohort) {
  const hitTotal = cohort.filter(r => r.hit).length
  return Object.fromEntries(Object.keys(rules).map(rule => {
    const selected = cohort.filter(r => r.passes.includes(rule))
    const trades = selected.length, hits = selected.filter(r => r.hit).length, misses = trades - hits
    const oppositeHits = selected.filter(r => r.oppositeHit).length
    return [rule, { trades, hits, misses, skippedHits:hitTotal - hits, skippedMisses:cohort.length - hitTotal - misses,
      hitRate:trades ? hits / trades : null, randomSideRate:trades ? (hits + oppositeHits) / (2 * trades) : null,
      interval:rule === 'baseline' ? null : dayBlockIntervals(cohort, rule, 10000) }]
  }))
}
const iso = epoch => new Date(epoch * 1000).toISOString()
const early = rows.filter(r => r.confirmedTime + 540 <= split)
const late = rows.filter(r => r.confirmedTime >= split)
const result = {
  fromUTC:iso(start), untilExclusiveUTC:iso(end), splitUTC:iso(split), crossing:rows.length - early.length - late.length,
  audit, dataHash:digest.digest('hex'), signalHash:createHash('sha256').update(rawSignals).digest('hex'),
  protocol:{ market:'R_100', intervalSeconds:60, barrier:0.01, durationSeconds:540, rules,
    entry:'Next M1 open, measure nine complete M1 high/low ranges. Hypothetical zero-latency fill.',
    arrow:'Fresh arrow and qualifying C5 on the same closed bar; no waiting for a later arrow.',
    indicator:'Default momentum state flips when close-based CCI(25) crosses above +50 or below -50. A qualifying regime also needs close on the matching side of EMA(200). One arrow per CCI bias once EMA agrees. Trail(20) and extreme markers do not vote.',
    cohort:'Production closed C5 rechecked on its trailing up-to-260-bar window, archived common 1,000-bar contiguous warmup. Indicator state resets at gaps; overlapping opportunities included.',
    uncertainty:'UTC-day paired percentile bootstrap (10,000 resamples), pointwise per rule, exploratory and not corrected for two rules. The interval measures change vs all C5 and change vs random at the same filtered times.' },
  all:stats(rows), earlier:stats(early), later:stats(late) }
await writeFile(resolve(output, 'year.json'), JSON.stringify(result, null, 2) + '\n')
const pct = rate => (100 * rate).toFixed(2) + '%'
const lines = ['# Trend Reactor with one-minute C5 on R_100', '',
  `The candle archive runs from ${iso(start)} up to ${iso(end)} (exclusive). This uses ${audit.bars.toLocaleString('en-US')} completed minute candles. Only the indicator state available at the C5 close is used. Both rules use the pasted defaults. The trail and extreme markers are display features.`, '',
  'The target is an absolute 0.01 price move in the C5 direction within nine minutes. Entry uses the next minute’s opening quote. The result counts price touches on the next nine candles. Broker purchase prices, processing delay, actual barriers and settlements are unavailable in the candle study.', '',
  '| Period | Filter | Touches / taken | Touch rate | Random side at same entries | Misses taken | Misses skipped | Touches skipped |',
  '|---|---|---:|---:|---:|---:|---:|---:|']
for (const [name, cohort] of [['Full year',result.all],['Earlier 70%',result.earlier],['Later 30%',result.later]]) {
  for (const [rule, r] of Object.entries(cohort)) {
    lines.push(`| ${name} | ${rules[rule]} | ${r.hits} / ${r.trades} | ${pct(r.hitRate)} | ${pct(r.randomSideRate)} | ${r.misses} | ${r.skippedMisses} | ${r.skippedHits} |`)
  }
}
lines.push('', `The chronological split is ${iso(split)}. ${result.crossing} signals cross it and are omitted from the two separate periods. This archive has been used in prior research. Random side means the expected touch rate for equally likely RISE and FALL at exactly those entries. Windows can overlap.`, '',
  'Agreement uses the holding CCI bias and current EMA direction. The fresh-arrow rule requires a matching arrow on the same closed minute as C5. The indicator may produce its one arrow several bars after a bias flip if the EMA agrees later.', '',
  'Adapted from Binary Campus Trend Reactor, © BigBeluga, rebranded and enhanced by Binary Campus. The replay translates the signal conditions into JavaScript. [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) · [Pine floating-point comparison semantics](https://www.tradingview.com/pine-script-docs/language/type-system/)', '',
  'Run `node scripts/research-c5-trend-reactor.mjs` to reproduce. [Detailed statistics and day-block intervals](year.json) · [Timestamped observations](year-events.json)')
await writeFile(resolve(output, 'year.md'), lines.join('\n') + '\n')
console.log(lines.join('\n'))
