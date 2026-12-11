/**
 * Technical indicators module (zero external dependencies, Node.js & Browser ES Module).
 */

/**
 * Extract finite numeric prices from an input array.
 * @param {number[]} prices
 * @returns {number[]}
 */
function sanitizePrices(prices) {
  if (!Array.isArray(prices)) return [];
  return prices.filter((p) => typeof p === 'number' && Number.isFinite(p));
}

/**
 * Simple Moving Average (SMA).
 * @param {number[]} prices
 * @param {number} [period=14]
 * @returns {number|null}
 */
export function calculateSMA(prices, period = 14) {
  const clean = sanitizePrices(prices);
  if (clean.length === 0) return null;
  const windowSize = Math.max(1, Math.min(clean.length, Math.floor(period)));
  const slice = clean.slice(-windowSize);
  let sum = 0;
  for (let i = 0; i < slice.length; i += 1) {
    sum += slice[i];
  }
  return sum / slice.length;
}

/**
 * Exponential Moving Average (EMA).
 * Seeded with SMA of the initial period window, then smoothed forward.
 * @param {number[]} prices
 * @param {number} [period=14]
 * @returns {number|null}
 */
export function calculateEMA(prices, period = 14) {
  const clean = sanitizePrices(prices);
  if (clean.length === 0) return null;
  const p = Math.max(1, Math.floor(period));
  const seedLen = Math.min(clean.length, p);
  let ema = 0;
  for (let i = 0; i < seedLen; i += 1) {
    ema += clean[i];
  }
  ema /= seedLen;

  const k = 2 / (p + 1);
  for (let i = seedLen; i < clean.length; i += 1) {
    ema = clean[i] * k + ema * (1 - k);
  }
  return ema;
}

/**
 * Relative Strength Index (RSI) using Wilder's smoothing.
 * Returns a value in [0, 100]. Defaults to 50 when fewer than 2 prices exist.
 * @param {number[]} prices
 * @param {number} [period=14]
 * @returns {number}
 */
export function calculateRSI(prices, period = 14) {
  const clean = sanitizePrices(prices);
  if (clean.length < 2) return 50;

  const p = Math.max(1, Math.floor(period));
  const deltas = [];
  for (let i = 1; i < clean.length; i += 1) {
    deltas.push(clean[i] - clean[i - 1]);
  }

  const effectivePeriod = Math.min(p, deltas.length);
  let gainSum = 0;
  let lossSum = 0;

  for (let i = 0; i < effectivePeriod; i += 1) {
    if (deltas[i] > 0) gainSum += deltas[i];
    else if (deltas[i] < 0) lossSum += -deltas[i];
  }

  let avgGain = gainSum / effectivePeriod;
  let avgLoss = lossSum / effectivePeriod;

  for (let i = effectivePeriod; i < deltas.length; i += 1) {
    const gain = deltas[i] > 0 ? deltas[i] : 0;
    const loss = deltas[i] < 0 ? -deltas[i] : 0;
    avgGain = (avgGain * (effectivePeriod - 1) + gain) / effectivePeriod;
    avgLoss = (avgLoss * (effectivePeriod - 1) + loss) / effectivePeriod;
  }

  if (avgGain === 0 && avgLoss === 0) return 50;
  if (avgLoss === 0) return 100;
  if (avgGain === 0) return 0;

  const rs = avgGain / avgLoss;
  const rsi = 100 - 100 / (1 + rs);
  return Math.max(0, Math.min(100, rsi));
}

/**
 * Population Standard Deviation over the most recent `period` prices.
 * @param {number[]} prices
 * @param {number} [period=20]
 * @returns {number|null}
 */
export function calculateStdDev(prices, period = 20) {
  const clean = sanitizePrices(prices);
  if (clean.length === 0) return null;
  if (clean.length === 1) return 0;

  const windowSize = Math.max(1, Math.min(clean.length, Math.floor(period)));
  const slice = clean.slice(-windowSize);
  let sum = 0;
  for (let i = 0; i < slice.length; i += 1) {
    sum += slice[i];
  }
  const mean = sum / slice.length;

  let sqDiffSum = 0;
  for (let i = 0; i < slice.length; i += 1) {
    const diff = slice[i] - mean;
    sqDiffSum += diff * diff;
  }
  return Math.sqrt(sqDiffSum / slice.length);
}

/**
 * Bollinger Bands around SMA.
 * @param {number[]} prices
 * @param {number} [period=20]
 * @param {number} [multiplier=2]
 * @returns {{ middle: number, upper: number, lower: number, stdDev: number, bandwidth: number, percentB: number }|null}
 */
export function calculateBollingerBands(prices, period = 20, multiplier = 2) {
  const clean = sanitizePrices(prices);
  if (clean.length === 0) return null;

  const middle = calculateSMA(clean, period);
  const stdDev = calculateStdDev(clean, period);
  const upper = middle + multiplier * stdDev;
  const lower = middle - multiplier * stdDev;
  const bandwidth = middle !== 0 ? (upper - lower) / middle : 0;
  const latest = clean[clean.length - 1];
  const percentB = upper !== lower ? (latest - lower) / (upper - lower) : 0.5;

  return {
    middle,
    upper,
    lower,
    stdDev,
    bandwidth,
    percentB
  };
}

/**
 * Fractional deviation from reference price (e.g. -0.01 means 1% below SMA).
 * @param {number} price
 * @param {number} reference
 * @returns {number}
 */
export function calculateDeviationRatio(price, reference) {
  if (!Number.isFinite(price) || !Number.isFinite(reference) || reference === 0) {
    return 0;
  }
  return (price - reference) / reference;
}

/**
 * Percentage deviation from reference price in percentage points (e.g. -1.0 means -1%).
 * @param {number} price
 * @param {number} reference
 * @returns {number}
 */
export function calculateDeviationPct(price, reference) {
  return calculateDeviationRatio(price, reference) * 100;
}

/**
 * Short-term price momentum as fractional return over `lookback` ticks.
 * @param {number[]} prices
 * @param {number} [lookback=2]
 * @returns {number}
 */
export function calculateMomentum(prices, lookback = 2) {
  const clean = sanitizePrices(prices);
  if (clean.length < 2) return 0;
  const steps = Math.max(1, Math.min(clean.length - 1, Math.floor(lookback)));
  const current = clean[clean.length - 1];
  const prior = clean[clean.length - 1 - steps];
  if (!prior || prior === 0) return 0;
  return (current - prior) / prior;
}
