/**
 * Offer Manager — DEX limit-order lifecycle management (#1090).
 *
 * Tracks active offers by ID, monitors Horizon for fills,
 * and supports automatic cancellation and recreation when the market
 * price deviates beyond a configurable threshold.
 */

import { createHorizonServer } from "../shared/serverFactory";
import { err, ok, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";
import { toMessage } from "../shared";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface OfferAsset {
  /** Asset code, e.g. "XLM", "USDC". */
  code: string;
  /** Issuer G-address; omit for native XLM. */
  issuer?: string;
}

export interface TrackedOffer {
  /** Horizon offer ID assigned on creation ("0" means pending creation). */
  offerId: string;
  /** Account that placed the offer. */
  seller: string;
  selling: OfferAsset;
  buying: OfferAsset;
  /** Original amount placed. */
  originalAmount: string;
  /** Currently remaining amount (updated from Horizon). */
  remainingAmount: string;
  /** Offer price as a decimal string. */
  price: string;
  /** Fraction of the original amount that has been filled (0–1). */
  fillRate: number;
  /** Running average slippage measured across fill events. */
  avgSlippage: number;
  /** Number of fill events recorded for this offer. */
  fillCount: number;
  /** ISO 8601 timestamp at which this offer was added to the manager. */
  trackedAt: string;
  /** ISO 8601 timestamp of the last status refresh from Horizon. */
  lastRefreshedAt: string | null;
}

export interface OfferPortfolioSummary {
  total: number;
  filled: TrackedOffer[];
  partial: TrackedOffer[];
  open: TrackedOffer[];
  avgFillRate: number;
  avgSlippage: number;
}

export interface OfferManagerConfig {
  /** Horizon base URL for the target network. */
  horizonUrl: string;
  /**
   * Maximum allowed price deviation before auto-rebalancing fires
   * (expressed as a fraction, e.g. 0.05 = 5 %).
   * Defaults to 0.05.
   */
  priceDeviationThreshold?: number;
  /**
   * Optional callback invoked when an offer is automatically cancelled
   * and recreated because the market price deviated beyond the threshold.
   */
  onRebalance?: (
    cancelled: TrackedOffer,
    newPrice: string,
  ) => void | Promise<void>;
}

export interface AddOfferOptions {
  /** Initial price when tracking starts. Same as the price at creation time. */
  price: string;
  amount: string;
  selling: OfferAsset;
  buying: OfferAsset;
  seller: string;
}

export interface RefreshResult {
  refreshed: number;
  errors: string[];
}

export interface RebalanceResult {
  cancelled: string[];
  recreated: string[];
  errors: string[];
}

// ─── Internal helpers ─────────────────────────────────────────────────────────

function parseDecimal(value: string): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : NaN;
}

function computeFillRate(original: string, remaining: string): number {
  const orig = parseDecimal(original);
  const rem = parseDecimal(remaining);
  if (!Number.isFinite(orig) || orig <= 0) return 0;
  const filled = orig - Math.max(0, rem);
  return Math.min(1, Math.max(0, filled / orig));
}

function computeSlippage(executedPrice: string, expectedPrice: string): number {
  const exec = parseDecimal(executedPrice);
  const expected = parseDecimal(expectedPrice);
  if (!Number.isFinite(exec) || !Number.isFinite(expected) || expected === 0) {
    return 0;
  }
  return Math.abs((exec - expected) / expected);
}

// ─── OfferManager ─────────────────────────────────────────────────────────────

/**
 * Tracks active DEX limit orders and supports automatic rebalancing.
 *
 * Usage:
 * ```ts
 * const manager = createOfferManager({ horizonUrl: "https://..." });
 * manager.track("12345", { price: "1.5", amount: "100", selling: ..., buying: ..., seller: "G..." });
 * const portfolio = manager.portfolio();
 * ```
 */
export class OfferManager {
  private readonly _config: Required<
    Omit<OfferManagerConfig, "onRebalance">
  > & { onRebalance?: OfferManagerConfig["onRebalance"] };

  private readonly _offers = new Map<string, TrackedOffer>();

