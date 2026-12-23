/**
 * Portfolio Risk Assessment Framework (#1159)
 *
 * Calculates historical returns, rolling volatility (30-day default),
 * pairwise asset correlations, maximum drawdown, Value at Risk (VaR / CVaR),
 * and comprehensive portfolio risk reports.
 */

import { err, ok, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";

// ─── Types ────────────────────────────────────────────────────────────────────

export type PortfolioRiskLevel = "low" | "moderate" | "high" | "critical";

export interface RollingVolatilityResult {
  window: number;
  annualizationFactor: number;
  series: number[];
  latestVolatility: number;
  annualizedVolatility: number;
  meanReturn: number;
}

export interface CorrelationMatrixResult {
  assets: string[];
  matrix: number[][];
  averagePairwiseCorrelation: number;
}

export interface DrawdownResult {
  maxDrawdown: number;
  maxDrawdownPercent: number;
  currentDrawdown: number;
  peakIndex: number;
  troughIndex: number;
  peakValue: number;
  troughValue: number;
  recoveryIndex: number | null;
}

export type VarMethod = "historical" | "parametric";

export interface VarOptions {
  /** Confidence level in (0, 1). Default: 0.95 (95% VaR). */
  confidenceLevel?: number | undefined;
  /** Optional portfolio market value to express VaR in currency units. */
  portfolioValue?: number | undefined;
  /** VaR estimation methodology. Default: "historical". */
  method?: VarMethod | undefined;
}

export interface VarResult {
  confidenceLevel: number;
  method: VarMethod;
  /** Positive loss fraction (e.g. 0.04 = 4% 1-period VaR). */
  varFraction: number;
  varPercent: number;
  varAmount: number | null;
  /** Conditional VaR (Expected Shortfall) as a positive loss fraction. */
  cvarFraction: number;
  cvarPercent: number;
  cvarAmount: number | null;
}

export interface PortfolioRiskAssetInput {
  assetId: string;
  /** Portfolio weight in [0, 1]. If omitted, derived from currentValue. */
  weight?: number | undefined;
  /** Current position value in valuation currency. */
  currentValue?: number | undefined;
  /** Chronological historical price series (oldest -> newest). */
  historicalPrices: number[];
}

export interface PortfolioRiskInput {
  assets: PortfolioRiskAssetInput[];
  /** Rolling volatility window in periods. Default: 30. */
  rollingWindow?: number | undefined;
  /** Annualization factor (e.g. 365 for daily crypto, 252 for equities). Default: 365. */
  annualizationFactor?: number | undefined;
  /** VaR confidence level. Default: 0.95. */
  varConfidenceLevel?: number | undefined;
  /** VaR method. Default: "historical". */
  varMethod?: VarMethod | undefined;
}

export interface PortfolioRiskReport {
  portfolioValue: number | null;
  weights: Record<string, number>;
  periodVolatility: number;
  annualizedVolatility: number;
  rollingVolatility: RollingVolatilityResult | null;
  maxDrawdown: DrawdownResult;
  var95: VarResult;
  correlationMatrix: CorrelationMatrixResult;
  diversificationRatio: number;
  riskLevel: PortfolioRiskLevel;
  warnings: string[];
}

// ─── Internal Math Helpers ────────────────────────────────────────────────────

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  let total = 0;
  for (const v of values) total += v;
  return total / values.length;
}

function sampleStdDev(values: number[]): number {
  if (values.length <= 1) return 0;
  const avg = mean(values);
  let sumSq = 0;
  for (const v of values) {
    const diff = v - avg;
    sumSq += diff * diff;
  }
  return Math.sqrt(sumSq / (values.length - 1));
}

/**
 * Acklam's inverse standard normal CDF approximation for parametric VaR.
 */
function inverseNormalCdf(p: number): number {
  const a = [
    -3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2,
    1.38357751867269e2, -3.066479806614716e1, 2.506628277459239,
  ];
  const b = [
    -5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2,
    6.680131188771972e1, -1.328068155288572e1,
  ];
  const c = [
    -7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838,
    -2.549732539343734, 4.374664141464968, 2.938163982698783,
  ];
  const d = [
    7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996,
    3.754408661907416,
  ];

  const pLow = 0.02425;
  const pHigh = 1 - pLow;

  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q +
        c[5]!) /
      ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1)
    );
  }
  if (p <= pHigh) {
    const q = p - 0.5;
    const r = q * q;
    return (
      ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r +
        a[5]!) *
        q) /
      (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1)
    );
  }
  const q = Math.sqrt(-2 * Math.log(1 - p));
  return -(
    (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q +
      c[5]!) /
    ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1)
  );
}

