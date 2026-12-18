/**
 * Portfolio tracking and rebalancing utilities (#1122).
 *
 * Aggregates multi-asset holdings across accounts and networks, calculates total
 * portfolio value in a configurable base asset using pluggable price feeds/sources,
 * generates target-allocation rebalancing suggestions, and tracks rebalancing history.
 */

import { ok, err, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";
import { toMessage } from "../shared/errors";

export interface PortfolioAsset {
  code: string;
  issuer?: string;
  network?: string;
}

export interface AccountHolding {
  accountId: string;
  asset: PortfolioAsset;
  balance: string | number;
  network?: string;
}

/** Pluggable price source returning unit price of an asset in the requested base asset. */
export interface PriceSource {
  readonly name: string;
  getPrice(
    asset: PortfolioAsset,
    baseAsset: string,
  ): Promise<number | null> | number | null;
  getPrices?(
    assets: PortfolioAsset[],
    baseAsset: string,
  ): Promise<Record<string, number>> | Record<string, number>;
}

export type StaticPriceMap = Record<string, number>;

export interface AggregatedAccountBreakdown {
  accountId: string;
  balance: number;
  valueInBase: number;
  network?: string;
}

export interface AggregatedHolding {
  assetKey: string;
  asset: PortfolioAsset;
  totalBalance: number;
  unitPrice: number;
  valueInBase: number;
  allocationPercent: number;
  accounts: AggregatedAccountBreakdown[];
  priceMissing?: boolean;
}

export interface PortfolioSnapshot {
  baseAsset: string;
  totalValue: number;
  holdings: AggregatedHolding[];
  accountTotals: Record<string, number>;
  networkTotals: Record<string, number>;
  unpricedAssets: string[];
  calculatedAt: number;
}

export interface TargetAllocation {
  assetKey: string;
  targetPercent: number;
}

export type TargetAllocationInput = Record<string, number> | TargetAllocation[];

export type RebalanceAction = "buy" | "sell" | "hold";

export interface RebalanceSuggestion {
  assetKey: string;
  asset: PortfolioAsset;
  action: RebalanceAction;
  currentPercent: number;
  targetPercent: number;
  driftPercent: number;
  currentValue: number;
  targetValue: number;
  deltaValue: number;
  /** Suggested asset units to buy (+) or sell (-); null if unitPrice is 0/unavailable. */
  deltaAmount: number | null;
  unitPrice: number;
}

export interface RebalanceOptions {
  /** Minimum absolute percentage drift required before suggesting a trade. Defaults to 1 (%). */
  driftThresholdPercent?: number;
  /** Minimum trade value in base asset below which suggestions become "hold". Defaults to 0. */
  minTradeValue?: number;
  /** Whether PortfolioTracker.suggestRebalancing should record the plan in history. Defaults to true. */
  recordHistory?: boolean;
  /** Optional notes attached to the recorded history entry. */
  notes?: string;
}

export interface RebalancePlan {
  baseAsset: string;
  totalValue: number;
  driftThresholdPercent: number;
  needsRebalancing: boolean;
  suggestions: RebalanceSuggestion[];
  totalBuyValue: number;
  totalSellValue: number;
  generatedAt: number;
}

export interface RebalanceHistoryEntry {
  id: string;
  timestamp: number;
  baseAsset: string;
  totalValue: number;
  targets: Record<string, number>;
  suggestions: RebalanceSuggestion[];
  executed: boolean;
  executedAt?: number;
  notes?: string;
}

export interface PortfolioTrackerOptions {
  baseAsset?: string;
  priceSources?: PriceSource[];
  maxHistoryEntries?: number;
}

export const DEFAULT_BASE_ASSET = "USD";
export const DEFAULT_DRIFT_THRESHOLD_PERCENT = 1;
export const DEFAULT_MAX_REBALANCE_HISTORY = 100;

/** Format a canonical asset key (`"XLM"` for native/unissued assets, `"CODE:ISSUER"` otherwise). */
export function formatPortfolioAssetKey(asset: PortfolioAsset): string {
  const code = asset.code.trim().toUpperCase();
  if (!asset.issuer || asset.issuer.trim().length === 0 || code === "XLM" || code === "NATIVE") {
    return code === "NATIVE" ? "XLM" : code;
  }
  return `${code}:${asset.issuer.trim()}`;
}

function parsePortfolioAssetKey(assetKey: string): PortfolioAsset {
  const trimmed = assetKey.trim();
  const colonIndex = trimmed.indexOf(":");
  if (colonIndex === -1) {
    return { code: trimmed.toUpperCase() };
  }
  const code = trimmed.slice(0, colonIndex).toUpperCase();
  const issuer = trimmed.slice(colonIndex + 1);
  return issuer ? { code, issuer } : { code };
}

function roundTo(value: number, decimals = 6): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function parseBalance(balance: string | number): number | null {
  const numeric = typeof balance === "number" ? balance : Number.parseFloat(balance);
  if (!Number.isFinite(numeric) || numeric < 0) return null;
  return numeric;
}

/**
 * Create a static in-memory price source from a map of asset keys or codes to unit prices.
 */
export function createStaticPriceSource(
  prices: StaticPriceMap,
  name = "static",
): PriceSource {
  const normalized = new Map<string, number>();
  for (const [key, price] of Object.entries(prices)) {
    if (typeof price === "number" && Number.isFinite(price) && price >= 0) {
      normalized.set(key.trim().toUpperCase(), price);
      normalized.set(key.trim(), price);
    }
  }

  return {
    name,
    getPrice(asset: PortfolioAsset, baseAsset: string): number | null {
      const fullKey = formatPortfolioAssetKey(asset);
      const code = asset.code.trim().toUpperCase();
      if (code === baseAsset.trim().toUpperCase()) return 1;

      const byFull = normalized.get(fullKey) ?? normalized.get(fullKey.toUpperCase());
      if (byFull !== undefined) return byFull;

      const byCode = normalized.get(code);
      if (byCode !== undefined) return byCode;

      return null;
    },
  };
}

/**
 * Create a custom price source from an async or sync fetcher function.
 */
export function createCustomPriceSource(
  name: string,
  fetcher: (
    asset: PortfolioAsset,
    baseAsset: string,
  ) => Promise<number | null> | number | null,
): PriceSource {
  return {
    name,
    getPrice: fetcher,
  };
}

/**
 * Combine multiple price sources in priority order; falls back to the next source
 * if a source returns `null` or throws.
 */
export function createCompositePriceSource(
  sources: PriceSource[],
  name = "composite",
): PriceSource {
  return {
    name,
    async getPrice(asset: PortfolioAsset, baseAsset: string): Promise<number | null> {
      for (const source of sources) {
        try {
          const price = await source.getPrice(asset, baseAsset);
          if (typeof price === "number" && Number.isFinite(price) && price >= 0) {
            return price;
          }
        } catch {
          // Fall through to next price source
        }
      }
      return null;
    },
  };
}

async function resolveAssetPrices(
  assets: Map<string, PortfolioAsset>,
  priceSource: PriceSource,
  baseAsset: string,
): Promise<Map<string, number>> {
  const resolved = new Map<string, number>();
  const baseUpper = baseAsset.trim().toUpperCase();
  const assetList = Array.from(assets.values());

  if (typeof priceSource.getPrices === "function") {
    try {
      const batch = await priceSource.getPrices(assetList, baseAsset);
      for (const [key, asset] of assets.entries()) {
        const price = batch[key] ?? batch[asset.code.trim().toUpperCase()];
        if (typeof price === "number" && Number.isFinite(price) && price >= 0) {
          resolved.set(key, price);
        }
      }
    } catch {
      // Fall back to per-asset lookups
    }
  }

  for (const [key, asset] of assets.entries()) {
    if (resolved.has(key)) continue;
    if (asset.code.trim().toUpperCase() === baseUpper && !asset.issuer) {
      resolved.set(key, 1);
      continue;
    }
    try {
      const price = await priceSource.getPrice(asset, baseAsset);
      if (typeof price === "number" && Number.isFinite(price) && price >= 0) {
        resolved.set(key, price);
      }
    } catch {
      // Leave unpriced
    }
  }

  return resolved;
}

/**
 * Aggregate holdings across accounts and networks and compute total portfolio value
 * and per-asset allocations in the requested base asset.
 */
export async function aggregatePortfolio(
  holdings: AccountHolding[],
  priceSource: PriceSource,
  options?: { baseAsset?: string },
): Promise<SorokitResult<PortfolioSnapshot>> {
  const baseAsset = (options?.baseAsset ?? DEFAULT_BASE_ASSET).trim().toUpperCase();
  if (!baseAsset) {
    return err(SorokitErrorCode.VALIDATION, "baseAsset must be a non-empty string.");
  }

  const assetMap = new Map<string, PortfolioAsset>();
  const grouped = new Map<
    string,
    {
      asset: PortfolioAsset;
      totalBalance: number;
      accounts: Array<{ accountId: string; balance: number; network?: string }>;
    }
  >();

  for (const holding of holdings) {
    if (!holding.accountId || holding.accountId.trim().length === 0) {
      return err(SorokitErrorCode.VALIDATION, "Each holding must have a non-empty accountId.");
    }
    if (!holding.asset || !holding.asset.code || holding.asset.code.trim().length === 0) {
      return err(SorokitErrorCode.VALIDATION, "Each holding must specify an asset code.");
    }
    const parsedBalance = parseBalance(holding.balance);
    if (parsedBalance === null) {
      return err(
        SorokitErrorCode.VALIDATION,
        `Invalid balance "${String(holding.balance)}" for account "${holding.accountId}".`,
      );
    }

    const assetKey = formatPortfolioAssetKey(holding.asset);
    const network = holding.network ?? holding.asset.network;

    if (!assetMap.has(assetKey)) {
      const canonicalAsset: PortfolioAsset = {
        code: holding.asset.code.trim().toUpperCase(),
      };
      if (holding.asset.issuer !== undefined && holding.asset.issuer.trim().length > 0) {
        canonicalAsset.issuer = holding.asset.issuer.trim();
      }
      if (network !== undefined) {
        canonicalAsset.network = network;
      }
      assetMap.set(assetKey, canonicalAsset);
    }

    let bucket = grouped.get(assetKey);
    if (!bucket) {
      bucket = {
        asset: assetMap.get(assetKey)!,
        totalBalance: 0,
        accounts: [],
      };
      grouped.set(assetKey, bucket);
    }

    bucket.totalBalance += parsedBalance;
    const accountEntry: { accountId: string; balance: number; network?: string } = {
      accountId: holding.accountId.trim(),
      balance: parsedBalance,
    };
    if (network !== undefined) accountEntry.network = network;
    bucket.accounts.push(accountEntry);
  }

  let prices: Map<string, number>;
  try {
    prices = await resolveAssetPrices(assetMap, priceSource, baseAsset);
  } catch (cause) {
    return err(
      SorokitErrorCode.NETWORK_ERROR,
      `Failed to resolve asset prices: ${toMessage(cause)}`,
      cause,
    );
  }

  const accountTotals: Record<string, number> = {};
  const networkTotals: Record<string, number> = {};
  const unpricedAssets: string[] = [];
  const rawHoldings: Array<{
    assetKey: string;
    asset: PortfolioAsset;
    totalBalance: number;
    unitPrice: number;
    valueInBase: number;
    accounts: AggregatedAccountBreakdown[];
    priceMissing: boolean;
  }> = [];

  let totalValue = 0;

  for (const [assetKey, bucket] of grouped.entries()) {
    const unitPrice = prices.get(assetKey);
    const priceMissing = unitPrice === undefined;
    const effectivePrice = unitPrice ?? 0;

    if (priceMissing) {
      unpricedAssets.push(assetKey);
    }

    const accounts: AggregatedAccountBreakdown[] = bucket.accounts.map((acc) => {
      const valueInBase = roundTo(acc.balance * effectivePrice);
      accountTotals[acc.accountId] = roundTo((accountTotals[acc.accountId] ?? 0) + valueInBase);
      const netKey = acc.network ?? "default";
      networkTotals[netKey] = roundTo((networkTotals[netKey] ?? 0) + valueInBase);

      const breakdown: AggregatedAccountBreakdown = {
        accountId: acc.accountId,
        balance: acc.balance,
        valueInBase,
      };
      if (acc.network !== undefined) breakdown.network = acc.network;
      return breakdown;
    });

    const valueInBase = roundTo(bucket.totalBalance * effectivePrice);
    totalValue += valueInBase;

    rawHoldings.push({
      assetKey,
      asset: bucket.asset,
      totalBalance: roundTo(bucket.totalBalance),
      unitPrice: effectivePrice,
      valueInBase,
      accounts,
      priceMissing,
    });
  }

  totalValue = roundTo(totalValue);

  const aggregatedHoldings: AggregatedHolding[] = rawHoldings
    .map((item) => {
      const allocationPercent =
        totalValue > 0 ? roundTo((item.valueInBase / totalValue) * 100, 4) : 0;
      const holding: AggregatedHolding = {
        assetKey: item.assetKey,
        asset: item.asset,
        totalBalance: item.totalBalance,
        unitPrice: item.unitPrice,
        valueInBase: item.valueInBase,
        allocationPercent,
        accounts: item.accounts,
      };
      if (item.priceMissing) holding.priceMissing = true;
      return holding;
    })
    .sort((a, b) => b.valueInBase - a.valueInBase);

  return ok({
    baseAsset,
    totalValue,
    holdings: aggregatedHoldings,
    accountTotals,
    networkTotals,
    unpricedAssets,
    calculatedAt: Date.now(),
  });
}

function normalizeTargets(
  targets: TargetAllocationInput,
): SorokitResult<Record<string, number>> {
  const result: Record<string, number> = {};
  const entries: Array<[string, number]> = Array.isArray(targets)
    ? targets.map((t) => [t.assetKey, t.targetPercent])
    : Object.entries(targets);

  if (entries.length === 0) {
    return err(
      SorokitErrorCode.VALIDATION,
      "Target allocations must specify at least one asset.",
    );
  }

  let sum = 0;
  for (const [rawKey, percent] of entries) {
    const key = formatPortfolioAssetKey(parsePortfolioAssetKey(rawKey));
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
      return err(
        SorokitErrorCode.VALIDATION,
        `Target allocation for "${key}" must be between 0 and 100 (received ${String(percent)}).`,
      );
    }
    result[key] = (result[key] ?? 0) + percent;
    sum += percent;
  }

  if (Math.abs(sum - 100) > 0.01) {
    return err(
      SorokitErrorCode.VALIDATION,
      `Target allocations must sum to 100% (currently ${roundTo(sum, 4)}%).`,
    );
  }

  return ok(result);
}

