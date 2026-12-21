/**
 * Tests for the Compliance Reporting Module (#1125)
 *
 * Covers:
 *  - addTransaction validation
 *  - generateTransactionReport (date range filtering, fee totals, type breakdown)
 *  - generateComplianceSummary (per-entity, volume per asset, counterparties, flags)
 *  - exportReport (JSON and CSV formats)
 *  - barrel re-exports from compliance/index
 */

import { describe, it, expect, beforeEach } from "vitest";
import {
  createComplianceReporter,
  clearReporter,
  addTransaction,
  generateTransactionReport,
  generateComplianceSummary,
  exportReport,
  getTransactions,
} from "../compliance/reporting";
import type { TransactionMetadata, ReportFormat } from "../compliance/reporting";
import { SorokitErrorCode } from "../shared/response";

// ─── Shared fixtures ───────────────────────────────────────────────────────────

const ALICE = "GALICE000000000000000000000000000000000000000000000000000";
const BOB = "GBOB0000000000000000000000000000000000000000000000000000000";
const CHARLIE = "GCHARLIE00000000000000000000000000000000000000000000000000";

function makeTx(
  overrides: Partial<TransactionMetadata> & { id: string },
): TransactionMetadata {
  return {
    id: overrides.id,
    timestamp: overrides.timestamp ?? "2025-06-01T10:00:00.000Z",
    sourceAccount: overrides.sourceAccount ?? ALICE,
    destinationAccount: overrides.destinationAccount,
    asset: overrides.asset ?? "XLM",
    amount: overrides.amount ?? "100",
    fee: overrides.fee ?? "100",
    type: overrides.type ?? "payment",
    ledger: overrides.ledger ?? 1000,
    metadata: overrides.metadata ?? {},
  };
}

// ─── createComplianceReporter ─────────────────────────────────────────────────