function pearsonCorrelation(x: number[], y: number[]): number {
  const n = Math.min(x.length, y.length);
  if (n <= 1) return 0;

  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i++) {
    sumX += x[i]!;
    sumY += y[i]!;
  }
  const meanX = sumX / n;
  const meanY = sumY / n;

  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < n; i++) {
    const dx = x[i]! - meanX;
    const dy = y[i]! - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  const denom = Math.sqrt(denX * denY);
  if (denom === 0) return 0;
  return Math.max(-1, Math.min(1, num / denom));
}

function validatePrices(prices: number[], label = "prices"): string | null {
  if (!Array.isArray(prices) || prices.length < 2) {
    return `${label} must contain at least 2 price points`;
  }
  for (let i = 0; i < prices.length; i++) {
    const p = prices[i];
    if (p === undefined || !Number.isFinite(p) || p <= 0) {
      return `${label}[${i}] must be a positive finite number`;
    }
  }
  return null;
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Compute simple period returns `(p[t] - p[t-1]) / p[t-1]` from a price series.
 */
export function calculateReturns(prices: number[]): SorokitResult<number[]> {
  const validationError = validatePrices(prices);
  if (validationError) {
    return err(SorokitErrorCode.VALIDATION, validationError);
  }

  const returns: number[] = [];
  for (let i = 1; i < prices.length; i++) {
    const prev = prices[i - 1]!;
    const curr = prices[i]!;
    returns.push((curr - prev) / prev);
  }
  return ok(returns);
}

/**
 * Calculate rolling volatility over a historical price series (default 30-day window).
 */
export function calculateRollingVolatility(
  prices: number[],
  window = 30,
  annualizationFactor = 365,
): SorokitResult<RollingVolatilityResult> {
  if (!Number.isInteger(window) || window < 2) {
    return err(
      SorokitErrorCode.VALIDATION,
      "window must be an integer >= 2",
    );
  }
  if (!Number.isFinite(annualizationFactor) || annualizationFactor <= 0) {
    return err(
      SorokitErrorCode.VALIDATION,
      "annualizationFactor must be a positive finite number",
    );
  }

  const returnsRes = calculateReturns(prices);
  if (returnsRes.status === "error") return returnsRes;
  const returns = returnsRes.data;

  if (returns.length < window) {
    return err(
      SorokitErrorCode.VALIDATION,
      `Need at least ${window + 1} prices for a ${window}-period rolling volatility window`,
    );
  }

  const series: number[] = [];
  for (let i = window - 1; i < returns.length; i++) {
    const slice = returns.slice(i - window + 1, i + 1);
    series.push(sampleStdDev(slice));
  }

  const latestVolatility = series[series.length - 1] ?? 0;
  const annualizedVolatility =
    latestVolatility * Math.sqrt(annualizationFactor);

  return ok({
    window,
    annualizationFactor,
    series,
    latestVolatility,
    annualizedVolatility,
    meanReturn: mean(returns),
  });
}

/**
 * Measure Pearson correlation between two asset series (using returns by default).
 */
export function calculateAssetCorrelation(
  seriesA: number[],
  seriesB: number[],
  useReturns = true,
): SorokitResult<number> {
  if (seriesA.length !== seriesB.length) {
    return err(
      SorokitErrorCode.VALIDATION,
      "Asset series must have equal length for correlation",
    );
  }

  if (useReturns) {
    const rA = calculateReturns(seriesA);
    if (rA.status === "error") return rA;
    const rB = calculateReturns(seriesB);
    if (rB.status === "error") return rB;
    return ok(pearsonCorrelation(rA.data, rB.data));
  }

  if (seriesA.length < 2) {
    return err(
      SorokitErrorCode.VALIDATION,
      "Series must contain at least 2 points",
    );
  }
  return ok(pearsonCorrelation(seriesA, seriesB));
}

/**
 * Build an NxN correlation matrix across multiple assets.
 */
export function calculateCorrelationMatrix(
  assetPrices: Record<string, number[]>,
  useReturns = true,
): SorokitResult<CorrelationMatrixResult> {
  const assets = Object.keys(assetPrices);
  if (assets.length === 0) {
    return err(
      SorokitErrorCode.VALIDATION,
      "At least one asset price series is required",
    );
  }

  const seriesMap: number[][] = [];
  let expectedLength: number | null = null;

  for (const assetId of assets) {
    const prices = assetPrices[assetId]!;
    if (expectedLength === null) {
      expectedLength = prices.length;
    } else if (prices.length !== expectedLength) {
      return err(
        SorokitErrorCode.VALIDATION,
        "All asset price series must have the same length",
      );
    }

    if (useReturns) {
      const r = calculateReturns(prices);
      if (r.status === "error") return r;
      seriesMap.push(r.data);
    } else {
      const vErr = validatePrices(prices, assetId);
      if (vErr) return err(SorokitErrorCode.VALIDATION, vErr);
      seriesMap.push(prices);
    }
  }

  const n = assets.length;
  const matrix: number[][] = Array.from({ length: n }, () =>
    Array.from({ length: n }, () => 0),
  );

  let pairSum = 0;
  let pairCount = 0;

  for (let i = 0; i < n; i++) {
    matrix[i]![i] = 1;
    for (let j = i + 1; j < n; j++) {
      const corr = pearsonCorrelation(seriesMap[i]!, seriesMap[j]!);
      matrix[i]![j] = corr;
      matrix[j]![i] = corr;
      pairSum += corr;
      pairCount++;
    }
  }

  return ok({
    assets,
    matrix,
    averagePairwiseCorrelation: pairCount > 0 ? pairSum / pairCount : 1,
  });
}

/**
 * Compute maximum drawdown, peak/trough indices, and recovery status.
 */
export function calculateMaxDrawdown(
  values: number[],
): SorokitResult<DrawdownResult> {
  const validationError = validatePrices(values, "values");
  if (validationError) {
    return err(SorokitErrorCode.VALIDATION, validationError);
  }

  let runningPeak = values[0]!;
  let runningPeakIdx = 0;

  let maxDrawdown = 0;
  let peakIndex = 0;
  let troughIndex = 0;
  let peakValue = runningPeak;
  let troughValue = runningPeak;
  let currentDrawdown = 0;

  for (let i = 1; i < values.length; i++) {
    const val = values[i]!;
    if (val >= runningPeak) {
      runningPeak = val;
      runningPeakIdx = i;
      currentDrawdown = 0;
    } else {
      const dd = (runningPeak - val) / runningPeak;
      currentDrawdown = dd;
      if (dd > maxDrawdown) {
        maxDrawdown = dd;
        peakIndex = runningPeakIdx;
        troughIndex = i;
        peakValue = runningPeak;
        troughValue = val;
      }
    }
  }

  let recoveryIndex: number | null = null;
  if (maxDrawdown > 0) {
    for (let j = troughIndex + 1; j < values.length; j++) {
      if (values[j]! >= peakValue) {
        recoveryIndex = j;
        break;
      }
    }
  }

  return ok({
    maxDrawdown,
    maxDrawdownPercent: maxDrawdown * 100,
    currentDrawdown,
    peakIndex,
    troughIndex,
    peakValue,
    troughValue,
    recoveryIndex,
  });
}

/**
 * Assess Value at Risk (VaR) and Conditional VaR (Expected Shortfall) at a given
 * confidence level (default 95%).
 */
export function calculateValueAtRisk(
  returns: number[],
  options: VarOptions = {},
): SorokitResult<VarResult> {
  if (!Array.isArray(returns) || returns.length < 2) {
    return err(
      SorokitErrorCode.VALIDATION,
      "At least 2 return observations are required for VaR",
    );
  }
  for (let i = 0; i < returns.length; i++) {
    if (!Number.isFinite(returns[i])) {
      return err(
        SorokitErrorCode.VALIDATION,
        `returns[${i}] must be a finite number`,
      );
    }
  }

  const confidenceLevel = options.confidenceLevel ?? 0.95;
  if (
    !Number.isFinite(confidenceLevel) ||
    confidenceLevel <= 0 ||
    confidenceLevel >= 1
  ) {
    return err(
      SorokitErrorCode.VALIDATION,
      "confidenceLevel must be strictly between 0 and 1",
    );
  }

  const method: VarMethod = options.method ?? "historical";
  const portfolioValue = options.portfolioValue;
  if (
    portfolioValue !== undefined &&
    (!Number.isFinite(portfolioValue) || portfolioValue <= 0)
  ) {
    return err(
      SorokitErrorCode.VALIDATION,
      "portfolioValue must be a positive finite number when provided",
    );
  }

  let varFraction = 0;
  let cvarFraction = 0;

  if (method === "historical") {
    const sorted = [...returns].sort((a, b) => a - b);
    const alpha = 1 - confidenceLevel;
    const rawIdx = alpha * sorted.length;
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(rawIdx)));
    const cutoffReturn = sorted[idx]!;
    varFraction = Math.max(0, -cutoffReturn);

    const tail = sorted.filter((r) => r <= cutoffReturn);
    const tailMean = tail.length > 0 ? mean(tail) : cutoffReturn;
    cvarFraction = Math.max(varFraction, -tailMean);
  } else {
    const avg = mean(returns);
    const sd = sampleStdDev(returns);
    const z = Math.abs(inverseNormalCdf(1 - confidenceLevel));
    varFraction = Math.max(0, -(avg - z * sd));
    const phi = Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI);
    const esLoss = -(avg - (sd * phi) / (1 - confidenceLevel));
    cvarFraction = Math.max(varFraction, esLoss);
  }

  return ok({
    confidenceLevel,
    method,
    varFraction,
    varPercent: varFraction * 100,
    varAmount: portfolioValue !== undefined ? varFraction * portfolioValue : null,
    cvarFraction,
    cvarPercent: cvarFraction * 100,
    cvarAmount:
      portfolioValue !== undefined ? cvarFraction * portfolioValue : null,
  });
}