/**
 * Generate rebalancing suggestions comparing a {@link PortfolioSnapshot} against target allocations.
 */
export function calculateRebalancePlan(
  snapshot: PortfolioSnapshot,
  targets: TargetAllocationInput,
  options?: RebalanceOptions,
): SorokitResult<RebalancePlan> {
  const normalizedTargets = normalizeTargets(targets);
  if (normalizedTargets.status === "error") return normalizedTargets;

  const driftThresholdPercent =
    options?.driftThresholdPercent ?? DEFAULT_DRIFT_THRESHOLD_PERCENT;
  const minTradeValue = options?.minTradeValue ?? 0;

  if (!Number.isFinite(driftThresholdPercent) || driftThresholdPercent < 0) {
    return err(
      SorokitErrorCode.VALIDATION,
      "driftThresholdPercent must be a non-negative number.",
    );
  }
  if (!Number.isFinite(minTradeValue) || minTradeValue < 0) {
    return err(
      SorokitErrorCode.VALIDATION,
      "minTradeValue must be a non-negative number.",
    );
  }

  const targetMap = normalizedTargets.data;
  const holdingsByKey = new Map<string, AggregatedHolding>();
  for (const holding of snapshot.holdings) {
    holdingsByKey.set(holding.assetKey, holding);
  }

  const allKeys = new Set<string>([
    ...holdingsByKey.keys(),
    ...Object.keys(targetMap),
  ]);

  const suggestions: RebalanceSuggestion[] = [];
  let totalBuyValue = 0;
  let totalSellValue = 0;

  for (const assetKey of allKeys) {
    const holding = holdingsByKey.get(assetKey);
    const currentPercent = holding?.allocationPercent ?? 0;
    const currentValue = holding?.valueInBase ?? 0;
    const unitPrice = holding?.unitPrice ?? 0;
    const asset = holding?.asset ?? parsePortfolioAssetKey(assetKey);

    const targetPercent = targetMap[assetKey] ?? 0;
    const targetValue = roundTo((snapshot.totalValue * targetPercent) / 100);
    const driftPercent = roundTo(currentPercent - targetPercent, 4);
    const deltaValue = roundTo(targetValue - currentValue);

    let action: RebalanceAction = "hold";
    if (
      snapshot.totalValue > 0 &&
      Math.abs(driftPercent) >= driftThresholdPercent &&
      Math.abs(deltaValue) >= minTradeValue
    ) {
      action = deltaValue > 0 ? "buy" : "sell";
    }

    if (action === "buy") {
      totalBuyValue += deltaValue;
    } else if (action === "sell") {
      totalSellValue += Math.abs(deltaValue);
    }

    const deltaAmount =
      unitPrice > 0 ? roundTo(deltaValue / unitPrice) : null;

    suggestions.push({
      assetKey,
      asset,
      action,
      currentPercent,
      targetPercent,
      driftPercent,
      currentValue,
      targetValue,
      deltaValue,
      deltaAmount,
      unitPrice,
    });
  }

  suggestions.sort((a, b) => Math.abs(b.deltaValue) - Math.abs(a.deltaValue));

  const needsRebalancing = suggestions.some((s) => s.action !== "hold");

  return ok({
    baseAsset: snapshot.baseAsset,
    totalValue: snapshot.totalValue,
    driftThresholdPercent,
    needsRebalancing,
    suggestions,
    totalBuyValue: roundTo(totalBuyValue),
    totalSellValue: roundTo(totalSellValue),
    generatedAt: Date.now(),
  });
}

