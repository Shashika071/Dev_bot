// Secondary analysis of the supplied indicator as M5/M15 context for closed M1 C5.
// Reads the same saved quotes and fixed immediate fills as the C5 timing replays.
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { trendReactorSeries } from './lib/c5-trend-reactor.mjs'

const research = new URL('../research-output/', import.meta.url)
const output = new URL('c5-reactor-2026-11-15/', research)
const prior = 'c5-manual-evidence-2026-11-15/'
const read = async path => JSON.parse(await readFile(new URL(path, research), 'utf8'))

// Only the close is used by the supplied entry conditions. Validate every
// underlying two-second tick before admitting a completed UTC bucket.
function closedRegimes(times, prices, seconds) {
  const bars = []
  for (let first = 0; first < times.length;) {
    const open = Math.floor(times[first] / seconds) * seconds
    let stop = first + 1
    let complete = times[first] - open < 2
    while (stop < times.length && times[stop] < open + seconds) {
      if (times[stop] !== times[stop - 1] + 2) complete = false
      stop++
    }
    if (complete && stop - first === seconds / 2) {
      bars.push({ time: open, close: prices[stop - 1] })
    }
    first = stop
  }
  const { regime } = trendReactorSeries(bars, seconds)
  const atClose = new Map()
  let count = 0
  for (let i = 0; i < bars.length; i++) {
    count = i > 0 && bars[i].time === bars[i - 1].time + seconds ? count + 1 : 1
    if (count >= 200) atClose.set(bars[i].time + seconds, regime[i])
  }
  return atClose
}

const rules = [
  ['C5 alone', () => true],
  ['M5 agrees', r => r.m5 === r.side],
  ['M15 agrees', r => r.m15 === r.side],
  ['Both M5 and M15 agree', r => r.m5 === r.side && r.m15 === r.side],
]

function compare(times, prices, entries) {
  assert.equal(times.length, prices.length)
  const five = closedRegimes(times, prices, 300)
  const fifteen = closedRegimes(times, prices, 900)
  const rows = []
  for (const entry of entries) {
    assert(['RISE', 'FALL'].includes(entry.side))
    assert.equal(typeof entry.hit, 'boolean')
    assert.equal(typeof entry.opposite, 'boolean')
    const m5 = five.get(Math.floor(entry.confirmed / 300) * 300)
    const m15 = fifteen.get(Math.floor(entry.confirmed / 900) * 900)
    if (m5 !== undefined && m15 !== undefined) {
      rows.push({ ...entry, m5, m15, side: entry.side === 'RISE' ? 1 : -1 })
    }
  }
  const totalHits = rows.filter(r => r.hit).length
  const reports = rules.map(([name, keep]) => {
    const selected = rows.filter(keep)
    const hits = selected.filter(r => r.hit).length
    const opposite = selected.filter(r => r.opposite).length
    const misses = selected.length - hits
    return { name, kept: selected.length, hits, misses, rate: selected.length ? hits / selected.length : null,
      skippedHits: totalHits - hits, skippedMisses: rows.length - totalHits - misses,
      randomAtSameEntries: selected.length ? (hits + opposite) / (2 * selected.length) : null }
  })
  return { eligibleFills: entries.length, warmCommon: rows.length, excluded: entries.length - rows.length, reports }
}

async function october() {
  const archive = 'c5-tick-rsi-2026-11-14/data/'
  const manifest = await read(archive + 'manifest.json')
  assert.equal(manifest.symbol, 'R_100')
  assert.equal(manifest.complete, true)
  const times = [], prices = []
  for (const part of manifest.pages.toSorted((a, b) => a.first - b.first)) {
    const page = await read(archive + part.file)
    assert.equal(page.times.length, page.prices.length)
    assert.equal(page.times.length, part.ticks)
    assert(!times.length || times.at(-1) < page.times[0])
    times.push(...page.times)
    prices.push(...page.prices)
  }
  assert.equal(times.length, manifest.ticks)
  const events = await read(prior + 'timing-events.json')
  return compare(times, prices, events.map(e => ({ confirmed: e.confirmed, side: e.side, ...e.rules.immediate[2] })))
}

async function november() {
  const { ticks } = await read(prior + 'independent/series.json')
  const events = (await read(prior + 'independent/entries.json'))[2]
  return compare(ticks.map(([t]) => t), ticks.map(([, cents]) => cents / 100),
    events.map(e => ({ confirmed: e.confirmed, side: e.side, ...e.immediate })))
}

const results = { October: await october(), November: await november() }
const lines = ['# Trend Reactor on closed five- and fifteen-minute bars', '',
  'Exploratory check using one-minute C5 signals, with immediate entry and the same two-second processing allowance as the tick replay. RISE requires a bullish active Reactor state on the selected timeframe. FALL requires a bearish state. Only the latest completed UTC bar was visible at the signal. Each timeframe had to have 200 consecutive completed bars after startup or a gap. Each period uses a common eligible sample across these four rows.', '',
  '| Period (UTC) | Rule | Touches / kept | Touch rate | Misses avoided | Touches forgone | Random side at same fills |',
  '|---|---|---:|---:|---:|---:|---:|']
const pct = value => value == null ? '—' : (value * 100).toFixed(2) + '%'
for (const [period, result] of Object.entries(results)) {
  for (const r of result.reports) lines.push(`| ${period} | ${r.name} | ${r.hits}/${r.kept} | ${pct(r.rate)} | ${r.skippedMisses} | ${r.skippedHits} | ${pct(r.randomAtSameEntries)} |`)
}
lines.push('', `October 1–30 had ${results.October.warmCommon}/${results.October.eligibleFills} C5 entries with full higher-timeframe history. November 1–13 had ${results.November.warmCommon}/${results.November.eligibleFills}. Signals with missing context were excluded from all four rows. All dates are in 2026. Each signal was evaluated separately, so outcome windows can overlap.`, '',
  'These tests used the defaults from Binary Campus Trend Reactor (BigBeluga, enhanced by Binary Campus), with CCI(25) on close, threshold crossings at +50/−50 and EMA(200). The 20-bar trail is visual. This study estimates touches of an absolute ±0.01 barrier on the public R_100 quote path. Actual purchase price, payout and settlement are unavailable for these entries.', '',
  'Run `node scripts/research-c5-reactor-timeframes.mjs` after generating the October and November tick timing results. [Indicator license](https://creativecommons.org/licenses/by-nc-sa/4.0/)')
await mkdir(output, { recursive: true })
await writeFile(new URL('timeframes.json', output), JSON.stringify(results, null, 2) + '\n')
await writeFile(new URL('timeframes.md', output), lines.join('\n') + '\n')
console.log(lines.join('\n'))
