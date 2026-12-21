/**
 * Compliance Reporting Module (#1125)
 *
 * Provides transaction report generation, compliance summaries per entity,
 * and export to standardised regulatory formats (JSON, CSV).
 */

import { err, ok, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";

// ─── Types ────────────────────────────────────────────────────────────────────

export type ReportFormat = "json" | "csv";

export interface TransactionMetadata {
  /** Unique transaction hash / identifier. */
  readonly id: string;
  /** ISO-8601 timestamp of the transaction. */
  readonly timestamp: string;
  /** Stellar public key of the originating account. */
  readonly sourceAccount: string;
  /** Stellar public key of the destination account, if applicable. */
  readonly destinationAccount?: string;
  /** Asset code, e.g. "XLM" or "USDC:GA5ZSEJYB…". */
  readonly asset: string;
  /** Human-readable amount as a string to preserve precision. */
  readonly amount: string;
  /** Fee paid in stroops. */
  readonly fee: string;
  /** Broad operation category, e.g. "payment", "create_account". */
  readonly type: string;
  /** Ledger sequence number at which the transaction was included. */
  readonly ledger: number;
  /** Arbitrary compliance-relevant key/value metadata. */
  readonly metadata: Readonly<Record<string, unknown>>;
}

export interface TransactionReport {
  /** ISO-8601 generation timestamp. */
  readonly generatedAt: string;
  readonly dateRange: { readonly start: string; readonly end: string };
  readonly totalTransactions: number;
  /** Sum of all fees in stroops. */
  readonly totalFees: string;
  readonly transactionsByType: Readonly<Record<string, number>>;
  readonly transactions: readonly TransactionMetadata[];
}

export interface ComplianceSummary {
  /** ISO-8601 generation timestamp. */
  readonly generatedAt: string;
  readonly entity: string;
  readonly dateRange: { readonly start: string; readonly end: string };
  readonly transactionCount: number;
  readonly totalVolume: Readonly<Record<string, string>>;
  readonly uniqueCounterparties: readonly string[];
  readonly flags: readonly string[];
  readonly transactions: readonly TransactionMetadata[];
}

export interface GenerateTransactionReportOptions {
  startDate?: string | Date | number;
  endDate?: string | Date | number;
  format?: ReportFormat;
}

export interface GenerateComplianceSummaryOptions {
  startDate?: string | Date | number;
  endDate?: string | Date | number;
}

export interface ExportReportOptions {
  format: ReportFormat;
}

// ─── Internal helpers ─────────────────────────────────────────────────────────

function parseDate(
  value: string | Date | number | undefined,
): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isNaN(t) ? NaN : t;
  }
  if (typeof value === "number") return Number.isNaN(value) ? NaN : value;
  const trimmed = (value as string).trim();
  if (!trimmed) return NaN;
  if (/^-?\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isNaN(n) ? NaN : n;
  }
  const p = Date.parse(trimmed);
  return Number.isNaN(p) ? NaN : p;
}

function validateDateRange(
  startDate: string | Date | number | undefined,
  endDate: string | Date | number | undefined,
): SorokitResult<{ startMs: number | undefined; endMs: number | undefined }> {
  const startMs = parseDate(startDate);
  const endMs = parseDate(endDate);

  if (
    (startMs !== undefined && Number.isNaN(startMs)) ||
    (endMs !== undefined && Number.isNaN(endMs))
  ) {
    return err(SorokitErrorCode.INVALID_CONFIG, "Invalid date range: unparseable date value");
  }

  if (
    startMs !== undefined &&
    endMs !== undefined &&
    startMs > endMs
  ) {
    return err(SorokitErrorCode.INVALID_CONFIG, "Invalid date range: start must not be after end");
  }

  return ok({ startMs, endMs });
}

function filterByDateRange(
  txns: readonly TransactionMetadata[],
  startMs: number | undefined,
  endMs: number | undefined,
): readonly TransactionMetadata[] {
  return txns.filter((tx) => {
    const ts = Date.parse(tx.timestamp);
    if (startMs !== undefined && ts < startMs) return false;
    if (endMs !== undefined && ts > endMs) return false;
    return true;
  });
}

function bigIntAdd(a: string, b: string): string {
  // Both values may contain decimals; keep arithmetic in bigint by working
  // with the integer part only (fees are always whole stroops).
  const aVal = BigInt(a.includes(".") ? a.split(".")[0]! : a);
  const bVal = BigInt(b.includes(".") ? b.split(".")[0]! : b);
  return String(aVal + bVal);
}

