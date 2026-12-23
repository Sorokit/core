/**
 * Order Book Analysis Tools (#1157)
 *
 * Fetches and parses Stellar DEX order book data from Horizon (or pre-fetched
 * snapshots), computes spread, depth, and liquidity metrics, detects support
 * and resistance levels, estimates order slippage, and generates trading signals.
 */

import { Asset } from "@stellar/stellar-sdk";
import { createHorizonServer } from "../shared/serverFactory";
import { err, ok, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";
import { toMessage } from "../shared";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface OrderBookAsset {
  /** Asset code (e.g. "XLM", "USDC"). */
  code: string;
  /** Issuer G-address; omit or pass null for native XLM. */
  issuer?: string | null | undefined;
}

export interface RawOrderBookLevel {
  price: string | number;
  amount: string | number;
  price_r?: { n: number; d: number } | undefined;
}

export interface RawOrderBook {
  bids: RawOrderBookLevel[];
  asks: RawOrderBookLevel[];
  base?: unknown;
  counter?: unknown;
}

export interface ParsedOrderBookLevel {
  price: number;
  amount: number;
  notional: number;
  cumulativeAmount: number;
  cumulativeNotional: number;
}

export interface ParsedOrderBook {
  bids: ParsedOrderBookLevel[];
  asks: ParsedOrderBookLevel[];
  bestBid: number | null;
  bestAsk: number | null;
  midPrice: number | null;
  spread: number | null;
  spreadPercent: number | null;
  spreadBps: number | null;
}

export interface DepthBand {
  /** Distance from mid-price as a percentage (e.g. 1 = within 1%). */
  percent: number;
  bidVolume: number;
  askVolume: number;
  bidNotional: number;
  askNotional: number;
}

export interface LiquidityMetrics {
  totalBidVolume: number;
  totalAskVolume: number;
  totalBidNotional: number;
  totalAskNotional: number;
  /** Normalized order imbalance in [-1, 1]: +1 = all bids, -1 = all asks. */
  imbalanceRatio: number;
  weightedAvgBidPrice: number | null;
  weightedAvgAskPrice: number | null;
  depthBands: DepthBand[];
}

export interface SupportResistanceLevel {
  side: "support" | "resistance";
  price: number;
  volume: number;
  notional: number;
  /** Relative wall strength normalized to [0, 1] against max level on same side. */
  strength: number;
}

export type OrderBookPattern =
  | "bid_wall"
  | "ask_wall"
  | "tight_spread"
  | "wide_spread"
  | "bullish_imbalance"
  | "bearish_imbalance";

export type TradingSignalDirection =
  | "strong_buy"
  | "buy"
  | "neutral"
  | "sell"
  | "strong_sell";

export interface OrderBookSignal {
  direction: TradingSignalDirection;
  /** Composite score in [-1, 1]. */
  score: number;
  /** Signal confidence in [0, 1]. */
  confidence: number;
  patterns: OrderBookPattern[];
  reasons: string[];
}

export interface OrderBookAnalysis {
  book: ParsedOrderBook;
  liquidity: LiquidityMetrics;
  supportLevels: SupportResistanceLevel[];
  resistanceLevels: SupportResistanceLevel[];
  signal: OrderBookSignal;
}

export interface FetchOrderBookOptions {
  horizonUrl: string;
  selling: OrderBookAsset;
  buying: OrderBookAsset;
  limit?: number | undefined;
}

export interface AnalyzeOrderBookOptions {
  /** Percentage bands from mid-price for depth calculation. Default: [1, 2, 5]. */
  depthBands?: number[] | undefined;
  /** Maximum support/resistance levels per side. Default: 3. */
  maxLevels?: number | undefined;
  /** Multiplier over average level size to flag a liquidity wall. Default: 2.0. */
  wallMultiplier?: number | undefined;
  /** Spread in bps below which spread is considered tight. Default: 30. */
  tightSpreadBps?: number | undefined;
  /** Spread in bps above which spread is considered wide. Default: 200. */
  wideSpreadBps?: number | undefined;
}

export interface OrderSlippageEstimate {
  side: "buy" | "sell";
  requestedAmount: number;
  filledAmount: number;
  unfilledAmount: number;
  fullyFilled: boolean;
  referencePrice: number;
  executionVwap: number;
  slippagePercent: number;
  slippageBps: number;
  totalNotional: number;
}

// ─── Internal Helpers ─────────────────────────────────────────────────────────

function toStellarAsset(asset: OrderBookAsset): SorokitResult<Asset> {
  const code = asset.code.trim();
  if (!code) {
    return err(SorokitErrorCode.VALIDATION, "Asset code is required");
  }
  if (code.toUpperCase() === "XLM" && !asset.issuer) {
    return ok(Asset.native());
  }
  if (!asset.issuer || !asset.issuer.trim()) {
    return err(
      SorokitErrorCode.VALIDATION,
      `Issuer is required for non-native asset ${code}`,
    );
  }
  try {
    return ok(new Asset(code, asset.issuer.trim()));
  } catch (cause) {
    return err(
      SorokitErrorCode.VALIDATION,
      `Invalid asset ${code}: ${toMessage(cause)}`,
      cause,
    );
  }
}

function parseLevels(
  rawLevels: RawOrderBookLevel[],
  descending: boolean,
): ParsedOrderBookLevel[] {
  const valid: Array<{ price: number; amount: number }> = [];
  for (const lvl of rawLevels) {
    const price = Number(lvl.price);
    const amount = Number(lvl.amount);
    if (
      Number.isFinite(price) &&
      price > 0 &&
      Number.isFinite(amount) &&
      amount > 0
    ) {
      valid.push({ price, amount });
    }
  }

  valid.sort((a, b) => (descending ? b.price - a.price : a.price - b.price));

  let cumAmount = 0;
  let cumNotional = 0;
  return valid.map((lvl) => {
    const notional = lvl.price * lvl.amount;
    cumAmount += lvl.amount;
    cumNotional += notional;
    return {
      price: lvl.price,
      amount: lvl.amount,
      notional,
      cumulativeAmount: cumAmount,
      cumulativeNotional: cumNotional,
    };
  });
}

function detectSideLevels(
  levels: ParsedOrderBookLevel[],
  side: "support" | "resistance",
  maxLevels: number,
): SupportResistanceLevel[] {
  if (levels.length === 0 || maxLevels <= 0) return [];
  let maxVol = 0;
  for (const lvl of levels) {
    if (lvl.amount > maxVol) maxVol = lvl.amount;
  }
  if (maxVol <= 0) return [];

  return [...levels]
    .sort((a, b) => b.amount - a.amount)
    .slice(0, maxLevels)
    .map((lvl) => ({
      side,
      price: lvl.price,
      volume: lvl.amount,
      notional: lvl.notional,
      strength: lvl.amount / maxVol,
    }));
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Parse and normalize a raw Horizon order book response.
 */
export function parseOrderBook(
  raw: RawOrderBook,
): SorokitResult<ParsedOrderBook> {
  if (!raw || !Array.isArray(raw.bids) || !Array.isArray(raw.asks)) {
    return err(
      SorokitErrorCode.VALIDATION,
      "Order book must contain bids and asks arrays",
    );
  }

  const bids = parseLevels(raw.bids, true);
  const asks = parseLevels(raw.asks, false);

  const bestBid = bids[0]?.price ?? null;
  const bestAsk = asks[0]?.price ?? null;

  let midPrice: number | null = null;
  let spread: number | null = null;
  let spreadPercent: number | null = null;
  let spreadBps: number | null = null;

  if (bestBid !== null && bestAsk !== null) {
    midPrice = (bestBid + bestAsk) / 2;
    spread = bestAsk - bestBid;
    if (midPrice > 0) {
      spreadPercent = (spread / midPrice) * 100;
      spreadBps = (spread / midPrice) * 10_000;
    }
  }

  return ok({
    bids,
    asks,
    bestBid,
    bestAsk,
    midPrice,
    spread,
    spreadPercent,
    spreadBps,
  });
}

/**
 * Fetch and parse an order book from a Horizon server.
 */
export async function fetchOrderBook(
  options: FetchOrderBookOptions,
): Promise<SorokitResult<ParsedOrderBook>> {
  if (!options.horizonUrl || !options.horizonUrl.trim()) {
    return err(SorokitErrorCode.INVALID_CONFIG, "horizonUrl is required");
  }

  const sellingRes = toStellarAsset(options.selling);
  if (sellingRes.status === "error") return sellingRes;

  const buyingRes = toStellarAsset(options.buying);
  if (buyingRes.status === "error") return buyingRes;

  const limit = options.limit ?? 50;
  if (!Number.isInteger(limit) || limit <= 0) {
    return err(
      SorokitErrorCode.VALIDATION,
      "limit must be a positive integer",
    );
  }

  try {
    const horizon = createHorizonServer(options.horizonUrl.trim());
    const builder = horizon.orderbook(
      sellingRes.data,
      buyingRes.data,
    ) as unknown as {
      limit?: (n: number) => { call: () => Promise<RawOrderBook> };
      call: () => Promise<RawOrderBook>;
    };

    const raw =
      typeof builder.limit === "function"
        ? await builder.limit(limit).call()
        : await builder.call();

    return parseOrderBook(raw);
  } catch (cause) {
    return err(
      SorokitErrorCode.NETWORK_ERROR,
      `Failed to fetch order book: ${toMessage(cause)}`,
      cause,
    );
  }
}

/**
 * Compute liquidity, volume, imbalance, and depth bands for a parsed book.
 */
export function calculateLiquidityMetrics(
  book: ParsedOrderBook,
  depthBandPercents: number[] = [1, 2, 5],
): LiquidityMetrics {
  let totalBidVolume = 0;
  let totalBidNotional = 0;
  for (const lvl of book.bids) {
    totalBidVolume += lvl.amount;
    totalBidNotional += lvl.notional;
  }

  let totalAskVolume = 0;
  let totalAskNotional = 0;
  for (const lvl of book.asks) {
    totalAskVolume += lvl.amount;
    totalAskNotional += lvl.notional;
  }

  const denom = totalBidVolume + totalAskVolume;
  const imbalanceRatio =
    denom > 0 ? (totalBidVolume - totalAskVolume) / denom : 0;

  const weightedAvgBidPrice =
    totalBidVolume > 0 ? totalBidNotional / totalBidVolume : null;
  const weightedAvgAskPrice =
    totalAskVolume > 0 ? totalAskNotional / totalAskVolume : null;

  const refPrice = book.midPrice ?? book.bestBid ?? book.bestAsk;
  const depthBands: DepthBand[] = depthBandPercents
    .filter((pct) => Number.isFinite(pct) && pct > 0)
    .map((percent) => {
      if (refPrice === null || refPrice <= 0) {
        return {
          percent,
          bidVolume: 0,
          askVolume: 0,
          bidNotional: 0,
          askNotional: 0,
        };
      }
      const bidFloor = refPrice * (1 - percent / 100);
      const askCeiling = refPrice * (1 + percent / 100);

      let bidVolume = 0;
      let bidNotional = 0;
      for (const lvl of book.bids) {
        if (lvl.price >= bidFloor) {
          bidVolume += lvl.amount;
          bidNotional += lvl.notional;
        }
      }

      let askVolume = 0;
      let askNotional = 0;
      for (const lvl of book.asks) {
        if (lvl.price <= askCeiling) {
          askVolume += lvl.amount;
          askNotional += lvl.notional;
        }
      }

      return { percent, bidVolume, askVolume, bidNotional, askNotional };
    });

  return {
    totalBidVolume,
    totalAskVolume,
    totalBidNotional,
    totalAskNotional,
    imbalanceRatio,
    weightedAvgBidPrice,
    weightedAvgAskPrice,
    depthBands,
  };
}

/**
 * Identify key support (bid) and resistance (ask) liquidity walls.
 */
export function detectSupportResistanceLevels(
  book: ParsedOrderBook,
  maxLevels = 3,
): {
  supportLevels: SupportResistanceLevel[];
  resistanceLevels: SupportResistanceLevel[];
} {
  return {
    supportLevels: detectSideLevels(book.bids, "support", maxLevels),
    resistanceLevels: detectSideLevels(book.asks, "resistance", maxLevels),
  };
}

/**
 * Generate trading signals from order book imbalance, spread, and liquidity walls.
 */
export function generateOrderBookSignals(
  book: ParsedOrderBook,
  liquidity: LiquidityMetrics,
  options: AnalyzeOrderBookOptions = {},
): OrderBookSignal {
  const wallMultiplier = options.wallMultiplier ?? 2.0;
  const tightSpreadBps = options.tightSpreadBps ?? 30;
  const wideSpreadBps = options.wideSpreadBps ?? 200;

  const patterns: OrderBookPattern[] = [];
  const reasons: string[] = [];
  let score = 0;

  if (liquidity.imbalanceRatio >= 0.2) {
    patterns.push("bullish_imbalance");
    score += Math.min(0.6, liquidity.imbalanceRatio * 0.75);
    reasons.push(
      `Buy-side volume imbalance (${(liquidity.imbalanceRatio * 100).toFixed(1)}%)`,
    );
  } else if (liquidity.imbalanceRatio <= -0.2) {
    patterns.push("bearish_imbalance");
    score += Math.max(-0.6, liquidity.imbalanceRatio * 0.75);
    reasons.push(
      `Sell-side volume imbalance (${(liquidity.imbalanceRatio * 100).toFixed(1)}%)`,
    );
  }

  if (book.bids.length >= 2) {
    const avgBid = liquidity.totalBidVolume / book.bids.length;
    const maxBid = Math.max(...book.bids.map((b) => b.amount));
    if (avgBid > 0 && maxBid >= avgBid * wallMultiplier) {
      patterns.push("bid_wall");
      score += 0.2;
      reasons.push("Significant bid support wall detected");
    }
  }

  if (book.asks.length >= 2) {
    const avgAsk = liquidity.totalAskVolume / book.asks.length;
    const maxAsk = Math.max(...book.asks.map((a) => a.amount));
    if (avgAsk > 0 && maxAsk >= avgAsk * wallMultiplier) {
      patterns.push("ask_wall");
      score -= 0.2;
      reasons.push("Significant ask resistance wall detected");
    }
  }

  if (book.spreadBps !== null) {
    if (book.spreadBps <= tightSpreadBps) {
      patterns.push("tight_spread");
      reasons.push(`Tight spread (${book.spreadBps.toFixed(1)} bps)`);
    } else if (book.spreadBps >= wideSpreadBps) {
      patterns.push("wide_spread");
      score *= 0.6;
      reasons.push(`Wide spread (${book.spreadBps.toFixed(1)} bps) dampens conviction`);
    }
  }

  const clampedScore = Math.max(-1, Math.min(1, score));
  const absScore = Math.abs(clampedScore);

  let direction: TradingSignalDirection = "neutral";
  if (clampedScore >= 0.55) direction = "strong_buy";
  else if (clampedScore >= 0.18) direction = "buy";
  else if (clampedScore <= -0.55) direction = "strong_sell";
  else if (clampedScore <= -0.18) direction = "sell";

  const depthConfidenceFactor =
    book.bids.length > 0 && book.asks.length > 0 ? 1 : 0.4;
  const confidence = Math.min(1, absScore * depthConfidenceFactor);

  if (reasons.length === 0) {
    reasons.push("Balanced order book with no dominant directional bias");
  }

  return {
    direction,
    score: clampedScore,
    confidence,
    patterns,
    reasons,
  };
}

/**
 * Perform full order book analysis from either a raw or already-parsed book.
 */
export function analyzeOrderBook(
  rawOrParsed: RawOrderBook | ParsedOrderBook,
  options: AnalyzeOrderBookOptions = {},
): SorokitResult<OrderBookAnalysis> {
  const parsedRes =
    "bestBid" in rawOrParsed
      ? ok(rawOrParsed)
      : parseOrderBook(rawOrParsed);

  if (parsedRes.status === "error") return parsedRes;

  const book = parsedRes.data;
  const liquidity = calculateLiquidityMetrics(
    book,
    options.depthBands ?? [1, 2, 5],
  );
  const { supportLevels, resistanceLevels } = detectSupportResistanceLevels(
    book,
    options.maxLevels ?? 3,
  );
  const signal = generateOrderBookSignals(book, liquidity, options);

  return ok({
    book,
    liquidity,
    supportLevels,
    resistanceLevels,
    signal,
  });
}

/**
 * Estimate execution VWAP and price slippage for a market order of a given size.
 */
export function estimateOrderSlippage(
  book: ParsedOrderBook,
  side: "buy" | "sell",
  orderAmount: number,
): SorokitResult<OrderSlippageEstimate> {
  if (!Number.isFinite(orderAmount) || orderAmount <= 0) {
    return err(
      SorokitErrorCode.VALIDATION,
      "orderAmount must be a positive finite number",
    );
  }

  const levels = side === "buy" ? book.asks : book.bids;
  const firstLevel = levels[0];
  if (!firstLevel) {
    return err(
      SorokitErrorCode.ROUTER_INSUFFICIENT_LIQUIDITY,
      `No ${side === "buy" ? "ask" : "bid"} liquidity available`,
    );
  }

  let remaining = orderAmount;
  let filledAmount = 0;
  let totalNotional = 0;

  for (const lvl of levels) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, lvl.amount);
    filledAmount += take;
    totalNotional += take * lvl.price;
    remaining -= take;
  }

  const executionVwap = filledAmount > 0 ? totalNotional / filledAmount : 0;
  const referencePrice = firstLevel.price;
  const slippageFraction =
    referencePrice > 0
      ? Math.abs(executionVwap - referencePrice) / referencePrice
      : 0;

  return ok({
    side,
    requestedAmount: orderAmount,
    filledAmount,
    unfilledAmount: Math.max(0, orderAmount - filledAmount),
    fullyFilled: remaining <= 1e-12,
    referencePrice,
    executionVwap,
    slippagePercent: slippageFraction * 100,
    slippageBps: slippageFraction * 10_000,
    totalNotional,
  });
}
