/** Offline candle approximation; no account, broker orders, or parameter fitting. */
import { readFileSync } from 'node:fs'
import { createServer } from 'vite'

const input = process.argv[2] || 'research-output/candles.json'
const minutes = Number(process.argv[3] || 9)
if (!Number.isSafeInteger(minutes) || minutes <= 0) throw new Error('Expiry must be positive whole minutes')
const data = JSON.parse(readFileSync(input, 'utf8'))
if (data.symbol !== 'R_100' || data.granularity !== 60 || !Array.isArray(data.candles)) throw new Error('Expected R_100 M1 candle dataset')
const candles = data.candles.filter(candle => candle.isClosed)
const vite = await createServer({ configFile: false, logLevel: 'error', server: { middlewareMode: true, hmr: false }, appType: 'custom' })
try {
  const { evaluateRiseFallSignals } = await vite.ssrLoadModule('/src/lib/strategy/riseFallSignal.ts')
  const signals = evaluateRiseFallSignals(candles)
  const byTime = new Map(candles.map((candle, index) => [candle.time, index]))
  let wins = 0, losses = 0, skippedMissing = 0, skippedOpen = 0, lossRun = 0, longestLossRun = 0, lastExpiry = 0
  for (const signal of signals) {
    if (!signal.qualified || !signal.side) continue
    const index = byTime.get(signal.candleTime)
    const entryTime = signal.candleTime + 60
    if (entryTime < lastExpiry) { skippedOpen++; continue }
    const window = candles.slice(index + 1, index + 1 + minutes)
    if (window.length !== minutes || window.some((candle, offset) => candle.time !== entryTime + offset * 60)) {
      skippedMissing++; continue
    }
    const entry = window[0].open
    const exit = window.at(-1).close
    const won = signal.side === 'RISE' ? exit > entry : exit < entry
    if (won) { wins++; lossRun = 0 } else { losses++; lossRun++; longestLossRun = Math.max(longestLossRun, lossRun) }
    lastExpiry = entryTime + minutes * 60
  }
  console.log(JSON.stringify({
    strategy: 'C5_REACTOR', source: input, expiryMinutes: minutes, candles: candles.length,
    firstCandle: new Date(candles[0].time * 1000).toISOString(), lastCandle: new Date(candles.at(-1).time * 1000).toISOString(),
    trades: wins + losses, wins, losses, winRate: wins / (wins + losses), longestLossRun,
    skippedMissing, skippedOpen, assumedNetReturn: .86, breakEvenWinRate: 1 / 1.86,
    flatStakeNetUnits: wins * .86 - losses,
    limitations: 'Candle approximation: entry next-minute open, exit expiry-minute close, ties lose. One open contract at a time. Fixed 86% net win return, no recovery staking or six-loss halt simulated. No execution delay or actual quotes. Indicator seeds depend on loaded history. This previously inspected dataset is not an untouched holdout. Not broker or forward-demo validation.',
  }, null, 2))
} finally { await vite.close() }
