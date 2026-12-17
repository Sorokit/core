import { describe, it, expect } from "vitest";
import {
  crossovers,
  ema,
  maCrossoverSignals,
  macd,
  macdSignals,
  mergeSignals,
  rsi,
  rsiSignals,
  sma,
  stochastic,
  stochasticSignals,
} from "../utilities/technicalAnalysis";
import type { IndicatorSeries, MacdOptions, TradingSignal } from "../utilities/technicalAnalysis";
import type { SorokitResult } from "../shared/response";

function data<T>(result: SorokitResult<T>): T {
  if (result.status !== "ok") throw new Error(result.error.message);
  return result.data;
}

function expectClose(actual: IndicatorSeries, expected: IndicatorSeries): void {
  expect(actual.length).toBe(expected.length);
  actual.forEach((v, i) => {
    if (expected[i] === null) expect(v, `index ${i}`).toBeNull();
    else expect(v, `index ${i}`).toBeCloseTo(expected[i]!, 9);
  });
}

// Deterministic random walk with 2-decimal prices, and bars around it.
function bars(count: number) {
  let seed = 12345;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const close: number[] = [];
  const high: number[] = [];
  const low: number[] = [];
  let price = 100;
  for (let i = 0; i < count; i++) {
    price = Math.max(1, Math.round((price + (next() - 0.5) * 2) * 100) / 100);
    close.push(price);
    high.push(Math.round((price + next()) * 100) / 100);
    low.push(Math.round((price - next()) * 100) / 100);
  }
  return { close, high, low };
}

// The definitions, written out independently of the library under test.
function refSma(x: IndicatorSeries, n: number): IndicatorSeries {
  return x.map((_, i) => {
    const w = x.slice(i - n + 1, i + 1);
    return i < n - 1 || w.some((v) => v === null) ? null : w.reduce((s, v) => s + v!, 0) / n;
  });
}

// EMA seeded at bar `seedAt` with the mean of the `n` values ending there.
function refEma(x: IndicatorSeries, n: number, seedAt = n - 1): IndicatorSeries {
  const out: IndicatorSeries = x.map(() => null);
  let e = x.slice(seedAt - n + 1, seedAt + 1).reduce((s: number, v) => s + v!, 0) / n;
  out[seedAt] = e;
  for (let i = seedAt + 1; i < x.length; i++) out[i] = e = e + (2 / (n + 1)) * (x[i]! - e);
  return out;
}

function refRsi(x: number[], n: number): IndicatorSeries {
  const out: IndicatorSeries = x.map(() => null);
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= n; i++) {
    const c = x[i]! - x[i - 1]!;
    if (c > 0) gain += c;
    else loss -= c;
  }
  gain /= n;
  loss /= n;
  out[n] = (100 * gain) / (gain + loss);
  for (let i = n + 1; i < x.length; i++) {
    const c = x[i]! - x[i - 1]!;
    gain = (gain * (n - 1) + Math.max(c, 0)) / n;
    loss = (loss * (n - 1) + Math.max(-c, 0)) / n;
    out[i] = (100 * gain) / (gain + loss);
  }
  return out;
}

// Bars where `a` goes from strictly one side of `b` to strictly the other,
// written as the plain two-bar rule (no ties occur on this data).
function refCross(a: IndicatorSeries, b: IndicatorSeries | number, keep: (up: boolean, i: number) => boolean) {
  const at = (s: IndicatorSeries | number, i: number) => (typeof s === "number" ? s : s[i]);
  const out: Array<{ index: number; up: boolean }> = [];
  for (let i = 1; i < a.length; i++) {
    const [p, q, x, y] = [a[i - 1], at(b, i - 1), a[i], at(b, i)];
    if (p == null || q == null || x == null || y == null) continue;
    if (p < q && x > y && keep(true, i)) out.push({ index: i, up: true });
    if (p > q && x < y && keep(false, i)) out.push({ index: i, up: false });
  }
  return out;
}

function asSignals(source: TradingSignal["source"], crosses: Array<{ index: number; up: boolean }>): TradingSignal[] {
  return crosses.map(({ index, up }) => ({ index, type: up ? "bullish" : "bearish", source }));
}

const { close, high, low } = bars(300);

