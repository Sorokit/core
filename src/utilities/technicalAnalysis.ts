/**
 * Technical analysis indicators (#1167): SMA, EMA, RSI, MACD, Stochastic and
 * crossover signals.
 *
 * Every indicator returns an array the same length as its input, with `null`
 * where there is not enough history yet, so index `i` of any result refers to
 * the same candle as index `i` of the prices. An indicator also accepts another
 * indicator's output as input (leading `null`s are skipped), which is how they
 * are chained, e.g. `ema(rsi(closes), 5)`.
 *
 * Prices are ordered oldest first. Invalid periods, non-finite values and gaps
 * inside a series throw a `RangeError`.
 */

export type Series = ReadonlyArray<number | null>;

export interface Candle {
  high: number;
  low: number;
  close: number;
}

export interface MacdResult {
  macd: Array<number | null>;
  signal: Array<number | null>;
  histogram: Array<number | null>;
}

export interface StochasticResult {
  k: Array<number | null>;
  d: Array<number | null>;
}

export interface CrossoverSignal {
  index: number;
  /** "bullish": the first series crossed above the second; "bearish": below. */
  type: "bullish" | "bearish";
}

function assertPeriod(period: number, name = "period"): void {
  if (!Number.isInteger(period) || period < 1) {
    throw new RangeError(`${name} must be a positive integer`);
  }
}

/** Splits off the leading nulls and checks that what follows is gap-free. */
function split(series: Series): { offset: number; values: number[] } {
  let offset = 0;
  while (offset < series.length && series[offset] === null) offset += 1;
  const values = series.slice(offset) as number[];
  if (!values.every((value) => Number.isFinite(value))) {
    throw new RangeError("series must contain only finite numbers after its leading nulls");
  }
  return { offset, values };
}

const empty = (length: number): Array<number | null> => new Array<number | null>(length).fill(null);

/** Simple moving average. */
export function sma(series: Series, period: number): Array<number | null> {
  assertPeriod(period);
  const { offset, values } = split(series);
  const out = empty(series.length);
  for (let i = period - 1; i < values.length; i += 1) {
    // Summed per window rather than as a running total, so rounding error does not accumulate.
    let sum = 0;
    for (let j = i - period + 1; j <= i; j += 1) sum += values[j]!;
    out[offset + i] = sum / period;
  }
  return out;
}

/** Exponential moving average with smoothing 2/(period+1), seeded with the SMA. */
export function ema(series: Series, period: number): Array<number | null> {
  assertPeriod(period);
  const { offset, values } = split(series);
  const out = empty(series.length);
  if (values.length < period) return out;
  const k = 2 / (period + 1);
  let current = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  out[offset + period - 1] = current;
  for (let i = period; i < values.length; i += 1) {
    current += (values[i]! - current) * k;
    out[offset + i] = current;
  }
  return out;
}

/** Relative strength index (0-100) with Wilder's smoothing. A flat series reads 50. */
export function rsi(series: Series, period = 14): Array<number | null> {
  assertPeriod(period);
  const { offset, values } = split(series);
  const out = empty(series.length);
  let gain = 0;
  let loss = 0;
  for (let i = 1; i < values.length; i += 1) {
    const change = values[i]! - values[i - 1]!;
    const up = Math.max(change, 0);
    const down = Math.max(-change, 0);
    if (i <= period) {
      gain += up / period;
      loss += down / period;
      if (i < period) continue;
    } else {
      gain = (gain * (period - 1) + up) / period;
      loss = (loss * (period - 1) + down) / period;
    }
    out[offset + i] = gain + loss === 0 ? 50 : (100 * gain) / (gain + loss);
  }
  return out;
}

/** Moving average convergence/divergence. */
export function macd(series: Series, fast = 12, slow = 26, signalPeriod = 9): MacdResult {
  assertPeriod(fast, "fast");
  assertPeriod(slow, "slow");
  assertPeriod(signalPeriod, "signalPeriod");
  if (fast >= slow) throw new RangeError("fast must be shorter than slow");
  const fastLine = ema(series, fast);
  const slowLine = ema(series, slow);
  const line = slowLine.map((value, i) => (value === null ? null : fastLine[i]! - value));
  const signal = ema(line, signalPeriod);
  const histogram = signal.map((value, i) => (value === null ? null : line[i]! - value));
  return { macd: line, signal, histogram };
}

/** Stochastic oscillator: %K over `kPeriod` candles and %D, its SMA. A flat range reads 50. */
export function stochastic(candles: ReadonlyArray<Candle>, kPeriod = 14, dPeriod = 3): StochasticResult {
  assertPeriod(kPeriod, "kPeriod");
  assertPeriod(dPeriod, "dPeriod");
  for (const { high, low, close } of candles) {
    if (![high, low, close].every(Number.isFinite) || high < low || close > high || close < low) {
      throw new RangeError("each candle needs finite values with low <= close <= high");
    }
  }
  const k = empty(candles.length);
  for (let i = kPeriod - 1; i < candles.length; i += 1) {
    const window = candles.slice(i - kPeriod + 1, i + 1);
    const highest = Math.max(...window.map((c) => c.high));
    const lowest = Math.min(...window.map((c) => c.low));
    k[i] = highest === lowest ? 50 : (100 * (candles[i]!.close - lowest)) / (highest - lowest);
  }
  return { k, d: sma(k, dPeriod) };
}

/**
 * Signals where `first` crosses `second`. Touching without crossing is not a
 * signal. Pass a constant series to detect threshold crossings.
 */
export function crossovers(first: Series, second: Series): CrossoverSignal[] {
  if (first.length !== second.length) throw new RangeError("series must have the same length");
  const signals: CrossoverSignal[] = [];
  let side = 0;
  for (let i = 0; i < first.length; i += 1) {
    const a = first[i];
    const b = second[i];
    if (a === null || a === undefined || b === null || b === undefined) continue;
    const next = Math.sign(a - b);
    if (next === 0) continue;
    if (side !== 0 && next !== side) signals.push({ index: i, type: next > 0 ? "bullish" : "bearish" });
    side = next;
  }
  return signals;
}
