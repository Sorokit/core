/**
 * Technical Analysis Indicators (#1167)
 *
 * Indicators over a historical price series, computed by TA-Lib
 * (https://github.com/TA-Lib/ta-lib, npm `ta-lib`), crossovers over their
 * results, and bullish/bearish signals built on those crossovers.
 *
 * Every series is aligned with its input: `values[i]` belongs to bar `i`, and
 * is `null` on the warm-up bars before the indicator is defined. Any result
 * can be the input of another indicator (an SMA of an RSI, for example): its
 * leading `null`s are skipped and the output stays aligned with the original
 * bars. A `null` after the first value is rejected, since no indicator is
 * defined across a gap.
 *
 * Keep this module out of the package root: it is its own entry,
 * `sorokit-core/technical-analysis`, because loading `ta-lib` would otherwise
 * slow down every import of the SDK.
 *
 * Adding an indicator: import it from `ta-lib` (every TA-Lib function is
 * there, e.g. `bbands`, `atr`, `adx`, `cdlengulfing`) and wrap it like `sma`
 * (one input series) or `stochastic` (high/low/close), so its outputs are
 * aligned with `aligned()` and bad input comes back as a VALIDATION result.
 * TA-Lib's warm-up (`begIdx`) is the source of truth for where values start;
 * test against the indicator's formula written out in the test. A new signal
 * rule is a filter over `crossovers()`, like `rsiSignals`.
 */

import { ema as talibEma, macd as talibMacd, rsi as talibRsi, sma as talibSma, stoch as talibStoch } from "ta-lib";
import { err, ok, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";

export type IndicatorSeries = Array<number | null>;
export type SeriesInput = ReadonlyArray<number | null>;

export interface MacdOptions {
  fastPeriod?: number;
  slowPeriod?: number;
  signalPeriod?: number;
}

export interface MacdSeries {
  macd: IndicatorSeries;
  signal: IndicatorSeries;
  histogram: IndicatorSeries;
}

export interface StochasticInput {
  high: SeriesInput;
  low: SeriesInput;
  close: SeriesInput;
}

export interface StochasticOptions {
  /** Bars in the high-low range of the raw %K (default 5). */
  kPeriod?: number;
  /** SMA smoothing of the raw %K into %K (default 3). */
  kSmoothing?: number;
  /** SMA of %K giving %D (default 3). */
  dPeriod?: number;
}

export interface StochasticSeries {
  k: IndicatorSeries;
  d: IndicatorSeries;
}

export interface CrossoverSignal {
  /** The bar at which `a` is first on the other side of `b`. */
  index: number;
  direction: "above" | "below";
}

class InputError extends Error {}

function point(v: unknown, name: string, i: number): number | null {
  if (v === null) return null;
  if (typeof v !== "number" || !Number.isFinite(v)) {
    const got = typeof v === "number" ? String(v) : `a ${typeof v}`;
    throw new InputError(`${name} must hold only finite numbers or null, not ${got} at index ${i}`);
  }
  return v;
}

class Failed extends Error {
  constructor(readonly result: SorokitResult<never>) {
    super(result.error?.message);
  }
}

function value<T>(result: SorokitResult<T>): T {
  if (result.status === "error") throw new Failed(result as SorokitResult<never>);
  return result.data;
}

interface Defined {
  start: number;
  values: number[];
}

function defined(series: SeriesInput, name: string): Defined {
  if (!Array.isArray(series) || series.length === 0) {
    throw new InputError(`${name} must be a non-empty array`);
  }
  let start = 0;
  while (start < series.length && series[start] === null) start++;
  const values: number[] = [];
  for (let i = start; i < series.length; i++) {
    const v = series[i];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new InputError(
        v === null ? `${name} has a null after its first value, at index ${i}` : `${name} must contain only finite numbers`,
      );
    }
    values.push(v);
  }
  return { start, values };
}

function aligned(length: number, offset: number, values: Float64Array): IndicatorSeries {
  const out: IndicatorSeries = new Array<number | null>(length).fill(null);
  for (let i = 0; i < values.length; i++) out[offset + i] = values[i] ?? null;
  return out;
}

/**
 * Runs a computation, turning bad input (ours or TA-Lib's `TA_BAD_PARAM`) into
 * a validation error and passing on the error of a failed inner call.
 */
function run<T>(name: string, compute: () => T): SorokitResult<T> {
  try {
    return ok(compute());
  } catch (e) {
    if (e instanceof Failed) return e.result;
    if (e instanceof InputError) return err(SorokitErrorCode.VALIDATION, `${name}: ${e.message}`);
    const code = (e as { code?: unknown } | null)?.code;
    if (code === "TA_BAD_PARAM") return err(SorokitErrorCode.VALIDATION, `${name}: invalid period`, e);
    return err(SorokitErrorCode.INTERNAL, `${name}: ${e instanceof Error ? e.message : String(e)}`, e);
  }
}