describe("createComplianceReporter", () => {
  it("creates an isolated reporter with an empty transaction list", () => {
    const reporter = createComplianceReporter();
    expect(reporter.getTransactions()).toHaveLength(0);
  });

  describe("addTransaction", () => {
    it("accepts a valid transaction and stores it", () => {
      const reporter = createComplianceReporter();
      const result = reporter.addTransaction(makeTx({ id: "tx1" }));
      expect(result.status).toBe("ok");
      expect(reporter.getTransactions()).toHaveLength(1);
    });

    it("rejects a transaction with an empty id", () => {
      const reporter = createComplianceReporter();
      const result = reporter.addTransaction(makeTx({ id: "   " }));
      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.error.code).toBe(SorokitErrorCode.INVALID_CONFIG);
        expect(result.error.message).toContain("id");
      }
    });

    it("rejects a transaction with an empty sourceAccount", () => {
      const reporter = createComplianceReporter();
      const result = reporter.addTransaction(
        makeTx({ id: "tx1", sourceAccount: "  " }),
      );
      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.error.code).toBe(SorokitErrorCode.INVALID_CONFIG);
        expect(result.error.message).toContain("sourceAccount");
      }
    });

    it("rejects a transaction with an invalid timestamp", () => {
      const reporter = createComplianceReporter();
      const result = reporter.addTransaction(
        makeTx({ id: "tx1", timestamp: "not-a-date" }),
      );
      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.error.code).toBe(SorokitErrorCode.INVALID_CONFIG);
        expect(result.error.message).toContain("timestamp");
      }
    });

    it("stores metadata as a frozen snapshot", () => {
      const reporter = createComplianceReporter();
      const meta = { riskScore: 42 };
      reporter.addTransaction(makeTx({ id: "tx1", metadata: meta }));
      meta.riskScore = 999; // mutate original
      const stored = reporter.getTransactions()[0];
      expect(stored?.metadata).toEqual({ riskScore: 42 });
    });
  });

  // ─── generateTransactionReport ───────────────────────────────────────────────

  describe("generateTransactionReport", () => {
    function setupReporter() {
      const reporter = createComplianceReporter();
      reporter.addTransaction(
        makeTx({ id: "t1", timestamp: "2025-01-10T10:00:00Z", type: "payment", fee: "100", amount: "50" }),
      );
      reporter.addTransaction(
        makeTx({ id: "t2", timestamp: "2025-02-15T12:00:00Z", type: "payment", fee: "200", amount: "200" }),
      );
      reporter.addTransaction(
        makeTx({
          id: "t3",
          timestamp: "2025-03-20T14:00:00Z",
          type: "create_account",
          fee: "100",
          amount: "1000",
        }),
      );
      return reporter;
    }

    it("returns all transactions when no date range is supplied", () => {
      const reporter = setupReporter();
      const result = reporter.generateTransactionReport();
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data.totalTransactions).toBe(3);
        expect(result.data.totalFees).toBe("400");
      }
    });

    it("filters transactions by ISO string date range", () => {
      const reporter = setupReporter();
      const result = reporter.generateTransactionReport({
        startDate: "2025-01-01T00:00:00Z",
        endDate: "2025-02-28T23:59:59Z",
      });
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data.totalTransactions).toBe(2);
        expect(result.data.totalFees).toBe("300");
      }
    });

    it("filters transactions by Date object date range", () => {
      const reporter = setupReporter();
      const result = reporter.generateTransactionReport({
        startDate: new Date("2025-03-01T00:00:00Z"),
        endDate: new Date("2025-12-31T23:59:59Z"),
      });
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data.totalTransactions).toBe(1);
        expect(result.data.transactions[0]?.id).toBe("t3");
      }
    });

    it("filters transactions by numeric epoch timestamps", () => {
      const reporter = setupReporter();
      const startMs = new Date("2025-02-01T00:00:00Z").getTime();
      const endMs = new Date("2025-02-28T23:59:59Z").getTime();
      const result = reporter.generateTransactionReport({ startDate: startMs, endDate: endMs });
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data.totalTransactions).toBe(1);
        expect(result.data.transactions[0]?.id).toBe("t2");
      }
    });

    it("produces correct transactionsByType breakdown", () => {
      const reporter = setupReporter();
      const result = reporter.generateTransactionReport();
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data.transactionsByType).toMatchObject({
          payment: 2,
          create_account: 1,
        });
      }
    });

    it("returns error when startDate is after endDate", () => {
      const reporter = setupReporter();
      const result = reporter.generateTransactionReport({
        startDate: "2025-12-01",
        endDate: "2025-01-01",
      });
      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.error.code).toBe(SorokitErrorCode.INVALID_CONFIG);
      }
    });

    it("returns error for an invalid date string", () => {
      const reporter = setupReporter();
      const result = reporter.generateTransactionReport({ startDate: "not-a-date" });
      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.error.code).toBe(SorokitErrorCode.INVALID_CONFIG);
      }
    });

    it("returns empty transactions list when range matches nothing", () => {
      const reporter = setupReporter();
      const result = reporter.generateTransactionReport({
        startDate: "2000-01-01",
        endDate: "2000-12-31",
      });
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data.totalTransactions).toBe(0);
        expect(result.data.transactions).toHaveLength(0);
        expect(result.data.totalFees).toBe("0");
      }
    });

    it("populates generatedAt and dateRange in the report", () => {
      const reporter = setupReporter();
      const result = reporter.generateTransactionReport({
        startDate: "2025-01-01",
        endDate: "2025-06-30",
      });
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
        expect(result.data.dateRange.start).toMatch(/^\d{4}-\d{2}-\d{2}T/);
        expect(result.data.dateRange.end).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      }
    });

    it("returns reports with open-ended startDate only", () => {
      const reporter = setupReporter();
      const result = reporter.generateTransactionReport({
        startDate: "2025-03-01",
      });
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data.totalTransactions).toBe(1);
        expect(result.data.transactions[0]?.type).toBe("create_account");
      }
    });

    it("returns reports with open-ended endDate only", () => {
      const reporter = setupReporter();
      const result = reporter.generateTransactionReport({
        endDate: "2025-01-31",
      });
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data.totalTransactions).toBe(1);
        expect(result.data.transactions[0]?.id).toBe("t1");
      }
    });
  });

  // ─── generateComplianceSummary ────────────────────────────────────────────────

  describe("generateComplianceSummary", () => {
    function setupReporter() {
      const reporter = createComplianceReporter();
      // Alice sends to Bob
      reporter.addTransaction(
        makeTx({
          id: "s1",
          timestamp: "2025-01-10T10:00:00Z",
          sourceAccount: ALICE,
          destinationAccount: BOB,
          asset: "XLM",
          amount: "100",
          fee: "100",
        }),
      );
      // Bob sends to Alice
      reporter.addTransaction(
        makeTx({
          id: "s2",
          timestamp: "2025-02-15T12:00:00Z",
          sourceAccount: BOB,
          destinationAccount: ALICE,
          asset: "USDC",
          amount: "50",
          fee: "100",
        }),
      );
      // Alice sends to Charlie — large round amount
      reporter.addTransaction(
        makeTx({
          id: "s3",
          timestamp: "2025-03-20T14:00:00Z",
          sourceAccount: ALICE,
          destinationAccount: CHARLIE,
          asset: "XLM",
          amount: "10000",
          fee: "200",
        }),
      );
      return reporter;
    }

    it("generates a summary for alice with correct transaction count", () => {
      const reporter = setupReporter();
      const result = reporter.generateComplianceSummary(ALICE);
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data.transactionCount).toBe(3);
        expect(result.data.entity).toBe(ALICE);
      }
    });

    it("computes per-asset volume for alice", () => {
      const reporter = setupReporter();
      const result = reporter.generateComplianceSummary(ALICE);
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        // XLM: 100 + 10000 = 10100, USDC: 50
        expect(parseFloat(result.data.totalVolume["XLM"] ?? "0")).toBeCloseTo(10100);
        expect(parseFloat(result.data.totalVolume["USDC"] ?? "0")).toBeCloseTo(50);
      }
    });

    it("collects unique counterparties for alice", () => {
      const reporter = setupReporter();
      const result = reporter.generateComplianceSummary(ALICE);
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data.uniqueCounterparties).toContain(BOB);
        expect(result.data.uniqueCounterparties).toContain(CHARLIE);
        expect(result.data.uniqueCounterparties).toHaveLength(2);
      }
    });

    it("flags ROUND_NUMBER_TRANSACTIONS when a large round amount is present", () => {
      const reporter = setupReporter();
      const result = reporter.generateComplianceSummary(ALICE);
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data.flags).toContain("ROUND_NUMBER_TRANSACTIONS");
      }
    });

    it("does not flag ROUND_NUMBER_TRANSACTIONS for bob (no large round amounts)", () => {
      const reporter = setupReporter();
      const result = reporter.generateComplianceSummary(BOB);
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data.flags).not.toContain("ROUND_NUMBER_TRANSACTIONS");
      }
    });

    it("respects date range filter in summary", () => {
      const reporter = setupReporter();
      const result = reporter.generateComplianceSummary(ALICE, {
        startDate: "2025-01-01",
        endDate: "2025-01-31",
      });
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data.transactionCount).toBe(1);
        expect(result.data.transactions[0]?.id).toBe("s1");
      }
    });

    it("returns error when entity is empty", () => {
      const reporter = setupReporter();
      const result = reporter.generateComplianceSummary("   ");
      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.error.code).toBe(SorokitErrorCode.INVALID_CONFIG);
        expect(result.error.message).toContain("entity");
      }
    });

    it("returns error when date range is invalid", () => {
      const reporter = setupReporter();
      const result = reporter.generateComplianceSummary(ALICE, {
        startDate: "2025-12-31",
        endDate: "2025-01-01",
      });
      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.error.code).toBe(SorokitErrorCode.INVALID_CONFIG);
      }
    });

    it("returns empty summary when entity has no transactions", () => {
      const reporter = setupReporter();
      const result = reporter.generateComplianceSummary("GNOBODY0000000");
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data.transactionCount).toBe(0);
        expect(result.data.uniqueCounterparties).toHaveLength(0);
        expect(result.data.flags).toHaveLength(0);
      }
    });

    it("flags HIGH_TRANSACTION_VOLUME when entity has 100+ transactions", () => {
      const reporter = createComplianceReporter();
      for (let i = 0; i < 100; i++) {
        reporter.addTransaction(
          makeTx({
            id: `bulk-${i}`,
            sourceAccount: ALICE,
            destinationAccount: BOB,
            timestamp: `2025-01-${String((i % 28) + 1).padStart(2, "0")}T10:00:00Z`,
            amount: "1",
          }),
        );
      }
      const result = reporter.generateComplianceSummary(ALICE);
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data.flags).toContain("HIGH_TRANSACTION_VOLUME");
      }
    });
  });

  // ─── exportReport ─────────────────────────────────────────────────────────────

  describe("exportReport", () => {
    function buildReport() {
      const reporter = createComplianceReporter();
      reporter.addTransaction(
        makeTx({
          id: "e1",
          timestamp: "2025-04-01T08:00:00Z",
          sourceAccount: ALICE,
          destinationAccount: BOB,
          asset: "XLM",
          amount: "250",
          fee: "100",
          type: "payment",
          ledger: 2000,
        }),
      );
      reporter.addTransaction(
        makeTx({
          id: "e2",
          timestamp: "2025-04-15T09:30:00Z",
          sourceAccount: BOB,
          destinationAccount: ALICE,
          asset: "USDC",
          amount: "75.5",
          fee: "150",
          type: "payment",
          ledger: 2010,
        }),
      );
      const report = reporter.generateTransactionReport();
      if (report.status !== "ok") throw new Error("setup failed");
      return { reporter, report: report.data };
    }

    it("exports a valid JSON string", () => {
      const { reporter, report } = buildReport();
      const result = reporter.exportReport(report, { format: "json" });
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        const parsed = JSON.parse(result.data) as Record<string, unknown>;
        expect(parsed["totalTransactions"]).toBe(2);
        expect(Array.isArray(parsed["transactions"])).toBe(true);
      }
    });

    it("JSON export includes all required fields", () => {
      const { reporter, report } = buildReport();
      const result = reporter.exportReport(report, { format: "json" });
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        const parsed = JSON.parse(result.data) as Record<string, unknown>;
        expect(parsed).toHaveProperty("generatedAt");
        expect(parsed).toHaveProperty("dateRange");
        expect(parsed).toHaveProperty("totalFees");
        expect(parsed).toHaveProperty("transactionsByType");
        expect(parsed).toHaveProperty("transactions");
      }
    });

    it("exports a valid CSV string with correct headers", () => {
      const { reporter, report } = buildReport();
      const result = reporter.exportReport(report, { format: "csv" });
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        const lines = result.data.split("\r\n");
        expect(lines[0]).toBe(
          "ID,Timestamp,Type,SourceAccount,DestinationAccount,Asset,Amount,Fee,Ledger",
        );
        expect(lines).toHaveLength(3); // header + 2 data rows
      }
    });

    it("CSV rows contain correct values", () => {
      const { reporter, report } = buildReport();
      const result = reporter.exportReport(report, { format: "csv" });
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        const lines = result.data.split("\r\n");
        const firstRow = lines[1]!;
        expect(firstRow).toContain("e1");
        expect(firstRow).toContain("250");
        expect(firstRow).toContain("XLM");
      }
    });

    it("CSV escapes values containing commas", () => {
      const reporter = createComplianceReporter();
      reporter.addTransaction(
        makeTx({
          id: "csv-escape",
          asset: "USDC,special",
          timestamp: "2025-05-01T10:00:00Z",
        }),
      );
      const rpt = reporter.generateTransactionReport();
      if (rpt.status !== "ok") throw new Error("setup failed");
      const result = reporter.exportReport(rpt.data, { format: "csv" });
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data).toContain('"USDC,special"');
      }
    });

    it("CSV escapes values containing double-quotes", () => {
      const reporter = createComplianceReporter();
      reporter.addTransaction(
        makeTx({
          id: 'q"id',
          timestamp: "2025-05-01T10:00:00Z",
        }),
      );
      const rpt = reporter.generateTransactionReport();
      if (rpt.status !== "ok") throw new Error("setup failed");
      const result = reporter.exportReport(rpt.data, { format: "csv" });
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        // RFC 4180: double-quote is escaped as ""
        expect(result.data).toContain('"q""id"');
      }
    });

    it("returns error for an unsupported format", () => {
      const { reporter, report } = buildReport();
      const result = reporter.exportReport(report, { format: "xml" as ReportFormat });
      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.error.code).toBe(SorokitErrorCode.INVALID_CONFIG);
        expect(result.error.message).toContain("xml");
      }
    });
  });

  // ─── clear ────────────────────────────────────────────────────────────────────

  describe("clear", () => {
    it("removes all stored transactions", () => {
      const reporter = createComplianceReporter();
      reporter.addTransaction(makeTx({ id: "tx1" }));
      reporter.addTransaction(makeTx({ id: "tx2" }));
      expect(reporter.getTransactions()).toHaveLength(2);
      reporter.clear();
      expect(reporter.getTransactions()).toHaveLength(0);
    });

    it("allows adding new transactions after a clear", () => {
      const reporter = createComplianceReporter();
      reporter.addTransaction(makeTx({ id: "tx1" }));
      reporter.clear();
      const result = reporter.addTransaction(makeTx({ id: "tx2" }));
      expect(result.status).toBe("ok");
      expect(reporter.getTransactions()).toHaveLength(1);
    });
  });
});