/**
 * Run a comprehensive multi-asset portfolio risk assessment.
 */
export function assessPortfolioRisk(
  input: PortfolioRiskInput,
): SorokitResult<PortfolioRiskReport> {
  if (!Array.isArray(input.assets) || input.assets.length === 0) {
    return err(
      SorokitErrorCode.VALIDATION,
      "Portfolio risk assessment requires at least one asset",
    );
  }

  const rollingWindow = input.rollingWindow ?? 30;
  const annualizationFactor = input.annualizationFactor ?? 365;
  const varConfidenceLevel = input.varConfidenceLevel ?? 0.95;
  const varMethod: VarMethod = input.varMethod ?? "historical";

  const priceSeriesRecord: Record<string, number[]> = {};
  const assetReturns: Record<string, number[]> = {};
  const rawWeights: Record<string, number> = {};

  let totalValueFromHoldings = 0;
  let allHaveValues = true;
  let hasExplicitWeights = true;

  for (const asset of input.assets) {
    if (!asset.assetId || !asset.assetId.trim()) {
      return err(SorokitErrorCode.VALIDATION, "Each asset must have an assetId");
    }
    const rRes = calculateReturns(asset.historicalPrices);
    if (rRes.status === "error") return rRes;

    priceSeriesRecord[asset.assetId] = asset.historicalPrices;
    assetReturns[asset.assetId] = rRes.data;

    if (asset.currentValue !== undefined) {
      if (!Number.isFinite(asset.currentValue) || asset.currentValue < 0) {
        return err(
          SorokitErrorCode.VALIDATION,
          `currentValue for ${asset.assetId} must be non-negative`,
        );
      }
      totalValueFromHoldings += asset.currentValue;
    } else {
      allHaveValues = false;
    }

    if (asset.weight !== undefined) {
      if (!Number.isFinite(asset.weight) || asset.weight < 0) {
        return err(
          SorokitErrorCode.VALIDATION,
          `weight for ${asset.assetId} must be non-negative`,
        );
      }
      rawWeights[asset.assetId] = asset.weight;
    } else {
      hasExplicitWeights = false;
    }
  }

  const weights: Record<string, number> = {};
  if (hasExplicitWeights) {
    let sum = 0;
    for (const id of Object.keys(rawWeights)) sum += rawWeights[id]!;
    if (sum <= 0 || Math.abs(sum - 1) > 0.01) {
      return err(
        SorokitErrorCode.VALIDATION,
        "Explicit asset weights must sum to 1.0",
      );
    }
    for (const id of Object.keys(rawWeights)) {
      weights[id] = rawWeights[id]! / sum;
    }
  } else if (allHaveValues && totalValueFromHoldings > 0) {
    for (const asset of input.assets) {
      weights[asset.assetId] = asset.currentValue! / totalValueFromHoldings;
    }
  } else {
    const equalW = 1 / input.assets.length;
    for (const asset of input.assets) {
      weights[asset.assetId] = equalW;
    }
  }

  const corrRes = calculateCorrelationMatrix(priceSeriesRecord, true);
  if (corrRes.status === "error") return corrRes;

  const firstAssetId = input.assets[0]!.assetId;
  const numReturns = assetReturns[firstAssetId]!.length;

  const portfolioReturns: number[] = [];
  const portfolioIndexSeries: number[] = [
    allHaveValues && totalValueFromHoldings > 0 ? totalValueFromHoldings : 100,
  ];

  for (let t = 0; t < numReturns; t++) {
    let rp = 0;
    for (const asset of input.assets) {
      const w = weights[asset.assetId] ?? 0;
      rp += w * assetReturns[asset.assetId]![t]!;
    }
    portfolioReturns.push(rp);
    const prevEquity = portfolioIndexSeries[portfolioIndexSeries.length - 1]!;
    portfolioIndexSeries.push(Math.max(1e-9, prevEquity * (1 + rp)));
  }

  const periodVolatility = sampleStdDev(portfolioReturns);
  const annualizedVolatility =
    periodVolatility * Math.sqrt(annualizationFactor);

  let rollingVolatility: RollingVolatilityResult | null = null;
  if (numReturns >= rollingWindow && rollingWindow >= 2) {
    const rvRes = calculateRollingVolatility(
      portfolioIndexSeries,
      rollingWindow,
      annualizationFactor,
    );
    if (rvRes.status === "ok") {
      rollingVolatility = rvRes.data;
    }
  }

  const drawdownRes = calculateMaxDrawdown(portfolioIndexSeries);
  if (drawdownRes.status === "error") return drawdownRes;

  const portfolioValue =
    allHaveValues && totalValueFromHoldings > 0 ? totalValueFromHoldings : null;

  const varRes = calculateValueAtRisk(portfolioReturns, {
    confidenceLevel: varConfidenceLevel,
    method: varMethod,
    ...(portfolioValue !== null ? { portfolioValue } : {}),
  });
  if (varRes.status === "error") return varRes;

  let weightedIndividualVol = 0;
  for (const asset of input.assets) {
    const w = weights[asset.assetId] ?? 0;
    weightedIndividualVol += w * sampleStdDev(assetReturns[asset.assetId]!);
  }
  const diversificationRatio =
    periodVolatility > 0 ? weightedIndividualVol / periodVolatility : 1;

  const warnings: string[] = [];
  if (annualizedVolatility > 0.6) {
    warnings.push(
      `High annualized volatility (${(annualizedVolatility * 100).toFixed(1)}%)`,
    );
  }
  if (drawdownRes.data.maxDrawdown > 0.25) {
    warnings.push(
      `Severe historical maximum drawdown (${drawdownRes.data.maxDrawdownPercent.toFixed(1)}%)`,
    );
  }
  if (
    input.assets.length > 1 &&
    corrRes.data.averagePairwiseCorrelation > 0.8
  ) {
    warnings.push(
      `High average asset correlation (${corrRes.data.averagePairwiseCorrelation.toFixed(2)}) limits diversification`,
    );
  }

  let riskLevel: PortfolioRiskLevel = "low";
  if (
    annualizedVolatility >= 0.8 ||
    drawdownRes.data.maxDrawdown >= 0.4 ||
    varRes.data.varFraction >= 0.08
  ) {
    riskLevel = "critical";
  } else if (
    annualizedVolatility >= 0.45 ||
    drawdownRes.data.maxDrawdown >= 0.25 ||
    varRes.data.varFraction >= 0.05
  ) {
    riskLevel = "high";
  } else if (
    annualizedVolatility >= 0.2 ||
    drawdownRes.data.maxDrawdown >= 0.1 ||
    varRes.data.varFraction >= 0.025
  ) {
    riskLevel = "moderate";
  }

  return ok({
    portfolioValue,
    weights,
    periodVolatility,
    annualizedVolatility,
    rollingVolatility,
    maxDrawdown: drawdownRes.data,
    var95: varRes.data,
    correlationMatrix: corrRes.data,
    diversificationRatio,
    riskLevel,
    warnings,
  });
}