function generateRebalanceId(): string {
  return `rebal_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Stateful portfolio tracker that manages multi-account holdings, pluggable price
 * sources, rebalancing suggestions, and rebalancing history.
 */
export class PortfolioTracker {
  private readonly baseAsset: string;
  private readonly maxHistoryEntries: number;
  private readonly priceSources: PriceSource[] = [];
  private holdings: AccountHolding[] = [];
  private history: RebalanceHistoryEntry[] = [];

  constructor(options?: PortfolioTrackerOptions) {
    this.baseAsset = (options?.baseAsset ?? DEFAULT_BASE_ASSET).trim().toUpperCase();
    this.maxHistoryEntries = options?.maxHistoryEntries ?? DEFAULT_MAX_REBALANCE_HISTORY;
    if (options?.priceSources) {
      this.priceSources.push(...options.priceSources);
    }
  }

  addPriceSource(source: PriceSource): void {
    this.priceSources.push(source);
  }

  removePriceSource(name: string): boolean {
    const index = this.priceSources.findIndex((s) => s.name === name);
    if (index === -1) return false;
    this.priceSources.splice(index, 1);
    return true;
  }

  listPriceSources(): string[] {
    return this.priceSources.map((s) => s.name);
  }

  setHoldings(holdings: AccountHolding[]): void {
    this.holdings = holdings.map((h) => ({ ...h, asset: { ...h.asset } }));
  }

  addHolding(holding: AccountHolding): void {
    this.holdings.push({ ...holding, asset: { ...holding.asset } });
  }

  clearHoldings(): void {
    this.holdings = [];
  }

  getHoldings(): AccountHolding[] {
    return this.holdings.map((h) => ({ ...h, asset: { ...h.asset } }));
  }

  async getSnapshot(
    holdingsOverride?: AccountHolding[],
  ): Promise<SorokitResult<PortfolioSnapshot>> {
    const effectiveSource =
      this.priceSources.length === 1
        ? this.priceSources[0]!
        : createCompositePriceSource(this.priceSources);

    return aggregatePortfolio(holdingsOverride ?? this.holdings, effectiveSource, {
      baseAsset: this.baseAsset,
    });
  }

  async suggestRebalancing(
    targets: TargetAllocationInput,
    options?: RebalanceOptions & { holdings?: AccountHolding[] },
  ): Promise<SorokitResult<RebalancePlan>> {
    const snapshotResult = await this.getSnapshot(options?.holdings);
    if (snapshotResult.status === "error") return snapshotResult;

    const planResult = calculateRebalancePlan(snapshotResult.data, targets, options);
    if (planResult.status === "error") return planResult;

    const shouldRecord = options?.recordHistory ?? true;
    if (shouldRecord) {
      const normalizedTargets = normalizeTargets(targets);
      if (normalizedTargets.status === "ok") {
        this.recordRebalance(planResult.data, normalizedTargets.data, options?.notes);
      }
    }

    return planResult;
  }

  recordRebalance(
    plan: RebalancePlan,
    targets: Record<string, number>,
    notes?: string,
  ): RebalanceHistoryEntry {
    const entry: RebalanceHistoryEntry = {
      id: generateRebalanceId(),
      timestamp: plan.generatedAt,
      baseAsset: plan.baseAsset,
      totalValue: plan.totalValue,
      targets: { ...targets },
      suggestions: plan.suggestions.map((s) => ({ ...s, asset: { ...s.asset } })),
      executed: false,
    };
    if (notes !== undefined) entry.notes = notes;

    this.history.unshift(entry);
    if (this.history.length > this.maxHistoryEntries) {
      this.history.length = this.maxHistoryEntries;
    }

    return { ...entry };
  }

  markRebalanceExecuted(entryId: string, executedAt = Date.now()): boolean {
    const entry = this.history.find((item) => item.id === entryId);
    if (!entry) return false;
    entry.executed = true;
    entry.executedAt = executedAt;
    return true;
  }

  getRebalanceHistory(limit?: number): RebalanceHistoryEntry[] {
    const slice = limit !== undefined && limit >= 0 ? this.history.slice(0, limit) : this.history;
    return slice.map((item) => ({
      ...item,
      targets: { ...item.targets },
      suggestions: item.suggestions.map((s) => ({ ...s, asset: { ...s.asset } })),
    }));
  }

  clearRebalanceHistory(): void {
    this.history = [];
  }
}

/** Factory helper to create a {@link PortfolioTracker}. */
export function createPortfolioTracker(
  options?: PortfolioTrackerOptions,
): PortfolioTracker {
  return new PortfolioTracker(options);
}