describe("Technical Analysis Indicators (#1167)", () => {
  it("sma averages the last `period` prices and leaves warm-up bars null", () => {
    expect(data(sma([1, 2, 3, 4, 5, 6], 3))).toEqual([null, null, 2, 3, 4, 5]);
    expectClose(data(sma(close, 20)), refSma(close, 20));
  });

  it("ema seeds with the SMA of its first `period` prices", () => {
    expectClose(data(ema(close, 10)), refEma(close, 10));
  });

  it("rsi follows Wilder's definition and is 100 on a series that only rises", () => {
    expectClose(data(rsi(close, 14)), refRsi(close, 14));
    expect(data(rsi([1, 2, 3, 4, 5, 6, 7, 8], 5)).slice(5)).toEqual([100, 100, 100]);
  });

  // Both EMAs start where the slow one is first defined (bar 25), and every
  // output starts where the signal is (bar 33).
  it("macd: EMA(12) - EMA(26), its EMA(9) signal, and their difference", () => {
    const m = data(macd(close));
    const fast = refEma(close, 12, 25);
    const slow = refEma(close, 26, 25);
    const line = close.map((_, i) => (i < 25 ? null : fast[i]! - slow[i]!));
    const signal = refEma(line, 9, 33);
    const visible = (s: IndicatorSeries) => s.map((v, i) => (i < 33 ? null : v));
    expectClose(m.macd, visible(line));
    expectClose(m.signal, signal);
    expectClose(m.histogram, visible(line.map((v, i) => (v === null || signal[i] === null ? null : v - signal[i]!))));
  });

  it("stochastic: %K is the 3-bar SMA of the 5-bar raw %K, %D the 3-bar SMA of %K", () => {
    const raw: IndicatorSeries = close.map((c, i) => {
      if (i < 4) return null;
      const hh = Math.max(...high.slice(i - 4, i + 1));
      const ll = Math.min(...low.slice(i - 4, i + 1));
      return (100 * (c - ll)) / (hh - ll);
    });
    const k = refSma(raw, 3);
    const s = data(stochastic({ high, low, close }));
    expectClose(s.k, k.map((v, i) => (i < 8 ? null : v)));
    expectClose(s.d, refSma(k, 3));
  });

  it("chains: an indicator of an indicator stays aligned with the original bars", () => {
    const r = data(rsi(close, 14));
    const smoothed = data(sma(r, 5));
    expect(smoothed.findIndex((v) => v !== null)).toBe(18);
    expectClose(smoothed, refSma(r, 5));
  });

  it("leading nulls shift every output by exactly their count", () => {
    const pad = <T,>(k: number, x: T[]) => [...new Array<null>(k).fill(null), ...x];
    const s = data(stochastic({ high: pad(2, high.slice(2)), low: pad(5, low.slice(5)), close: pad(3, close.slice(3)) }));
    const trimmed = data(stochastic({ high: high.slice(5), low: low.slice(5), close: close.slice(5) }));
    expect(s.k).toEqual([...new Array<null>(5).fill(null), ...trimmed.k]);
    expect(s.d).toEqual([...new Array<null>(5).fill(null), ...trimmed.d]);
    const m = data(macd(pad(7, close)));
    const plain = data(macd(close));
    expect(m.signal).toEqual(pad(7, plain.signal));
    expect(m.histogram).toEqual(pad(7, plain.histogram));
  });

  it("returns all nulls when the series is shorter than the warm-up", () => {
    expect(data(sma([1, 2], 3))).toEqual([null, null]);
    expect(data(rsi([1, 2, 3], 14))).toEqual([null, null, null]);
    expect(data(macd([1, 2, 3])).signal).toEqual([null, null, null]);
  });

  it("crossovers: series against series and against a level", () => {
    const fast = data(sma(close, 5));
    const slow = data(sma(close, 20));
    const cross = data(crossovers(fast, slow));
    expect(cross.length).toBeGreaterThan(0);
    for (const { index, direction } of cross) {
      expect(fast[index]! > slow[index]!).toBe(direction === "above");
    }
    expect(data(crossovers([null, 1, 2, 3, 2, 1], 2.5))).toEqual([
      { index: 3, direction: "above" },
      { index: 4, direction: "below" },
    ]);
  });

  it("crossovers: a touch that turns back is not a crossing", () => {
    expect(data(crossovers([1, 2, 1, 2, 3], 2))).toEqual([{ index: 4, direction: "above" }]);
  });

  it("maCrossoverSignals: fast average crossing the slow one, SMA or EMA", () => {
    const smaSignals = data(maCrossoverSignals(close, { fastPeriod: 5, slowPeriod: 20 }));
    expect(smaSignals.length).toBeGreaterThan(0);
    expect(smaSignals).toEqual(asSignals("ma_crossover", refCross(refSma(close, 5), refSma(close, 20), () => true)));
    const emaSignals = data(maCrossoverSignals(close, { fastPeriod: 5, slowPeriod: 20, average: "ema" }));
    expect(emaSignals).toEqual(asSignals("ma_crossover", refCross(refEma(close, 5), refEma(close, 20), () => true)));
    expect(data(maCrossoverSignals(close)).every((s) => s.index >= 199)).toBe(true);
  });

  it("macdSignals: the MACD line crossing its signal line", () => {
    const m = data(macd(close));
    const signals = data(macdSignals(close));
    expect(signals.length).toBeGreaterThan(0);
    expect(signals).toEqual(asSignals("macd", refCross(m.macd, m.signal, () => true)));
  });

  it("rsiSignals: leaving oversold is bullish, leaving overbought is bearish", () => {
    const r = refRsi(close, 14);
    const expected = [
      ...asSignals("rsi", refCross(r, 30, (up) => up)),
      ...asSignals("rsi", refCross(r, 70, (up) => !up)),
    ].sort((a, b) => a.index - b.index);
    const signals = data(rsiSignals(close));
    expect(signals.some((s) => s.type === "bullish") && signals.some((s) => s.type === "bearish")).toBe(true);
    expect(signals).toEqual(expected);
  });

  it("stochasticSignals: %K crossing %D inside the oversold or overbought zone", () => {
    const s = data(stochastic({ high, low, close }));
    const expected = asSignals(
      "stochastic",
      refCross(s.k, s.d, (up, i) => (up ? s.d[i]! <= 20 : s.d[i]! >= 80)),
    );
    const signals = data(stochasticSignals({ high, low, close }));
    expect(signals.some((x) => x.type === "bullish") && signals.some((x) => x.type === "bearish")).toBe(true);
    expect(signals).toEqual(expected);
  });

  it("mergeSignals: one list ordered by bar, or the first error", () => {
    const merged = data(mergeSignals(macdSignals(close), rsiSignals(close)));
    expect(merged.length).toBe(data(macdSignals(close)).length + data(rsiSignals(close)).length);
    expect(merged.every((s, i) => i === 0 || merged[i - 1]!.index <= s.index)).toBe(true);
    const failed = mergeSignals(macdSignals(close), rsiSignals(close, { oversold: 80 }));
    expect(failed.status).toBe("error");
    expect(failed.error?.code).toBe("VALIDATION");
  });

  it("error messages name what was wrong", () => {
    expect(crossovers([1, "2"] as unknown as number[], 0).error?.message).toBe(
      "crossovers: a must hold only finite numbers or null, not a string at index 1",
    );
    expect(macd(close, { fastPeriod: Number.NaN }).error?.message).toBe("macd: invalid period");
  });

  it("null options are the defaults", () => {
    expect(data(macd(close, null as unknown as MacdOptions))).toEqual(data(macd(close)));
    expect(data(rsiSignals(close, null as unknown as undefined))).toEqual(data(rsiSignals(close)));
  });

  it("returns a validation error instead of throwing on bad input", () => {
    const results = [
      sma([], 3),
      sma([1, Number.NaN, 3], 2),
      sma([1, null, 3], 2),
      sma([1, 2, 3], 0),
      rsi([1, 2, 3], 2.5),
      macd([1, 2, 3], { fastPeriod: 0 }),
      stochastic({ high: [1, 2], low: [1], close: [1, 2] }),
      crossovers([1, 2], [1]),
      maCrossoverSignals(close, { fastPeriod: 20, slowPeriod: 20 }),
      rsiSignals(close, { oversold: 70, overbought: 30 }),
      stochasticSignals({ high, low, close }, { overbought: 101 }),
      macdSignals([1, Number.POSITIVE_INFINITY]),
      crossovers([1, Number.NaN, 1], 0),
      crossovers([1, 3, 1], [2, Number.NaN, 2]),
      crossovers([1, Number.POSITIVE_INFINITY, 2], 0),
      crossovers([1, "3", 1] as unknown as number[], 2),
      sma([null, null], 0),
      macd([null, null], { fastPeriod: 0 }),
      stochastic({ high: [null], low: [null], close: [null] }, { kPeriod: 0 }),
      macd(close, { fastPeriod: 26, slowPeriod: 12 }),
      maCrossoverSignals(close, { average: "wma" as "sma" }),
      mergeSignals(undefined as unknown as ReturnType<typeof rsiSignals>),
      mergeSignals({ status: "ok" } as unknown as ReturnType<typeof rsiSignals>),
      mergeSignals(macd(close) as unknown as ReturnType<typeof rsiSignals>),
    ];
    results.forEach((result, i) => {
      expect(result.status, `case ${i}`).toBe("error");
      expect(result.error?.code, `case ${i}`).toBe("VALIDATION");
    });
  });
});