function single(
  name: string,
  series: SeriesInput,
  compute: (values: number[]) => { begIdx: number; values: Float64Array },
): SorokitResult<IndicatorSeries> {
  return run(name, () => {
    const input = defined(series, "prices");
    if (input.values.length === 0) {
      compute([0]);
      return series.map(() => null);
    }
    const { begIdx, values } = compute(input.values);
    return aligned(series.length, input.start + begIdx, values);
  });
}

/** Simple moving average of the last `period` values. */
export function sma(prices: SeriesInput, period: number): SorokitResult<IndicatorSeries> {
  return single("sma", prices, (v) => talibSma(v, { timePeriod: period }));
}

/** Exponential moving average, seeded with the SMA of its first `period` values. */
export function ema(prices: SeriesInput, period: number): SorokitResult<IndicatorSeries> {
  return single("ema", prices, (v) => talibEma(v, { timePeriod: period }));
}

/** Relative Strength Index with Wilder's smoothing, from 0 to 100 (default period 14). */
export function rsi(prices: SeriesInput, period = 14): SorokitResult<IndicatorSeries> {
  return single("rsi", prices, (v) => talibRsi(v, { timePeriod: period }));
}

/**
 * MACD line (fast EMA minus slow EMA), its signal line and their difference
 * (defaults 12, 26, 9; fastPeriod must be less than slowPeriod). As in TA-Lib,
 * both EMAs start at the bar where the slow one is first defined, so the line
 * differs from `ema(fast) - ema(slow)` until the seeds have decayed, and every
 * output starts where the signal line does.
 */
export function macd(prices: SeriesInput, options: MacdOptions = {}): SorokitResult<MacdSeries> {
  return run("macd", () => {
    const o = options ?? {};
    const params = {
      fastPeriod: o.fastPeriod ?? 12,
      slowPeriod: o.slowPeriod ?? 26,
      signalPeriod: o.signalPeriod ?? 9,
    };
    const { fastPeriod, slowPeriod } = params;
    if (Number.isFinite(fastPeriod) && Number.isFinite(slowPeriod) && !(fastPeriod < slowPeriod)) {
      throw new InputError("fastPeriod must be less than slowPeriod");
    }
    const input = defined(prices, "prices");
    const n = prices.length;
    if (input.values.length === 0) {
      talibMacd([0], params);
      const empty = (): IndicatorSeries => prices.map(() => null);
      return { macd: empty(), signal: empty(), histogram: empty() };
    }
    const r = talibMacd(input.values, params);
    const at = input.start + r.begIdx;
    return { macd: aligned(n, at, r.outMacd), signal: aligned(n, at, r.outMacdSignal), histogram: aligned(n, at, r.outMacdHist) };
  });
}

/** Slow stochastic %K and %D, from 0 to 100 (defaults 5, 3, 3). */
export function stochastic(input: StochasticInput, options: StochasticOptions = {}): SorokitResult<StochasticSeries> {
  return run("stochastic", () => {
    const o = options ?? {};
    const params = { fastKPeriod: o.kPeriod ?? 5, slowKPeriod: o.kSmoothing ?? 3, slowDPeriod: o.dPeriod ?? 3 };
    const n = input?.close?.length ?? 0;
    if (input?.high?.length !== n || input?.low?.length !== n) {
      throw new InputError("high, low and close must have the same length");
    }
    const high = defined(input.high, "high");
    const low = defined(input.low, "low");
    const close = defined(input.close, "close");
    const start = Math.max(high.start, low.start, close.start);
    if (start === n) {
      talibStoch({ high: [0], low: [0], close: [0] }, params);
      return { k: input.close.map(() => null), d: input.close.map(() => null) };
    }
    const r = talibStoch(
      {
        high: high.values.slice(start - high.start),
        low: low.values.slice(start - low.start),
        close: close.values.slice(start - close.start),
      },
      params,
    );
    return { k: aligned(n, start + r.begIdx, r.outSlowK), d: aligned(n, start + r.begIdx, r.outSlowD) };
  });
}

/**
 * Bars where series `a` crosses `b`, which is another series of the same
 * length (fast MA vs slow MA, MACD vs its signal, %K vs %D) or a fixed level
 * (RSI vs 70 or 30, the MACD histogram vs 0). A touch that turns back is not
 * a crossing: the side is the last one `a` was strictly on.
 */
export function crossovers(a: SeriesInput, b: SeriesInput | number): SorokitResult<CrossoverSignal[]> {
  return run("crossovers", () => {
    if (!Array.isArray(a)) throw new InputError("a must be an array");
    if (typeof b === "number" ? !Number.isFinite(b) : !Array.isArray(b) || b.length !== a.length) {
      throw new InputError("b must be a finite number or an array as long as a");
    }
    const signals: CrossoverSignal[] = [];
    let side = 0;
    for (let i = 0; i < a.length; i++) {
      const x = point(a[i], "a", i);
      const y = typeof b === "number" ? b : point(b[i], "b", i);
      if (x === null || y === null) continue;
      const now = Math.sign(x - y);
      if (now === 0) continue;
      if (side !== 0 && now !== side) signals.push({ index: i, direction: now > 0 ? "above" : "below" });
      side = now;
    }
    return signals;
  });
}

export type SignalSource = "ma_crossover" | "macd" | "rsi" | "stochastic";