// ─── ComplianceReporter ───────────────────────────────────────────────────────

export interface ComplianceReporter {
  /**
   * Register a transaction with the reporter so it can appear in future
   * reports and summaries.
   */
  addTransaction(tx: TransactionMetadata): SorokitResult<void>;

  /**
   * Generate a full transaction report, optionally filtered by date range.
   * The report includes per-type breakdowns and total fees.
   */
  generateTransactionReport(
    options?: GenerateTransactionReportOptions,
  ): SorokitResult<TransactionReport>;

  /**
   * Generate a compliance summary for a specific entity (account / actor).
   * The summary captures volume per asset, unique counterparties, and
   * basic flags (e.g. round-number transactions that might warrant review).
   */
  generateComplianceSummary(
    entity: string,
    options?: GenerateComplianceSummaryOptions,
  ): SorokitResult<ComplianceSummary>;

  /**
   * Export a `TransactionReport` to the requested format.
   * Supported formats: `"json"` and `"csv"`.
   */
  exportReport(
    report: TransactionReport,
    options: ExportReportOptions,
  ): SorokitResult<string>;

  /** Return all stored transactions. */
  getTransactions(): readonly TransactionMetadata[];

  /** Remove all stored transactions (useful in tests). */
  clear(): void;
}

/**
 * Create a new, isolated `ComplianceReporter` instance.
 *
 * ```ts
 * const reporter = createComplianceReporter();
 * reporter.addTransaction({ id: "hash1", ... });
 * const report = reporter.generateTransactionReport({ startDate: "2024-01-01" });
 * ```
 */
