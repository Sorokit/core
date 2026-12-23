/**
 * Tax lot and cost basis tracking (#1124).
 *
 * Tracks per-purchase "tax lots" for an asset (quantity, cost basis, date),
 * consumes them on sale using a chosen accounting method (FIFO, LIFO, or
 * weighted average), computes realized gains, and summarizes everything for
 * tax reporting as CSV or JSON.
 *
 * This module is pure in-memory bookkeeping: callers own persistence and
 * supply their own purchase/sale events (typically derived from on-chain
 * transaction history).
 *
 * ```ts
 * const tracker = createTaxLotTracker();
 * recordPurchase(tracker, { asset: "XLM", quantity: 100, costBasis: 10, date: "2026-01-01" });
 * const sale = sellLots(tracker, { asset: "XLM", quantity: 40, proceeds: 8, date: "2026-06-01" });
 * // sale.data.realizedGain, sale.data.consumedLots
 * ```
 */

import { SorokitErrorCode, err, ok } from "../shared/response";
import type { SorokitResult } from "../shared/response";

export type CostBasisMethod = "fifo" | "lifo" | "average";

export interface TaxLot {
  id: string;
  asset: string;
  /** Quantity remaining in this lot (reduced as it is sold). */
  quantity: number;
  /** Original quantity this lot was opened with. */
  originalQuantity: number;
  /** Total cost basis for `originalQuantity` units, in the tracker's reporting currency. */
  costBasis: number;
  /** ISO-8601 purchase date. */
  date: string;
}

export interface RecordPurchaseInput {
  asset: string;
  quantity: number;
  costBasis: number;
  date: string;
}

export interface SellLotsInput {
  asset: string;
  quantity: number;
  /** Total proceeds received for `quantity` units. */
  proceeds: number;
  date: string;
  method?: CostBasisMethod;
}

export interface ConsumedLot {
  lotId: string;
  quantity: number;
  costBasis: number;
  purchaseDate: string;
}

export interface SaleResult {
  asset: string;
  quantitySold: number;
  proceeds: number;
  costBasis: number;
  realizedGain: number;
  consumedLots: ConsumedLot[];
  date: string;
}

export interface TaxLotTracker {
  lots: TaxLot[];
  sales: SaleResult[];
  defaultMethod: CostBasisMethod;
}

let lotCounter = 0;
function nextLotId(): string {
  lotCounter += 1;
  return `lot-${lotCounter}`;
}

export function createTaxLotTracker(defaultMethod: CostBasisMethod = "fifo"): TaxLotTracker {
  return { lots: [], sales: [], defaultMethod };
}

/** Open a new tax lot for a purchase. */
export function recordPurchase(tracker: TaxLotTracker, input: RecordPurchaseInput): SorokitResult<TaxLot> {
  if (!input.asset) return err(SorokitErrorCode.VALIDATION, "asset is required");
  if (!(input.quantity > 0)) return err(SorokitErrorCode.VALIDATION, "quantity must be positive");
  if (!(input.costBasis >= 0)) return err(SorokitErrorCode.VALIDATION, "costBasis must be non-negative");

  const lot: TaxLot = {
    id: nextLotId(),
    asset: input.asset,
    quantity: input.quantity,
    originalQuantity: input.quantity,
    costBasis: input.costBasis,
    date: input.date,
  };
  tracker.lots.push(lot);
  return ok(lot);
}

/** Apply a cost-basis adjustment (e.g. a correction or a corporate action) to an existing lot. */
export function adjustCostBasis(
  tracker: TaxLotTracker,
  lotId: string,
  newCostBasis: number,
): SorokitResult<TaxLot> {
  const lot = tracker.lots.find((candidate) => candidate.id === lotId);
  if (!lot) return err(SorokitErrorCode.VALIDATION, `No tax lot found with id "${lotId}"`);
  if (!(newCostBasis >= 0)) return err(SorokitErrorCode.VALIDATION, "newCostBasis must be non-negative");
  lot.costBasis = newCostBasis;
  return ok(lot);
}

function orderLotsForSale(lots: TaxLot[], method: CostBasisMethod): TaxLot[] {
  const sorted = [...lots];
  if (method === "fifo") {
    sorted.sort((a, b) => a.date.localeCompare(b.date));
  } else if (method === "lifo") {
    sorted.sort((a, b) => b.date.localeCompare(a.date));
  }
  return sorted;
}

/** Per-unit cost basis for a lot, derived from its original quantity. */
function unitCostBasis(lot: TaxLot): number {
  return lot.originalQuantity > 0 ? lot.costBasis / lot.originalQuantity : 0;
}

