// Public R_100 historical prices only. Default is an offline run using the saved pages.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { createJiti } from 'jiti'
import { PublicHistory } from './public-history.mjs'

const directory = fileURLToPath(new URL('../research-output/c5-manual-evidence-2026-11-15/independent/', import.meta.url))
const from = Date.parse('2026-11-01T00:00:00Z') / 1000
const until = Date.parse('2026-11-14T00:00:00Z') / 1000
const begin = from - 300 * 60
const end = until + 610
const chunk = 1800
const inputs = []
for (let start = begin; start < end; start += chunk) {
  inputs.push({ start, end: Math.min(end, start + chunk), path: directory + 'pages/' + start + '.json' })
}
await mkdir(directory + 'pages', { recursive: true })
const protocol = {
  symbol: 'R_100', startUTC: '2026-11-01T00:00:00Z', untilExclusiveUTC: '2026-11-14T00:00:00Z',
  before: 'Last 13 fully completed UTC days available after October as of 2026-11-14 23:26 UTC; fixed before viewing these results.',
  signal: 'Exact production evaluateC5All on closed M1 bars; 260 M1 pre-roll. Independent dates from original October RSI test.',
  entry: 'See the first tick at/after C5 confirmation; baseline decision now. RSI(10) Wilder tick RSI, minimum 260 consecutive warmup ticks. First RSI <=20 RISE or >=80 FALL within [confirmation, next M1 close); skip otherwise.',
  timing: 'First fill tick strictly after decision tick + processing delay 0/2/5s. Expiry at processing + 540s. Only subsequent ticks through expiry count. Match baseline on the same qualifying C5 signals; side control at same delayed fill.',
  eligibility: 'Drop gap/RSI unavailable for common confirmation to confirmation+606 seconds, and reject incomplete individual quote minutes for gap-affected signal construction. No price or payout assumptions beyond raw underlying prices.',
  primaryProcessingDelay: 0, processingDelaySensitivity: [2, 5], barrierInPriceUnits: 0.01,
}
await writeFile(directory + 'protocol.json', JSON.stringify(protocol, null, 2))

if (process.argv.includes('--download')) {
  const api = new PublicHistory()
  try {
    await api.connect()
    for (let offset = 0; offset < inputs.length; offset += 4) {
      // Keep the request rate well below the reported public socket limit.
      await Promise.all(inputs.slice(offset, offset + 4).map(async ({ start, end, path }) => {
        try { await readFile(path); return } catch (error) { if (error.code !== 'ENOENT') throw error }
        let response
        for (let attempt = 0; attempt < 5; attempt++) {
          try {
            response = await api.request({ ticks_history: 'R_100', style: 'ticks', count: 1000, start: String(start - 2), end: String(end) })
            break
          } catch (error) {
            if (attempt === 4) throw error
            await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** attempt))
          }
        }
        const { times, prices } = response.history
        if (!times.length || times.length !== prices.length || times.length === 1000 || times[0] < start - 2 || times.at(-1) > end) {
          throw new Error('Incomplete page boundary at ' + start)
        }
        const ticks = times.map((time, i) => [time, prices[i]]).filter(([time]) => time >= start && time < end)
        await writeFile(path + '.part', JSON.stringify(ticks))
        await rename(path + '.part', path)
      }))
      if (offset % 80 === 0) console.log('Public quote blocks checked', offset + 1, '/', inputs.length)
      await new Promise(resolve => setTimeout(resolve, 200))
    }
  } finally { api.close() }
}

const digest = createHash('sha256')
const ticks = []
let lastTime = -Infinity
for (const { path, start, end } of inputs) {
  const raw = await readFile(path)
  digest.update(raw)
  for (const [t, p] of JSON.parse(raw)) {
    if (t < start || t >= end || t <= lastTime || !Number.isFinite(p) || p <= 0 ||
        Math.abs(Math.round(100 * p) - 100 * p) > 1e-6) throw new Error('Invalid R_100 quote at ' + t)
    ticks.push([t, Math.round(100 * p)])
    lastTime = t
  }
}
const candles = []
for (let i = 0; i < ticks.length;) {
  const minute = Math.floor(ticks[i][0] / 60) * 60
  let j = i + 1
  while (j < ticks.length && ticks[j][0] < minute + 60) j++
  const bucket = ticks.slice(i, j)
  if (j - i === 30 && bucket.every(([t], k) => t === bucket[0][0] + 2*k)) {
    const prices = bucket.map(([,p]) => p / 100)
    candles.push({ time: minute, open: prices[0], high: Math.max(...prices), low: Math.min(...prices), close: prices.at(-1), isClosed: true })
  }
  i = j
}
const jiti = createJiti(import.meta.url, { fsCache: false })
const { evaluateC5All } = await jiti.import('../src/lib/strategy/c5Strategy.ts')
const signals = evaluateC5All(candles).filter(s => s.isQualified && s.time + 60 >= from && s.time + 60 < until)
const gapCount = ticks.slice(1).reduce((n, [t], i) => n + Number(t !== ticks[i][0] + 2),0)
await writeFile(directory + 'series.json', JSON.stringify({ ticks, signals: signals.map(s => ({ confirmed: s.time + 60, side: s.final })) }))
const summary = { quotes: ticks.length, gaps: gapCount, fullMinutes: candles.length, confirmedSignals: signals.length, dataHashSHA256: digest.digest('hex') }
await writeFile(directory + 'data-manifest.json', JSON.stringify(summary, null, 2))
console.log(summary)
