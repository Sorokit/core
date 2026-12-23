/**
 * Portfolio Backtesting Engine (#1160)
 *
 * Replays historical multi-asset price data against parameterized trading
 * strategies, executes simulated orders with fees and slippage, tracks P&L
 * and equity curves, computes performance metrics (total return, CAGR,
 * Sharpe/Sortino ratios, max drawdown, win rate, profit factor), and compares
 * multiple strategies side by side.
 */

import { err, ok, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";
import { toMessage } from "../shared";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface MultiAssetPricePoint {
  timestamp: string | number;
  prices: Record<string, number>;
}

export interface BacktestOrder {
  asset: string;
  side: "buy" | "sell";
  /** Explicit unit quantity to trade. */
  quantity?: number | undefined;
  /** Dollar/quote notional amount to trade (converted using current bar price). */
  notional?: number | undefined;
  /** Target portfolio weight in [0, 1] (triggers buy/sell to reach target). */
  targetWeight?: number | undefined;
}

export interface StrategyContext {
  index: number;
  timestamp: string | number;
  prices: Record<string, number>;
  history: ReadonlyArray<MultiAssetPricePoint>;
  cash: number;
  positions: Readonly<Record<string, number>>;
  equity: number;
}

export interface TradingStrategy<TParams = Record<string, unknown>> {
  name: string;
  params: TParams;
  evaluate: (ctx: StrategyContext, params: TParams) => BacktestOrder[];
}

export interface ExecutedTrade {
  barIndex: number;
  timestamp: string | number;
  asset: string;
  side: "buy" | "sell";
  quantity: number;
  marketPrice: number;
  executionPrice: number;
  notional: number;
  fee: number;
  realizedPnl: number;
}

export interface EquityPoint {
  barIndex: number;
  timestamp: string | number;
  cash: number;
  positionsValue: number;
  equity: number;
  drawdown: number;
}

export interface PerformanceMetrics {
  initialCapital: number;
  finalEquity: number;
  netProfit: number;
  totalReturn: number;
  totalReturnPercent: number;
  cagr: number;
  volatility: number;
  sharpeRatio: number;
  sortinoRatio: number;
  maxDrawdown: number;
  maxDrawdownPercent: number;
  winRate: number;
  profitFactor: number;
  totalTrades: number;
  totalFees: number;
}

export interface BacktestConfig<TParams = Record<string, unknown>> {
  strategy: TradingStrategy<TParams>;
  priceData: MultiAssetPricePoint[];
  initialCapital: number;
  /** Trading fee in basis points per trade. Default: 10 (0.10%). */
  feeBps?: number | undefined;
  /** Simulated slippage in basis points per trade. Default: 5 (0.05%). */
  slippageBps?: number | undefined;
  /** Annual risk-free rate as a decimal (e.g. 0.02 = 2%). Default: 0. */
  riskFreeRate?: number | undefined;
  /** Number of bars per year for annualization. Default: 365 (daily crypto). */
  periodsPerYear?: number | undefined;
}

export interface BacktestResult {
  strategyName: string;
  params: unknown;
  metrics: PerformanceMetrics;
  trades: ExecutedTrade[];
  equityCurve: EquityPoint[];
  finalPositions: Record<string, number>;
  finalCash: number;
}

export interface StrategyComparisonEntry {
  rank: number;
  strategyName: string;
  metrics: PerformanceMetrics;
  result: BacktestResult;
}

export interface StrategyComparisonResult {
  ranked: StrategyComparisonEntry[];
  bestByReturn: string;
  bestBySharpe: string;
  lowestDrawdown: string;
}

// ─── Internal Helpers ─────────────────────────────────────────────────────────

function computeEquity(
  cash: number,
  positions: Map<string, number>,
  prices: Record<string, number>,
): { positionsValue: number; equity: number } {
  let positionsValue = 0;
  for (const [asset, qty] of positions.entries()) {
    if (qty === 0) continue;
    const price = prices[asset];
    if (price !== undefined && Number.isFinite(price)) {
      positionsValue += qty * price;
    }
  }
  return { positionsValue, equity: cash + positionsValue };
}

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

function sampleStdDev(values: number[]): number {
  if (values.length <= 1) return 0;
  const avg = mean(values);
  let sumSq = 0;
  for (const v of values) {
    const d = v - avg;
    sumSq += d * d;
  }
  return Math.sqrt(sumSq / (values.length - 1));
}

// ─── Core Engine ──────────────────────────────────────────────────────────────

/**
 * Execute a historical backtest for a parameterized trading strategy.
 */
export function runBacktest<TParams = Record<string, unknown>>(
  config: BacktestConfig<TParams>,
): SorokitResult<BacktestResult> {
  if (!config || !config.strategy || typeof config.strategy.evaluate !== "function") {
    return err(
      SorokitErrorCode.VALIDATION,
      "A valid strategy with an evaluate function is required",
    );
  }
  if (!Array.isArray(config.priceData) || config.priceData.length < 2) {
    return err(
      SorokitErrorCode.VALIDATION,
      "priceData must contain at least 2 historical bars",
    );
  }
  if (!Number.isFinite(config.initialCapital) || config.initialCapital <= 0) {
    return err(
      SorokitErrorCode.VALIDATION,
      "initialCapital must be a positive finite number",
    );
  }

  const feeBps = config.feeBps ?? 10;
  const slippageBps = config.slippageBps ?? 5;
  const riskFreeRate = config.riskFreeRate ?? 0;
  const periodsPerYear = config.periodsPerYear ?? 365;

  if (!Number.isFinite(feeBps) || feeBps < 0) {
    return err(SorokitErrorCode.VALIDATION, "feeBps must be non-negative");
  }
  if (!Number.isFinite(slippageBps) || slippageBps < 0) {
    return err(SorokitErrorCode.VALIDATION, "slippageBps must be non-negative");
  }
  if (!Number.isFinite(periodsPerYear) || periodsPerYear <= 0) {
    return err(
      SorokitErrorCode.VALIDATION,
      "periodsPerYear must be positive",
    );
  }

  let cash = config.initialCapital;
  const positions = new Map<string, number>();
  const avgCost = new Map<string, number>();
  const trades: ExecutedTrade[] = [];
  const equityCurve: EquityPoint[] = [];
  let runningPeak = config.initialCapital;
  let maxDrawdown = 0;
  let totalFees = 0;

  try {
    for (let i = 0; i < config.priceData.length; i++) {
      const bar = config.priceData[i]!;
      const pre = computeEquity(cash, positions, bar.prices);
      const posRecord: Record<string, number> = {};
      for (const [asset, qty] of positions.entries()) {
        if (qty > 0) posRecord[asset] = qty;
      }

      const ctx: StrategyContext = {
        index: i,
        timestamp: bar.timestamp,
        prices: bar.prices,
        history: config.priceData.slice(0, i + 1),
        cash,
        positions: posRecord,
        equity: pre.equity,
      };

      const orders = config.strategy.evaluate(ctx, config.strategy.params) ?? [];

      for (const order of orders) {
        const marketPrice = bar.prices[order.asset];
        if (
          marketPrice === undefined ||
          !Number.isFinite(marketPrice) ||
          marketPrice <= 0
        ) {
          continue;
        }

        const currentQty = positions.get(order.asset) ?? 0;
        let side = order.side;
        let requestedQty = 0;

        if (order.targetWeight !== undefined) {
          const clampedW = Math.max(0, Math.min(1, order.targetWeight));
          const targetNotional = pre.equity * clampedW;
          const currentNotional = currentQty * marketPrice;
          const diffNotional = targetNotional - currentNotional;
          if (Math.abs(diffNotional) <= 1e-8) continue;
          side = diffNotional > 0 ? "buy" : "sell";
          requestedQty = Math.abs(diffNotional) / marketPrice;
        } else if (order.notional !== undefined) {
          if (!Number.isFinite(order.notional) || order.notional <= 0) continue;
          requestedQty = order.notional / marketPrice;
        } else if (order.quantity !== undefined) {
          if (!Number.isFinite(order.quantity) || order.quantity <= 0) continue;
          requestedQty = order.quantity;
        }

        if (requestedQty <= 1e-12) continue;

        const feeRate = feeBps / 10_000;
        const slipRate = slippageBps / 10_000;

        if (side === "buy") {
          const executionPrice = marketPrice * (1 + slipRate);
          const maxAffordableQty = cash / (executionPrice * (1 + feeRate));
          const fillQty = Math.min(requestedQty, Math.max(0, maxAffordableQty));
          if (fillQty <= 1e-12) continue;

          const notional = fillQty * executionPrice;
          const fee = notional * feeRate;
          cash -= notional + fee;
          totalFees += fee;

          const prevQty = positions.get(order.asset) ?? 0;
          const prevCost = avgCost.get(order.asset) ?? 0;
          const newQty = prevQty + fillQty;
          const newAvgCost =
            newQty > 0 ? (prevQty * prevCost + notional + fee) / newQty : 0;
          positions.set(order.asset, newQty);
          avgCost.set(order.asset, newAvgCost);

          trades.push({
            barIndex: i,
            timestamp: bar.timestamp,
            asset: order.asset,
            side: "buy",
            quantity: fillQty,
            marketPrice,
            executionPrice,
            notional,
            fee,
            realizedPnl: 0,
          });
        } else {
          const fillQty = Math.min(requestedQty, Math.max(0, currentQty));
          if (fillQty <= 1e-12) continue;

          const executionPrice = marketPrice * (1 - slipRate);
          const notional = fillQty * executionPrice;
          const fee = notional * feeRate;
          const costBasis = avgCost.get(order.asset) ?? executionPrice;
          const realizedPnl = fillQty * (executionPrice - costBasis) - fee;

          cash += notional - fee;
          totalFees += fee;

          const remainingQty = currentQty - fillQty;
          if (remainingQty <= 1e-12) {
            positions.delete(order.asset);
            avgCost.delete(order.asset);
          } else {
            positions.set(order.asset, remainingQty);
          }

          trades.push({
            barIndex: i,
            timestamp: bar.timestamp,
            asset: order.asset,
            side: "sell",
            quantity: fillQty,
            marketPrice,
            executionPrice,
            notional,
            fee,
            realizedPnl,
          });
        }
      }

      const post = computeEquity(cash, positions, bar.prices);
      if (post.equity > runningPeak) runningPeak = post.equity;
      const drawdown =
        runningPeak > 0 ? (runningPeak - post.equity) / runningPeak : 0;
      if (drawdown > maxDrawdown) maxDrawdown = drawdown;

      equityCurve.push({
        barIndex: i,
        timestamp: bar.timestamp,
        cash,
        positionsValue: post.positionsValue,
        equity: post.equity,
        drawdown,
      });
    }
  } catch (cause) {
    return err(
      SorokitErrorCode.INTERNAL,
      `Backtest execution failed: ${toMessage(cause)}`,
      cause,
    );
  }

  const finalEquity =
    equityCurve[equityCurve.length - 1]?.equity ?? config.initialCapital;
  const netProfit = finalEquity - config.initialCapital;
  const totalReturn = netProfit / config.initialCapital;

  const numReturnPeriods = Math.max(1, equityCurve.length - 1);
  const cagr =
    finalEquity > 0
      ? Math.pow(finalEquity / config.initialCapital, periodsPerYear / numReturnPeriods) - 1
      : -1;

  const barReturns: number[] = [];
  for (let i = 1; i < equityCurve.length; i++) {
    const prevEq = equityCurve[i - 1]!.equity;
    const currEq = equityCurve[i]!.equity;
    barReturns.push(prevEq > 0 ? (currEq - prevEq) / prevEq : 0);
  }

  const rfPerPeriod = riskFreeRate / periodsPerYear;
  const excessReturns = barReturns.map((r) => r - rfPerPeriod);
  const meanExcess = mean(excessReturns);
  const periodVol = sampleStdDev(barReturns);
  const volatility = periodVol * Math.sqrt(periodsPerYear);

  const excessSd = sampleStdDev(excessReturns);
  const sharpeRatio =
    excessSd > 0 ? (meanExcess / excessSd) * Math.sqrt(periodsPerYear) : 0;

  const downsideSq = excessReturns
    .filter((r) => r < 0)
    .map((r) => r * r);
  const downsideDev =
    downsideSq.length > 0
      ? Math.sqrt(
          downsideSq.reduce((acc, v) => acc + v, 0) / excessReturns.length,
        )
      : 0;
  const sortinoRatio =
    downsideDev > 0 ? (meanExcess / downsideDev) * Math.sqrt(periodsPerYear) : 0;

  const closingTrades = trades.filter((t) => t.side === "sell");
  const wins = closingTrades.filter((t) => t.realizedPnl > 0);
  const losses = closingTrades.filter((t) => t.realizedPnl < 0);
  const grossProfit = wins.reduce((acc, t) => acc + t.realizedPnl, 0);
  const grossLoss = Math.abs(
    losses.reduce((acc, t) => acc + t.realizedPnl, 0),
  );

  const winRate =
    closingTrades.length > 0 ? wins.length / closingTrades.length : 0;
  const profitFactor =
    grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? Infinity : 0;

  const finalPositions: Record<string, number> = {};
  for (const [asset, qty] of positions.entries()) {
    if (qty > 0) finalPositions[asset] = qty;
  }

  return ok({
    strategyName: config.strategy.name,
    params: config.strategy.params,
    metrics: {
      initialCapital: config.initialCapital,
      finalEquity,
      netProfit,
      totalReturn,
      totalReturnPercent: totalReturn * 100,
      cagr,
      volatility,
      sharpeRatio,
      sortinoRatio,
      maxDrawdown,
      maxDrawdownPercent: maxDrawdown * 100,
      winRate,
      profitFactor,
      totalTrades: trades.length,
      totalFees,
    },
    trades,
    equityCurve,
    finalPositions,
    finalCash: cash,
  });
}

/**
 * Run multiple strategies against identical historical data and rank them.
 */
export function compareStrategies(
  strategies: Array<TradingStrategy<any>>,
  sharedConfig: Omit<BacktestConfig<any>, "strategy">,
): SorokitResult<StrategyComparisonResult> {
  if (!Array.isArray(strategies) || strategies.length === 0) {
    return err(
      SorokitErrorCode.VALIDATION,
      "At least one strategy is required for comparison",
    );
  }

  const results: BacktestResult[] = [];
  for (const strategy of strategies) {
    const res = runBacktest({ ...sharedConfig, strategy });
    if (res.status === "error") return res;
    results.push(res.data);
  }

  const sortedBySharpe = [...results].sort(
    (a, b) =>
      b.metrics.sharpeRatio - a.metrics.sharpeRatio ||
      b.metrics.totalReturn - a.metrics.totalReturn,
  );

  const ranked: StrategyComparisonEntry[] = sortedBySharpe.map(
    (result, idx) => ({
      rank: idx + 1,
      strategyName: result.strategyName,
      metrics: result.metrics,
      result,
    }),
  );

  const bestByReturn = [...results].sort(
    (a, b) => b.metrics.totalReturn - a.metrics.totalReturn,
  )[0]!.strategyName;
  const bestBySharpe = ranked[0]!.strategyName;
  const lowestDrawdown = [...results].sort(
    (a, b) => a.metrics.maxDrawdown - b.metrics.maxDrawdown,
  )[0]!.strategyName;

  return ok({
    ranked,
    bestByReturn,
    bestBySharpe,
    lowestDrawdown,
  });
}

// ─── Parameterized Built-in Strategy Builders ─────────────────────────────────

export interface MovingAverageCrossoverParams {
  asset: string;
  shortWindow: number;
  longWindow: number;
  allocation?: number | undefined;
}

/**
 * Parameterized dual moving-average crossover strategy.
 */
export function createMovingAverageCrossoverStrategy(
  params: MovingAverageCrossoverParams,
): TradingStrategy<MovingAverageCrossoverParams> {
  const allocation = params.allocation ?? 0.95;
  return {
    name: `MA-Crossover(${params.shortWindow}/${params.longWindow})`,
    params,
    evaluate(ctx, p) {
      if (ctx.history.length < p.longWindow) return [];
      const prices = ctx.history
        .map((h) => h.prices[p.asset])
        .filter((v): v is number => v !== undefined && Number.isFinite(v));
      if (prices.length < p.longWindow) return [];

      const shortSlice = prices.slice(-p.shortWindow);
      const longSlice = prices.slice(-p.longWindow);
      const shortMa = mean(shortSlice);
      const longMa = mean(longSlice);
      const holding = ctx.positions[p.asset] ?? 0;

      if (shortMa > longMa && holding === 0) {
        return [{ asset: p.asset, side: "buy", targetWeight: allocation }];
      }
      if (shortMa < longMa && holding > 0) {
        return [{ asset: p.asset, side: "sell", quantity: holding }];
      }
      return [];
    },
  };
}

export interface MeanReversionParams {
  asset: string;
  window: number;
  zScoreThreshold?: number | undefined;
  allocation?: number | undefined;
}

/**
 * Parameterized z-score mean-reversion strategy.
 */
export function createMeanReversionStrategy(
  params: MeanReversionParams,
): TradingStrategy<MeanReversionParams> {
  const threshold = params.zScoreThreshold ?? 1.5;
  const allocation = params.allocation ?? 0.9;
  return {
    name: `Mean-Reversion(${params.window}, z=${threshold})`,
    params,
    evaluate(ctx, p) {
      if (ctx.history.length < p.window) return [];
      const prices = ctx.history
        .slice(-p.window)
        .map((h) => h.prices[p.asset])
        .filter((v): v is number => v !== undefined && Number.isFinite(v));
      if (prices.length < p.window) return [];

      const currentPrice = ctx.prices[p.asset];
      if (currentPrice === undefined) return [];

      const avg = mean(prices);
      const sd = sampleStdDev(prices);
      if (sd === 0) return [];
      const z = (currentPrice - avg) / sd;
      const holding = ctx.positions[p.asset] ?? 0;

      if (z <= -threshold && holding === 0) {
        return [{ asset: p.asset, side: "buy", targetWeight: allocation }];
      }
      if (z >= threshold && holding > 0) {
        return [{ asset: p.asset, side: "sell", quantity: holding }];
      }
      return [];
    },
  };
}

export interface DollarCostAveragingParams {
  asset: string;
  intervalBars: number;
  amountPerBuy: number;
}

/**
 * Parameterized periodic dollar-cost averaging (DCA) strategy.
 */
export function createDollarCostAveragingStrategy(
  params: DollarCostAveragingParams,
): TradingStrategy<DollarCostAveragingParams> {
  return {
    name: `DCA(every ${params.intervalBars} bars, $${params.amountPerBuy})`,
    params,
    evaluate(ctx, p) {
      if (p.intervalBars <= 0 || p.amountPerBuy <= 0) return [];
      if (ctx.index % p.intervalBars === 0) {
        return [{ asset: p.asset, side: "buy", notional: p.amountPerBuy }];
      }
      return [];
    },
  };
}
