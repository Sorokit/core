import { describe, it, expect } from "vitest";
import { crossovers, ema, macd, rsi, sma, stochastic } from "./technicalAnalysis";

// Closing prices from J. Welles Wilder's RSI worked example.
const WILDER = [
  44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.1, 45.42, 45.84, 46.08, 45.89, 46.03, 45.61, 46.28,
  46.28, 46.0, 46.03, 46.41, 46.22, 45.64,
];

describe("technical analysis", () => {
  it("computes SMA and EMA aligned to the input", () => {
    expect(sma([1, 2, 3, 4, 5], 3)).toEqual([null, null, 2, 3, 4]);
    expect(ema([1, 2, 3, 4, 5], 3)).toEqual([null, null, 2, 3, 4]);
    expect(ema([10, 10, 10, 20], 3)[3]).toBe(15);
    expect(sma([1, 2], 3)).toEqual([null, null]);
    expect(ema([], 3)).toEqual([]);
  });

  it("matches the published RSI example", () => {
    const values = rsi(WILDER, 14);
    expect(values.slice(0, 14).every((v) => v === null)).toBe(true);
    expect(values[14]).toBeCloseTo(70.46, 1);
    expect(values[15]).toBeCloseTo(66.25, 1);
    expect(values[19]).toBeCloseTo(57.92, 1);
  });

  it("handles one-sided and flat RSI input", () => {
    expect(rsi([1, 2, 3, 4], 2).at(-1)).toBe(100);
    expect(rsi([4, 3, 2, 1], 2).at(-1)).toBe(0);
    expect(rsi([5, 5, 5, 5], 2).at(-1)).toBe(50);
  });

  it("computes MACD from the two EMAs, with its signal and histogram", () => {
    const prices = Array.from({ length: 40 }, (_, i) => 100 + i);
    const result = macd(prices, 3, 6, 4);
    expect(result.macd[4]).toBeNull();
    // On a straight line an EMA lags by (period-1)/2, so the difference is 1.5.
    expect(result.macd[5]).toBeCloseTo(1.5, 10);
    expect(result.signal[7]).toBeNull();
    expect(result.signal[8]).toBeCloseTo(1.5, 10);
    expect(result.histogram.at(-1)).toBeCloseTo(0, 10);
    expect(() => macd(prices, 6, 6)).toThrow(RangeError);
  });

  it("computes the stochastic oscillator", () => {
    const candles = [
      { high: 10, low: 8, close: 9 },
      { high: 12, low: 9, close: 11 },
      { high: 13, low: 10, close: 13 },
      { high: 13, low: 9, close: 9 },
    ];
    const { k, d } = stochastic(candles, 3, 2);
    expect(k).toEqual([null, null, 100, 0]);
    expect(d).toEqual([null, null, null, 50]);
    expect(stochastic([{ high: 1, low: 1, close: 1 }], 1, 1).k).toEqual([50]);
  });

  it("chains indicators", () => {
    const chained = ema(rsi(WILDER, 14), 3);
    expect(chained.slice(0, 16).every((v) => v === null)).toBe(true);
    expect(chained[16]).not.toBeNull();
    expect(chained).toHaveLength(WILDER.length);
  });

  it("signals crossings only, not touches, and skips missing values", () => {
    const zero = [0, 0, 0, 0, 0, 0, 0];
    expect(crossovers([null, -1, 0, 1, 2, 0, -1], zero)).toEqual([
      { index: 3, type: "bullish" },
      { index: 6, type: "bearish" },
    ]);
    expect(crossovers([1, 0, 1], [0, 0, 0])).toEqual([]);
    expect(() => crossovers([1], [1, 2])).toThrow(RangeError);
  });

  it("rejects bad periods, values and candles", () => {
    for (const period of [0, -1, 1.5, Number.NaN]) expect(() => sma([1, 2], period)).toThrow(RangeError);
    expect(() => ema([1, Number.NaN], 1)).toThrow(RangeError);
    expect(() => sma([1, null, 2], 1)).toThrow(RangeError);
    expect(() => stochastic([{ high: 1, low: 2, close: 1.5 }], 1)).toThrow(RangeError);
  });
});
