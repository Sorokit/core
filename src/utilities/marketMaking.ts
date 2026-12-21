/**
 * Market Making Helpers (#1156)
 *
 * Automates bid/ask quote generation, spread tolerance checks,
 * transaction sequence construction, fill tracking, and inventory
 * skew rebalancing for Stellar DEX market makers.
 */

import { ok, err, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";

export interface MakerAsset {
  code: string;
  issuer?: string | undefined;
}

export type MakerOrderSide = "bid" | "ask";

export interface MarketMakingConfig {
  account: string;
  baseAsset: MakerAsset;
  quoteAsset: MakerAsset;
  /** Target total spread in basis points (e.g. 50 = 0.50%). */
  targetSpreadBps: number;
  /** Minimum acceptable spread in basis points. */
  minSpreadBps?: number | undefined;
  /** Maximum acceptable spread in basis points. */
  maxSpreadBps?: number | undefined;
  /** Order size in base asset units. */
  orderSizeBase: number;
  /** Target base inventory ratio (0..1, defaults to 0.5). */
  targetBaseRatio?: number | undefined;
  /** Allowed inventory drift before triggering rebalance (e.g. 0.1 = 10%). */
  rebalanceThreshold?: number | undefined;
  /** Skew sensitivity factor in basis points per unit skew. */
  inventorySkewFactorBps?: number | undefined;
}

export interface MakerQuote {
  midPrice: number;
  bidPrice: number;
  askPrice: number;
  spreadBps: number;
  skewRatio: number;
  withinTolerance: boolean;
}

export interface MakerOrder {
  id: string;
  side: MakerOrderSide;
  selling: MakerAsset;
  buying: MakerAsset;
  amount: string;
  price: string;
  numericPrice: number;
  numericAmount: number;
  filledAmount: number;
  status: "open" | "partial" | "filled" | "cancelled";
}

export interface MarketMakingSequenceStep {
  operation: "cancel_offer" | "create_offer" | "update_offer";
  offerId?: string | undefined;
  side: MakerOrderSide;
  selling: MakerAsset;
  buying: MakerAsset;
  amount: string;
  price: string;
}

export interface MarketMakingSequence {
  account: string;
  midPrice: number;
  quote: MakerQuote;
  steps: MarketMakingSequenceStep[];
}

export interface OrderFillInput {
  orderId: string;
  filledBaseAmount: number;
  executionPrice?: number | undefined;
}

export interface MakerInventory {
  baseBalance: number;
  quoteBalance: number;
  midPrice: number;
  baseValueQuote: number;
  totalValueQuote: number;
  baseRatio: number;
  targetBaseRatio: number;
  skew: number;
  needsRebalance: boolean;
}

export interface InventoryRebalanceAction {
  needsRebalance: boolean;
  side?: "buy_base" | "sell_base" | undefined;
  baseAmount: number;
  quoteAmount: number;
  estimatedPrice: number;
}

export interface SpreadMetrics {
  currentSpreadBps: number;
  targetSpreadBps: number;
  minSpreadBps: number;
  maxSpreadBps: number;
  withinTolerance: boolean;
  averageFillSpreadBps: number;
  totalFilledBase: number;
  fillCount: number;
}

export interface MarketAdjustmentResult {
  previousMidPrice: number | null;
  newMidPrice: number;
  adjusted: boolean;
  quote: MakerQuote;
  sequence: MarketMakingSequence;
}

function isPositiveFinite(n: number): boolean {
  return typeof n === "number" && Number.isFinite(n) && n > 0;
}

function validateConfig(config: MarketMakingConfig): void {
  if (!config.account.trim()) throw new Error("MarketMaker: account is required");
  if (!config.baseAsset.code.trim()) throw new Error("MarketMaker: baseAsset.code is required");
  if (!config.quoteAsset.code.trim()) throw new Error("MarketMaker: quoteAsset.code is required");
  if (!isPositiveFinite(config.targetSpreadBps)) {
    throw new Error("MarketMaker: targetSpreadBps must be a positive finite number");
  }
  if (!isPositiveFinite(config.orderSizeBase)) {
    throw new Error("MarketMaker: orderSizeBase must be a positive finite number");
  }
  const minSpread = config.minSpreadBps ?? config.targetSpreadBps * 0.5;
  const maxSpread = config.maxSpreadBps ?? config.targetSpreadBps * 2;
  if (minSpread < 0 || maxSpread < minSpread) {
    throw new Error("MarketMaker: invalid minSpreadBps / maxSpreadBps bounds");
  }
  const targetRatio = config.targetBaseRatio ?? 0.5;
  if (!Number.isFinite(targetRatio) || targetRatio <= 0 || targetRatio >= 1) {
    throw new Error("MarketMaker: targetBaseRatio must be between 0 and 1 (exclusive)");
  }
}

/**
 * Compute inventory skew in [-1, 1], where positive means overweight base asset.
 */
export function computeInventorySkew(
  baseBalance: number,
  quoteBalance: number,
  midPrice: number,
  targetBaseRatio = 0.5,
): number {
  if (baseBalance < 0 || quoteBalance < 0 || !isPositiveFinite(midPrice)) return 0;
  const baseValue = baseBalance * midPrice;
  const totalValue = baseValue + quoteBalance;
  if (totalValue <= 0) return 0;
  const actualRatio = baseValue / totalValue;
  return (actualRatio - targetBaseRatio) / Math.max(targetBaseRatio, 1 - targetBaseRatio);
}

/**
 * Check whether an observed spread in basis points is within tolerance.
 */
export function isSpreadWithinTolerance(
  spreadBps: number,
  minSpreadBps: number,
  maxSpreadBps: number,
): boolean {
  return Number.isFinite(spreadBps) && spreadBps >= minSpreadBps && spreadBps <= maxSpreadBps;
}

/**
 * Calculate skewed bid/ask quotes around a mid price.
 */
export function calculateMakerQuotes(
  midPrice: number,
  targetSpreadBps: number,
  options: {
    minSpreadBps?: number | undefined;
    maxSpreadBps?: number | undefined;
    skewRatio?: number | undefined;
    inventorySkewFactorBps?: number | undefined;
  } = {},
): SorokitResult<MakerQuote> {
  if (!isPositiveFinite(midPrice)) {
    return err(SorokitErrorCode.VALIDATION, "midPrice must be a positive finite number");
  }
  if (!isPositiveFinite(targetSpreadBps)) {
    return err(SorokitErrorCode.VALIDATION, "targetSpreadBps must be a positive finite number");
  }

  const minSpreadBps = options.minSpreadBps ?? targetSpreadBps * 0.5;
  const maxSpreadBps = options.maxSpreadBps ?? targetSpreadBps * 2;
  const skewRatio = Math.max(-1, Math.min(1, options.skewRatio ?? 0));
  const skewFactorBps = options.inventorySkewFactorBps ?? 20;

  // Positive skew (too much base) shifts both bid and ask down to encourage selling base.
  const skewShift = (skewRatio * skewFactorBps) / 10_000;
  const halfSpread = targetSpreadBps / 20_000;

  const adjustedMid = midPrice * (1 - skewShift);
  const bidPrice = Math.max(0.0000001, adjustedMid * (1 - halfSpread));
  const askPrice = Math.max(bidPrice + 0.0000001, adjustedMid * (1 + halfSpread));
  const actualSpreadBps = ((askPrice - bidPrice) / ((askPrice + bidPrice) / 2)) * 10_000;

  return ok({
    midPrice,
    bidPrice,
    askPrice,
    spreadBps: actualSpreadBps,
    skewRatio,
    withinTolerance: isSpreadWithinTolerance(actualSpreadBps, minSpreadBps, maxSpreadBps),
  });
}

/**
 * Build an ordered sequence of offer cancellations and new bid/ask placements.
 */
export function buildMarketMakingSequence(
  config: MarketMakingConfig,
  midPrice: number,
  existingOrders: MakerOrder[] = [],
  skewRatio = 0,
): SorokitResult<MarketMakingSequence> {
  const quoteResult = calculateMakerQuotes(midPrice, config.targetSpreadBps, {
    minSpreadBps: config.minSpreadBps,
    maxSpreadBps: config.maxSpreadBps,
    skewRatio,
    inventorySkewFactorBps: config.inventorySkewFactorBps,
  });
  if (quoteResult.status === "error") {
    return err(quoteResult.error.code, quoteResult.error.message);
  }

  const quote = quoteResult.data;
  const steps: MarketMakingSequenceStep[] = [];

  for (const order of existingOrders) {
    if (order.status === "open" || order.status === "partial") {
      steps.push({
        operation: "cancel_offer",
        offerId: order.id,
        side: order.side,
        selling: order.selling,
        buying: order.buying,
        amount: "0",
        price: order.price,
      });
    }
  }

  const bidQuoteAmount = config.orderSizeBase * quote.bidPrice;
  steps.push({
    operation: "create_offer",
    side: "bid",
    selling: config.quoteAsset,
    buying: config.baseAsset,
    amount: bidQuoteAmount.toFixed(7),
    price: (1 / quote.bidPrice).toFixed(7),
  });

  steps.push({
    operation: "create_offer",
    side: "ask",
    selling: config.baseAsset,
    buying: config.quoteAsset,
    amount: config.orderSizeBase.toFixed(7),
    price: quote.askPrice.toFixed(7),
  });

  return ok({
    account: config.account,
    midPrice,
    quote,
    steps,
  });
}

/**
 * Stateful MarketMaker helper for managing orders, fills, spreads, and inventory.
 */
export class MarketMaker {
  private readonly config: MarketMakingConfig;
  private readonly minSpreadBps: number;
  private readonly maxSpreadBps: number;
  private readonly targetBaseRatio: number;
  private readonly rebalanceThreshold: number;

  private baseBalance: number;
  private quoteBalance: number;
  private midPrice: number | null = null;
  private activeOrders: MakerOrder[] = [];
  private orderSeq = 0;

  private totalFilledBase = 0;
  private fillCount = 0;
  private fillSpreadSumBps = 0;
  private lastQuote: MakerQuote | null = null;

  constructor(
    config: MarketMakingConfig,
    initialInventory: { baseBalance?: number | undefined; quoteBalance?: number | undefined } = {},
  ) {
    validateConfig(config);
    this.config = config;
    this.minSpreadBps = config.minSpreadBps ?? config.targetSpreadBps * 0.5;
    this.maxSpreadBps = config.maxSpreadBps ?? config.targetSpreadBps * 2;
    this.targetBaseRatio = config.targetBaseRatio ?? 0.5;
    this.rebalanceThreshold = config.rebalanceThreshold ?? 0.1;
    this.baseBalance = Math.max(0, initialInventory.baseBalance ?? 0);
    this.quoteBalance = Math.max(0, initialInventory.quoteBalance ?? 0);
  }

  getActiveOrders(): MakerOrder[] {
    return this.activeOrders
      .filter((o) => o.status === "open" || o.status === "partial")
      .map((o) => ({ ...o }));
  }

  getInventory(midPriceOverride?: number): SorokitResult<MakerInventory> {
    const mid = midPriceOverride ?? this.midPrice;
    if (mid === null || !isPositiveFinite(mid)) {
      return err(SorokitErrorCode.VALIDATION, "A valid midPrice is required to evaluate inventory");
    }
    const baseValueQuote = this.baseBalance * mid;
    const totalValueQuote = baseValueQuote + this.quoteBalance;
    const baseRatio = totalValueQuote > 0 ? baseValueQuote / totalValueQuote : this.targetBaseRatio;
    const skew = computeInventorySkew(this.baseBalance, this.quoteBalance, mid, this.targetBaseRatio);
    const needsRebalance = Math.abs(baseRatio - this.targetBaseRatio) >= this.rebalanceThreshold;

    return ok({
      baseBalance: this.baseBalance,
      quoteBalance: this.quoteBalance,
      midPrice: mid,
      baseValueQuote,
      totalValueQuote,
      baseRatio,
      targetBaseRatio: this.targetBaseRatio,
      skew,
      needsRebalance,
    });
  }

  rebalanceInventory(midPriceOverride?: number): SorokitResult<InventoryRebalanceAction> {
    const invResult = this.getInventory(midPriceOverride);
    if (invResult.status === "error") {
      return err(invResult.error.code, invResult.error.message);
    }
    const inv = invResult.data;
    if (!inv.needsRebalance || inv.totalValueQuote <= 0) {
      return ok({
        needsRebalance: false,
        baseAmount: 0,
        quoteAmount: 0,
        estimatedPrice: inv.midPrice,
      });
    }

    const targetBaseValue = inv.totalValueQuote * this.targetBaseRatio;
    const diffValue = targetBaseValue - inv.baseValueQuote;
    const baseAmount = Math.abs(diffValue) / inv.midPrice;
    const quoteAmount = Math.abs(diffValue);
    const side: "buy_base" | "sell_base" = diffValue > 0 ? "buy_base" : "sell_base";

    return ok({
      needsRebalance: true,
      side,
      baseAmount,
      quoteAmount,
      estimatedPrice: inv.midPrice,
    });
  }

  updateMarketPrice(
    newMidPrice: number,
    priceMoveToleranceBps = 10,
  ): SorokitResult<MarketAdjustmentResult> {
    if (!isPositiveFinite(newMidPrice)) {
      return err(SorokitErrorCode.VALIDATION, "newMidPrice must be a positive finite number");
    }

    const previousMidPrice = this.midPrice;
    const skew = computeInventorySkew(
      this.baseBalance,
      this.quoteBalance,
      newMidPrice,
      this.targetBaseRatio,
    );

    const movedBps =
      previousMidPrice !== null
        ? Math.abs(((newMidPrice - previousMidPrice) / previousMidPrice) * 10_000)
        : Number.POSITIVE_INFINITY;

    const shouldAdjust = previousMidPrice === null || movedBps >= priceMoveToleranceBps || this.getActiveOrders().length === 0;

    const seqResult = buildMarketMakingSequence(
      this.config,
      newMidPrice,
      shouldAdjust ? this.getActiveOrders() : [],
      skew,
    );
    if (seqResult.status === "error") {
      return err(seqResult.error.code, seqResult.error.message);
    }

    this.midPrice = newMidPrice;
    this.lastQuote = seqResult.data.quote;

    if (shouldAdjust) {
      for (const order of this.activeOrders) {
        if (order.status === "open" || order.status === "partial") {
          order.status = "cancelled";
        }
      }

      for (const step of seqResult.data.steps) {
        if (step.operation === "create_offer") {
          this.orderSeq += 1;
          const numericPrice =
            step.side === "bid" ? seqResult.data.quote.bidPrice : seqResult.data.quote.askPrice;
          this.activeOrders.push({
            id: `mm_${this.orderSeq}`,
            side: step.side,
            selling: step.selling,
            buying: step.buying,
            amount: step.amount,
            price: numericPrice.toFixed(7),
            numericPrice,
            numericAmount: this.config.orderSizeBase,
            filledAmount: 0,
            status: "open",
          });
        }
      }
    }

    return ok({
      previousMidPrice,
      newMidPrice,
      adjusted: shouldAdjust,
      quote: seqResult.data.quote,
      sequence: seqResult.data,
    });
  }

  recordFill(fill: OrderFillInput): SorokitResult<MakerOrder> {
    if (!isPositiveFinite(fill.filledBaseAmount)) {
      return err(SorokitErrorCode.VALIDATION, "filledBaseAmount must be a positive finite number");
    }
    const order = this.activeOrders.find((o) => o.id === fill.orderId);
    if (!order) {
      return err(SorokitErrorCode.OFFER_NOT_FOUND, `Order "${fill.orderId}" not found`);
    }
    if (order.status === "cancelled" || order.status === "filled") {
      return err(SorokitErrorCode.VALIDATION, `Order "${fill.orderId}" is already ${order.status}`);
    }

    const remaining = Math.max(0, order.numericAmount - order.filledAmount);
    const applied = Math.min(fill.filledBaseAmount, remaining);
    const execPrice = fill.executionPrice ?? order.numericPrice;
    if (!isPositiveFinite(execPrice)) {
      return err(SorokitErrorCode.VALIDATION, "executionPrice must be a positive finite number");
    }

    order.filledAmount += applied;
    order.status = order.filledAmount >= order.numericAmount - 1e-9 ? "filled" : "partial";

    if (order.side === "bid") {
      this.baseBalance += applied;
      this.quoteBalance = Math.max(0, this.quoteBalance - applied * execPrice);
    } else {
      this.baseBalance = Math.max(0, this.baseBalance - applied);
      this.quoteBalance += applied * execPrice;
    }

    this.totalFilledBase += applied;
    this.fillCount += 1;
    if (this.lastQuote) {
      this.fillSpreadSumBps += this.lastQuote.spreadBps;
    }

    return ok({ ...order });
  }

  getSpreadMetrics(): SpreadMetrics {
    const currentSpreadBps = this.lastQuote?.spreadBps ?? this.config.targetSpreadBps;
    return {
      currentSpreadBps,
      targetSpreadBps: this.config.targetSpreadBps,
      minSpreadBps: this.minSpreadBps,
      maxSpreadBps: this.maxSpreadBps,
      withinTolerance: isSpreadWithinTolerance(
        currentSpreadBps,
        this.minSpreadBps,
        this.maxSpreadBps,
      ),
      averageFillSpreadBps:
        this.fillCount > 0 ? this.fillSpreadSumBps / this.fillCount : currentSpreadBps,
      totalFilledBase: this.totalFilledBase,
      fillCount: this.fillCount,
    };
  }
}

export function createMarketMaker(
  config: MarketMakingConfig,
  initialInventory?: { baseBalance?: number | undefined; quoteBalance?: number | undefined },
): MarketMaker {
  return new MarketMaker(config, initialInventory);
}