/**
 * Consume tax lots to cover a sale and compute the realized gain.
 *
 * `average` treats every open lot for the asset as a single pool: it consumes
 * proportionally across all of them using the pool's weighted-average unit
 * cost, rather than picking a purchase order.
 */
export function sellLots(tracker: TaxLotTracker, input: SellLotsInput): SorokitResult<SaleResult> {
  if (!input.asset) return err(SorokitErrorCode.VALIDATION, "asset is required");
  if (!(input.quantity > 0)) return err(SorokitErrorCode.VALIDATION, "quantity must be positive");
  if (!(input.proceeds >= 0)) return err(SorokitErrorCode.VALIDATION, "proceeds must be non-negative");

  const method = input.method ?? tracker.defaultMethod;
  const openLots = tracker.lots.filter((lot) => lot.asset === input.asset && lot.quantity > 0);
  const available = openLots.reduce((sum, lot) => sum + lot.quantity, 0);
  if (available < input.quantity) {
    return err(
      SorokitErrorCode.VALIDATION,
      `Insufficient open lots for "${input.asset}": requested ${input.quantity}, available ${available}`,
    );
  }

  const consumedLots: ConsumedLot[] = [];
  let remaining = input.quantity;
  let totalCostBasis = 0;

  if (method === "average") {
    const totalQuantity = available;
    const totalBasis = openLots.reduce((sum, lot) => sum + unitCostBasis(lot) * lot.quantity, 0);
    const averageUnitCost = totalQuantity > 0 ? totalBasis / totalQuantity : 0;
    for (const lot of openLots) {
      if (remaining <= 0) break;
      const take = Math.min(lot.quantity, remaining);
      const takeCostBasis = averageUnitCost * take;
      lot.quantity -= take;
      totalCostBasis += takeCostBasis;
      remaining -= take;
      consumedLots.push({ lotId: lot.id, quantity: take, costBasis: takeCostBasis, purchaseDate: lot.date });
    }
  } else {
    const ordered = orderLotsForSale(openLots, method);
    for (const lot of ordered) {
      if (remaining <= 0) break;
      const take = Math.min(lot.quantity, remaining);
      const takeCostBasis = unitCostBasis(lot) * take;
      lot.quantity -= take;
      totalCostBasis += takeCostBasis;
      remaining -= take;
      consumedLots.push({ lotId: lot.id, quantity: take, costBasis: takeCostBasis, purchaseDate: lot.date });
    }
  }

  const sale: SaleResult = {
    asset: input.asset,
    quantitySold: input.quantity,
    proceeds: input.proceeds,
    costBasis: totalCostBasis,
    realizedGain: input.proceeds - totalCostBasis,
    consumedLots,
    date: input.date,
  };
  tracker.sales.push(sale);
  return ok(sale);
}

export interface TaxReportSummary {
  asset?: string;
  totalProceeds: number;
  totalCostBasis: number;
  totalRealizedGain: number;
  saleCount: number;
  sales: SaleResult[];
}

/** Summarize recorded sales, optionally filtered to one asset. */
export function getTaxReportSummary(tracker: TaxLotTracker, asset?: string): TaxReportSummary {
  const sales = asset ? tracker.sales.filter((sale) => sale.asset === asset) : [...tracker.sales];
  return {
    ...(asset !== undefined ? { asset } : {}),
    totalProceeds: sales.reduce((sum, sale) => sum + sale.proceeds, 0),
    totalCostBasis: sales.reduce((sum, sale) => sum + sale.costBasis, 0),
    totalRealizedGain: sales.reduce((sum, sale) => sum + sale.realizedGain, 0),
    saleCount: sales.length,
    sales,
  };
}

function csvEscape(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** Render recorded sales as a tax-report string in the requested format. */
export function exportTaxReport(tracker: TaxLotTracker, format: "csv" | "json", asset?: string): string {
  const sales = asset ? tracker.sales.filter((sale) => sale.asset === asset) : tracker.sales;
  if (format === "json") {
    return JSON.stringify(sales, null, 2);
  }
  const header = "asset,date,quantitySold,proceeds,costBasis,realizedGain";
  const rows = sales.map((sale) =>
    [sale.asset, sale.date, sale.quantitySold, sale.proceeds, sale.costBasis, sale.realizedGain]
      .map((value) => csvEscape(String(value)))
      .join(","),
  );
  return [header, ...rows].join("\n");
}