export interface TradingSignal {
  /** The bar the signal fires on: the bar the crossing completes. */
  index: number;
  type: "bullish" | "bearish";
  source: SignalSource;
}

export interface MaCrossoverOptions {
  /** Default 50. */
  fastPeriod?: number;
  /** Default 200. */
  slowPeriod?: number;
  /** Default "sma". */
  average?: "sma" | "ema";
}

export interface LevelOptions {
  oversold?: number;
  overbought?: number;
}

export interface RsiSignalOptions extends LevelOptions {
  /** Default 14. */
  period?: number;
}

export interface StochasticSignalOptions extends StochasticOptions, LevelOptions {}

function levels(options: LevelOptions, oversold: number, overbought: number): { low: number; high: number } {
  const low = options.oversold ?? oversold;
  const high = options.overbought ?? overbought;
  if (!(low >= 0 && low < high && high <= 100)) {
    throw new InputError("oversold and overbought must satisfy 0 <= oversold < overbought <= 100");
  }
  return { low, high };
}

function signal(source: SignalSource, bullish: boolean) {
  return ({ index }: CrossoverSignal): TradingSignal => ({ index, type: bullish ? "bullish" : "bearish", source });
}

/**
 * Moving-average crossover: bullish when the fast average crosses above the
 * slow one (a golden cross with the 50/200 defaults), bearish when it crosses below.
 */
export function maCrossoverSignals(prices: SeriesInput, options: MaCrossoverOptions = {}): SorokitResult<TradingSignal[]> {
  return run("maCrossoverSignals", () => {
    const o = options ?? {};
    const fastPeriod = o.fastPeriod ?? 50;
    const slowPeriod = o.slowPeriod ?? 200;
    if (!(fastPeriod < slowPeriod)) throw new InputError("fastPeriod must be less than slowPeriod");
    if (o.average !== undefined && o.average !== "sma" && o.average !== "ema") {
      throw new InputError('average must be "sma" or "ema"');
    }
    const average = o.average === "ema" ? ema : sma;
    const fast = value(average(prices, fastPeriod));
    const slow = value(average(prices, slowPeriod));
    return value(crossovers(fast, slow)).map((c) => signal("ma_crossover", c.direction === "above")(c));
  });
}

/** MACD: bullish when the MACD line crosses above its signal line, bearish when it crosses below. */
export function macdSignals(prices: SeriesInput, options: MacdOptions = {}): SorokitResult<TradingSignal[]> {
  return run("macdSignals", () => {
    const m = value(macd(prices, options ?? {}));
    return value(crossovers(m.macd, m.signal)).map((c) => signal("macd", c.direction === "above")(c));
  });
}

/**
 * RSI: bullish when it climbs back above `oversold` (default 30), bearish
 * when it falls back below `overbought` (default 70).
 */
export function rsiSignals(prices: SeriesInput, options: RsiSignalOptions = {}): SorokitResult<TradingSignal[]> {
  return run("rsiSignals", () => {
    const o = options ?? {};
    const { low, high } = levels(o, 30, 70);
    const r = value(rsi(prices, o.period ?? 14));
    const bullish = value(crossovers(r, low)).filter((c) => c.direction === "above").map(signal("rsi", true));
    const bearish = value(crossovers(r, high)).filter((c) => c.direction === "below").map(signal("rsi", false));
    return byIndex([...bullish, ...bearish]);
  });
}

/**
 * Stochastic: bullish when %K crosses above %D with %D at or below
 * `oversold` (default 20), bearish when %K crosses below %D with %D at or
 * above `overbought` (default 80).
 */
export function stochasticSignals(
  input: StochasticInput,
  options: StochasticSignalOptions = {},
): SorokitResult<TradingSignal[]> {
  return run("stochasticSignals", () => {
    const o = options ?? {};
    const { low, high } = levels(o, 20, 80);
    const s = value(stochastic(input, o));
    return value(crossovers(s.k, s.d))
      .filter((c) => (c.direction === "above" ? s.d[c.index]! <= low : s.d[c.index]! >= high))
      .map((c) => signal("stochastic", c.direction === "above")(c));
  });
}

/**
 * Combines the signals of several rules into one list ordered by bar, e.g.
 * `mergeSignals(macdSignals(closes), rsiSignals(closes))`. The first error,
 * if any, is returned instead.
 */
export function mergeSignals(...results: Array<SorokitResult<TradingSignal[]>>): SorokitResult<TradingSignal[]> {
  return run("mergeSignals", () => {
    const isSignalResult = (r: unknown): boolean =>
      typeof r === "object" &&
      r !== null &&
      ((r as { status?: unknown }).status === "error" ||
        ((r as { status?: unknown }).status === "ok" && Array.isArray((r as { data?: unknown }).data)));
    if (!results.every(isSignalResult)) {
      throw new InputError("every argument must be a signal result");
    }
    return byIndex(results.flatMap((r) => value(r)));
  });
}

function byIndex(signals: TradingSignal[]): TradingSignal[] {
  return signals.sort((a, b) => a.index - b.index);
}