  constructor(config: OfferManagerConfig) {
    if (!config.horizonUrl) {
      throw new RangeError("OfferManager: horizonUrl is required");
    }
    const threshold = config.priceDeviationThreshold ?? 0.05;
    if (!Number.isFinite(threshold) || threshold < 0) {
      throw new RangeError(
        "OfferManager: priceDeviationThreshold must be a non-negative finite number",
      );
    }
    this._config = {
      horizonUrl: config.horizonUrl,
      priceDeviationThreshold: threshold,
      ...(config.onRebalance !== undefined
        ? { onRebalance: config.onRebalance }
        : {}),
    };
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  /**
   * Begin tracking an offer.  Call this right after a successful
   * `buildManageOfferTransaction` submission once you have the offer ID.
   */
  track(offerId: string, options: AddOfferOptions): SorokitResult<TrackedOffer> {
    const id = String(offerId).trim();
    if (!id) {
      return err(
        SorokitErrorCode.VALIDATION,
        "offerId must be a non-empty string",
      );
    }
    if (!options.seller) {
      return err(SorokitErrorCode.VALIDATION, "seller is required");
    }
    if (!options.selling?.code) {
      return err(
        SorokitErrorCode.VALIDATION,
        "selling asset code is required",
      );
    }
    if (!options.buying?.code) {
      return err(SorokitErrorCode.VALIDATION, "buying asset code is required");
    }
    const amount = parseDecimal(options.amount);
    if (!Number.isFinite(amount) || amount < 0) {
      return err(
        SorokitErrorCode.VALIDATION,
        "amount must be a non-negative decimal string",
      );
    }
    const price = parseDecimal(options.price);
    if (!Number.isFinite(price) || price <= 0) {
      return err(
        SorokitErrorCode.VALIDATION,
        "price must be a positive decimal string",
      );
    }

    const offer: TrackedOffer = {
      offerId: id,
      seller: options.seller,
      selling: { ...options.selling },
      buying: { ...options.buying },
      originalAmount: options.amount,
      remainingAmount: options.amount,
      price: options.price,
      fillRate: 0,
      avgSlippage: 0,
      fillCount: 0,
      trackedAt: new Date().toISOString(),
      lastRefreshedAt: null,
    };

    this._offers.set(id, offer);
    return ok(offer);
  }

  /** Stop tracking an offer by ID. Returns true if it was tracked. */
  untrack(offerId: string): boolean {
    return this._offers.delete(String(offerId));
  }

  /** Look up a tracked offer. */
  get(offerId: string): TrackedOffer | undefined {
    return this._offers.get(String(offerId));
  }

  /** All currently tracked offers. */
  list(): TrackedOffer[] {
    return [...this._offers.values()];
  }

  /**
   * Fetch the latest state of all tracked offers from Horizon and update
   * the in-memory records.  Silently skips offers that are no longer on
   * Horizon (assumed fully filled or cancelled).
   */
  async refresh(): Promise<SorokitResult<RefreshResult>> {
    const errors: string[] = [];
    let refreshed = 0;

    const horizon = createHorizonServer(this._config.horizonUrl);

    for (const [id, offer] of this._offers) {
      try {
        // Horizon's offers() endpoint filtered to this specific offer.
        // The SDK exposes a direct .offer(id) call on the builder.
        let response: any;
        try {
          response = await (horizon.offers() as any).offer(id).call();
        } catch (callErr) {
          // Re-throw so the outer catch can record it as an error.
          throw callErr;
        }

        if (!response || !response.records || response.records.length === 0) {
          // Offer is gone (404 / empty page) — treat it as fully filled.
          const updated: TrackedOffer = {
            ...offer,
            remainingAmount: "0",
            fillRate: 1,
            lastRefreshedAt: new Date().toISOString(),
          };
          this._offers.set(id, updated);
          refreshed++;
          continue;
        }

        const record = response.records[0];
        const remaining = String(record.amount ?? offer.remainingAmount);
        const executedPrice = String(record.price ?? offer.price);
        const fillRate = computeFillRate(offer.originalAmount, remaining);
        const slippage = computeSlippage(executedPrice, offer.price);

        // Rolling average slippage across fill events.
        const prevCount = offer.fillCount;
        const newFillCount =
          fillRate > offer.fillRate ? prevCount + 1 : prevCount;
        const newAvgSlippage =
          newFillCount > 0
            ? (offer.avgSlippage * prevCount + slippage) / newFillCount
            : 0;

        const updated: TrackedOffer = {
          ...offer,
          remainingAmount: remaining,
          price: executedPrice,
          fillRate,
          avgSlippage: newAvgSlippage,
          fillCount: newFillCount,
          lastRefreshedAt: new Date().toISOString(),
        };
        this._offers.set(id, updated);
        refreshed++;
      } catch (cause) {
        errors.push(`offer ${id}: ${toMessage(cause)}`);
      }
    }

    return ok({ refreshed, errors });
  }

  /**
   * Check all tracked offers against `currentPrices` and trigger rebalancing
   * for any offer whose recorded price deviates beyond the configured threshold.
   *
   * "Rebalancing" here marks the offer for cancellation and returns the IDs of
   * offers that need to be recreated.  The caller is responsible for submitting
   * the actual on-chain cancel and re-create transactions — this method provides
   * the decision layer.
   *
   * The `currentPrices` map keys must be in `"<selling_code>/<buying_code>"` form
   * (e.g. `"XLM/USDC"`).
   */
  async rebalance(
    currentPrices: Map<string, string>,
  ): Promise<SorokitResult<RebalanceResult>> {
    const cancelled: string[] = [];
    const recreated: string[] = [];
    const errors: string[] = [];

    for (const [id, offer] of this._offers) {
      try {
        const pairKey = `${offer.selling.code}/${offer.buying.code}`;
        const marketPriceStr = currentPrices.get(pairKey);
        if (marketPriceStr === undefined) continue;

        const marketPrice = parseDecimal(marketPriceStr);
        const offerPrice = parseDecimal(offer.price);

        if (!Number.isFinite(marketPrice) || !Number.isFinite(offerPrice)) {
          errors.push(`offer ${id}: invalid price values`);
          continue;
        }

        const deviation =
          offerPrice !== 0
            ? Math.abs((marketPrice - offerPrice) / offerPrice)
            : Infinity;

        if (deviation <= this._config.priceDeviationThreshold) continue;

        // Deviation exceeded — mark as needing cancellation.
        cancelled.push(id);

        // Fire optional callback.
        if (this._config.onRebalance) {
          await Promise.resolve(
            this._config.onRebalance(offer, marketPriceStr),
          );
        }

        // Update tracked price to market price so subsequent checks don't
        // fire again for the same deviation until the offer is recreated.
        this._offers.set(id, { ...offer, price: marketPriceStr });

        recreated.push(id);
      } catch (cause) {
        errors.push(`offer ${id}: ${toMessage(cause)}`);
      }
    }

    return ok({ cancelled, recreated, errors });
  }

  /**
   * Portfolio view — groups all tracked offers by fill status and
   * computes aggregate statistics.
   */
  portfolio(): OfferPortfolioSummary {
    const offers = this.list();
    const filled = offers.filter((o) => o.fillRate >= 1);
    const partial = offers.filter((o) => o.fillRate > 0 && o.fillRate < 1);
    const open = offers.filter((o) => o.fillRate === 0);

    const avgFillRate =
      offers.length > 0
        ? offers.reduce((s, o) => s + o.fillRate, 0) / offers.length
        : 0;

    const avgSlippage =
      offers.length > 0
        ? offers.reduce((s, o) => s + o.avgSlippage, 0) / offers.length
        : 0;

    return { total: offers.length, filled, partial, open, avgFillRate, avgSlippage };
  }
}

// ─── Factory ──────────────────────────────────────────────────────────────────

/**
 * Create an `OfferManager` instance.
 *
 * @example
 * ```ts
 * const manager = createOfferManager({
 *   horizonUrl: "https://horizon-testnet.stellar.org",
 *   priceDeviationThreshold: 0.03,
 * });
 * ```
 */
export function createOfferManager(config: OfferManagerConfig): OfferManager {
  return new OfferManager(config);
}