// ─── Default singleton exports ────────────────────────────────────────────────

describe("default singleton compliance reporter", () => {
  beforeEach(() => {
    clearReporter();
  });

  it("addTransaction and getTransactions round-trip", () => {
    const result = addTransaction(makeTx({ id: "singleton-1" }));
    expect(result.status).toBe("ok");
    expect(getTransactions()).toHaveLength(1);
  });

  it("generateTransactionReport uses singleton storage", () => {
    addTransaction(makeTx({ id: "s1", type: "payment" }));
    addTransaction(makeTx({ id: "s2", type: "contract_call" }));
    const result = generateTransactionReport();
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.data.totalTransactions).toBe(2);
    }
  });

  it("generateComplianceSummary uses singleton storage", () => {
    addTransaction(
      makeTx({ id: "s3", sourceAccount: ALICE, destinationAccount: BOB }),
    );
    const result = generateComplianceSummary(ALICE);
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.data.transactionCount).toBe(1);
    }
  });

  it("exportReport produces JSON from singleton report", () => {
    addTransaction(makeTx({ id: "s4" }));
    const rpt = generateTransactionReport();
    if (rpt.status !== "ok") throw new Error("unexpected error");
    const exported = exportReport(rpt.data, { format: "json" });
    expect(exported.status).toBe("ok");
    if (exported.status === "ok") {
      const parsed = JSON.parse(exported.data) as Record<string, unknown>;
      expect(parsed["totalTransactions"]).toBe(1);
    }
  });

  it("clearReporter empties singleton storage", () => {
    addTransaction(makeTx({ id: "s5" }));
    expect(getTransactions()).toHaveLength(1);
    clearReporter();
    expect(getTransactions()).toHaveLength(0);
  });
});

// ─── Barrel re-exports ────────────────────────────────────────────────────────

describe("compliance/index barrel re-exports for reporting", () => {
  it("exports all public reporting APIs", async () => {
    const compliance = await import("../compliance");
    expect(typeof compliance.createComplianceReporter).toBe("function");
    expect(typeof compliance.addTransaction).toBe("function");
    expect(typeof compliance.generateTransactionReport).toBe("function");
    expect(typeof compliance.generateComplianceSummary).toBe("function");
    expect(typeof compliance.exportReport).toBe("function");
    expect(typeof compliance.getTransactions).toBe("function");
    expect(typeof compliance.clearReporter).toBe("function");
  });
});
