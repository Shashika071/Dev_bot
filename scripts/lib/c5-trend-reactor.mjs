// Research translation of Binary Campus Trend Reactor's entry conditions.
// © BigBeluga | Rebranded & Enhanced by Binary Campus. Adapted for a closed-bar replay.
// CC BY-NC-SA 4.0: https://creativecommons.org/licenses/by-nc-sa/4.0/
const cciLength = 25
const emaAlpha = 2 / 201

export function trendReactorSeries(candles, barSeconds = 60) {
  const regime = new Int8Array(candles.length)
  const arrow = new Int8Array(candles.length)
  const trend = new Int8Array(candles.length)
  const ema = new Float64Array(candles.length)
  const cci = new Float64Array(candles.length).fill(NaN)
  let start = 0, bias = 0, lock = 0
  for (let i = 0; i < candles.length; i++) {
    const close = candles[i].close
    if (i === 0 || candles[i].time !== candles[i - 1].time + barSeconds) {
      start = i
      bias = 0
      lock = 0
    }
    ema[i] = i === start ? close : emaAlpha * close + (1 - emaAlpha) * ema[i - 1]
    if (i - start + 1 < cciLength) continue

    // Center the sum relative to close so a flat window has zero deviation.
    let centeredSum = 0
    for (let j = i - cciLength + 1; j <= i; j++) centeredSum += candles[j].close - close
    const meanDelta = centeredSum / cciLength
    let deviation = 0
    for (let j = i - cciLength + 1; j <= i; j++) deviation += Math.abs((candles[j].close - close) - meanDelta)
    if (deviation > 0) cci[i] = -meanDelta / (0.015 * deviation / cciLength)

    // Pine's float comparisons round operands to nine fractional places.
    const current = Math.round(cci[i] * 1e9) / 1e9
    const previous = Math.round(cci[i - 1] * 1e9) / 1e9
    const oldBias = bias
    if (previous <= 50 && current > 50) bias = 1
    if (previous >= -50 && current < -50) bias = -1
    if (bias !== oldBias) lock = 0
    trend[i] = bias
    const emaSide = Math.sign(Math.round(close * 1e9) - Math.round(ema[i] * 1e9))
    if (bias !== 0 && bias === emaSide) {
      regime[i] = bias
      if (lock !== bias) {
        arrow[i] = bias
        lock = bias
      }
    }
  }
  return { regime, arrow, trend, ema, cci }
}