export function createComplianceReporter(): ComplianceReporter {
  const transactions: TransactionMetadata[] = [];

  function addTransaction(
    tx: TransactionMetadata,
  ): SorokitResult<void> {
    if (!tx.id.trim()) {
      return err(SorokitErrorCode.INVALID_CONFIG, "Transaction id is required");
    }
    if (!tx.sourceAccount.trim()) {
      return err(SorokitErrorCode.INVALID_CONFIG, "Transaction sourceAccount is required");
    }
    const ts = Date.parse(tx.timestamp);
    if (Number.isNaN(ts)) {
      return err(SorokitErrorCode.INVALID_CONFIG, "Transaction timestamp is not a valid ISO-8601 date");
    }
    transactions.push(Object.freeze({ ...tx, metadata: Object.freeze({ ...tx.metadata }) }));
    return ok(undefined);
  }

  function generateTransactionReport(
    options: GenerateTransactionReportOptions = {},
  ): SorokitResult<TransactionReport> {
    const rangeResult = validateDateRange(options.startDate, options.endDate);
    if (rangeResult.status === "error") return rangeResult;

    const { startMs, endMs } = rangeResult.data;
    const filtered = filterByDateRange(transactions, startMs, endMs);

    const transactionsByType: Record<string, number> = {};
    let totalFees = "0";
    for (const tx of filtered) {
      transactionsByType[tx.type] = (transactionsByType[tx.type] ?? 0) + 1;
      try {
        totalFees = bigIntAdd(totalFees, tx.fee);
      } catch {
        // non-integer fee — skip accumulation for that entry
      }
    }

    const report: TransactionReport = Object.freeze({
      generatedAt: new Date().toISOString(),
      dateRange: Object.freeze({
        start: startMs !== undefined ? new Date(startMs).toISOString() : "",
        end: endMs !== undefined ? new Date(endMs).toISOString() : "",
      }),
      totalTransactions: filtered.length,
      totalFees,
      transactionsByType: Object.freeze(transactionsByType),
      transactions: Object.freeze([...filtered]),
    });

    return ok(report);
  }

  function generateComplianceSummary(
    entity: string,
    options: GenerateComplianceSummaryOptions = {},
  ): SorokitResult<ComplianceSummary> {
    if (!entity.trim()) {
      return err(SorokitErrorCode.INVALID_CONFIG, "entity is required");
    }

    const rangeResult = validateDateRange(options.startDate, options.endDate);
    if (rangeResult.status === "error") return rangeResult;

    const { startMs, endMs } = rangeResult.data;

    // Filter to transactions belonging to this entity (source or destination).
    const entityTxns = transactions.filter(
      (tx) =>
        tx.sourceAccount === entity || tx.destinationAccount === entity,
    );
    const filtered = filterByDateRange(entityTxns, startMs, endMs);

    // Accumulate volume per asset (sum amounts as strings via BigInt where
    // the amount is an integer; fall back to float addition otherwise).
    const volumeMap: Record<string, number> = {};
    for (const tx of filtered) {
      const prev = volumeMap[tx.asset] ?? 0;
      const amount = parseFloat(tx.amount);
      volumeMap[tx.asset] = prev + (Number.isNaN(amount) ? 0 : amount);
    }
    const totalVolume: Record<string, string> = {};
    for (const [asset, vol] of Object.entries(volumeMap)) {
      totalVolume[asset] = String(vol);
    }

    // Collect counterparties from the entity's perspective.
    const counterparties = new Set<string>();
    for (const tx of filtered) {
      if (tx.sourceAccount === entity && tx.destinationAccount) {
        counterparties.add(tx.destinationAccount);
      } else if (tx.destinationAccount === entity) {
        counterparties.add(tx.sourceAccount);
      }
    }

    // Simple flag: round-number transaction amounts may warrant review.
    const flags: string[] = [];
    const roundAmounts = filtered.filter((tx) => {
      const n = parseFloat(tx.amount);
      return !Number.isNaN(n) && n > 0 && n % 1 === 0 && n >= 10_000;
    });
    if (roundAmounts.length > 0) {
      flags.push("ROUND_NUMBER_TRANSACTIONS");
    }
    if (filtered.length >= 100) {
      flags.push("HIGH_TRANSACTION_VOLUME");
    }

    const summary: ComplianceSummary = Object.freeze({
      generatedAt: new Date().toISOString(),
      entity,
      dateRange: Object.freeze({
        start: startMs !== undefined ? new Date(startMs).toISOString() : "",
        end: endMs !== undefined ? new Date(endMs).toISOString() : "",
      }),
      transactionCount: filtered.length,
      totalVolume: Object.freeze(totalVolume),
      uniqueCounterparties: Object.freeze([...counterparties].sort()),
      flags: Object.freeze(flags),
      transactions: Object.freeze([...filtered]),
    });

    return ok(summary);
  }

  function exportReport(
    report: TransactionReport,
    options: ExportReportOptions,
  ): SorokitResult<string> {
    if (options.format === "json") {
      return ok(
        JSON.stringify(
          {
            generatedAt: report.generatedAt,
            dateRange: report.dateRange,
            totalTransactions: report.totalTransactions,
            totalFees: report.totalFees,
            transactionsByType: report.transactionsByType,
            transactions: report.transactions,
          },
          null,
          2,
        ),
      );
    }

    if (options.format === "csv") {
      const csvEscape = (val: unknown): string => {
        const s = val === undefined || val === null ? "" : String(val);
        // RFC 4180: wrap in quotes if the value contains a comma, double-quote, or newline.
        if (s.includes('"') || s.includes(",") || s.includes("\n") || s.includes("\r")) {
          return `"${s.replace(/"/g, '""')}"`;
        }
        return s;
      };

      const headers = [
        "ID",
        "Timestamp",
        "Type",
        "SourceAccount",
        "DestinationAccount",
        "Asset",
        "Amount",
        "Fee",
        "Ledger",
      ];

      const rows = report.transactions.map((tx) =>
        [
          tx.id,
          tx.timestamp,
          tx.type,
          tx.sourceAccount,
          tx.destinationAccount ?? "",
          tx.asset,
          tx.amount,
          tx.fee,
          tx.ledger,
        ]
          .map(csvEscape)
          .join(","),
      );

      return ok([headers.join(","), ...rows].join("\r\n"));
    }

    return err(
      SorokitErrorCode.INVALID_CONFIG,
      `Unsupported export format: "${options.format as string}". Supported formats are "json" and "csv".`,
    );
  }

  return {
    addTransaction,
    generateTransactionReport,
    generateComplianceSummary,
    exportReport,
    getTransactions() {
      return Object.freeze([...transactions]);
    },
    clear() {
      transactions.length = 0;
    },
  };
}

// ─── Default singleton instance ───────────────────────────────────────────────

const _defaultReporter = createComplianceReporter();

export const addTransaction = _defaultReporter.addTransaction.bind(_defaultReporter);
export const generateTransactionReport = _defaultReporter.generateTransactionReport.bind(_defaultReporter);
export const generateComplianceSummary = _defaultReporter.generateComplianceSummary.bind(_defaultReporter);
export const exportReport = _defaultReporter.exportReport.bind(_defaultReporter);
export const getTransactions = _defaultReporter.getTransactions.bind(_defaultReporter);
export const clearReporter = _defaultReporter.clear.bind(_defaultReporter);
