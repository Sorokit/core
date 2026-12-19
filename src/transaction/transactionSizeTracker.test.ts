import { describe, expect, it, vi } from "vitest";
import {
  MAX_OPERATIONS,
  RECOMMENDED_MAX_OPERATIONS,
  RECOMMENDED_MAX_BYTES,
  MAX_XDR_BYTES,
  XDR_WARNING_BYTES,
  TransactionSizeTracker,
  assessTransactionXdrSize,
} from "./transactionSizeTracker";

function makeLogger() {
  return { warn: vi.fn() };
}

describe("TransactionSizeTracker (#858)", () => {
  it("tracks operation count as operations are added", () => {
    const tracker = new TransactionSizeTracker();
    expect(tracker.snapshot().operationCount).toBe(0);

    tracker.addOperation("payment", { amount: "100" });
    tracker.addOperation("payment", { amount: "200" });

    expect(tracker.snapshot().operationCount).toBe(2);
  });

  it("increases the estimated byte size as operations with larger payloads are added", () => {
    const tracker = new TransactionSizeTracker();
    const before = tracker.snapshot().estimatedBytes;

    const after = tracker.addOperation("manageData", {
      name: "a-fairly-long-data-entry-name",
      value: "x".repeat(200),
    });

    expect(after.estimatedBytes).toBeGreaterThan(before);
  });

  it("warns once the recommended operation count is exceeded, logging via the configured logger", () => {
    const logger = makeLogger();
    const tracker = new TransactionSizeTracker({ logger, recommendedMaxOperations: 3 });

    tracker.addOperation("payment");
    tracker.addOperation("payment");
    const atLimit = tracker.addOperation("payment");
    expect(atLimit.warnings).toHaveLength(0);
    expect(logger.warn).not.toHaveBeenCalled();

    const overLimit = tracker.addOperation("payment");
    expect(overLimit.warnings.some((w) => w.code === "OPERATION_COUNT_ABOVE_RECOMMENDED")).toBe(true);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("warns when the protocol hard limit of operations is exceeded, with a distinct warning code", () => {
    const logger = makeLogger();
    const tracker = new TransactionSizeTracker({ logger, recommendedMaxOperations: MAX_OPERATIONS });

    let last;
    for (let i = 0; i < MAX_OPERATIONS + 1; i += 1) {
      last = tracker.addOperation("payment");
    }

    expect(last?.operationCount).toBe(MAX_OPERATIONS + 1);
    expect(last?.warnings.some((w) => w.code === "OPERATION_COUNT_EXCEEDS_LIMIT")).toBe(true);
  });

  it("warns when the estimated size crosses the recommended byte threshold", () => {
    const logger = makeLogger();
    const tracker = new TransactionSizeTracker({ logger, recommendedMaxBytes: 500, maxBytes: 2000 });

    const first = tracker.addOperation("manageData", { value: "x".repeat(100) });
    expect(first.warnings).toHaveLength(0);

    const second = tracker.addOperation("manageData", { value: "x".repeat(600) });
    const warning = second.warnings.find((w) => w.code === "ESTIMATED_SIZE_ABOVE_RECOMMENDED");
    expect(warning).toBeDefined();
    expect(warning?.actualBytes).toBeGreaterThan(500);
    expect(warning?.limitBytes).toBe(2000);
    expect(warning?.percentOfBudget).toBeGreaterThan(0);
    expect(warning?.message).toContain("bytes");
    expect(warning?.message).toContain("limit 2000 bytes");
    expect(warning?.message).toContain("% of budget");
    expect(warning?.message).toContain("Optimization tips");
  });

  it("does not repeat the same warning code once it has already fired", () => {
    const logger = makeLogger();
    const tracker = new TransactionSizeTracker({ logger, recommendedMaxOperations: 1 });

    tracker.addOperation("payment");
    tracker.addOperation("payment");
    tracker.addOperation("payment");

    // The warning code is present every time the condition still holds, but
    // the underlying logger should only have been called once per code.
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("reset() clears both the operation count and any previously emitted warning state", () => {
    const logger = makeLogger();
    const tracker = new TransactionSizeTracker({ logger, recommendedMaxOperations: 1 });

    tracker.addOperation("payment");
    tracker.addOperation("payment");
    expect(logger.warn).toHaveBeenCalledTimes(1);

    tracker.reset();
    expect(tracker.snapshot().operationCount).toBe(0);

    tracker.addOperation("payment");
    tracker.addOperation("payment");
    // The warning fires again after reset, since warnedCodes was cleared too.
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it("uses console.warn by default when no logger is passed", () => {
    const consoleSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const tracker = new TransactionSizeTracker({ recommendedMaxOperations: 1 });
      tracker.addOperation("payment");
      tracker.addOperation("payment");
      expect(consoleSpy).toHaveBeenCalledTimes(1);
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it("exposes the documented default thresholds", () => {
    expect(MAX_OPERATIONS).toBe(100);
    expect(RECOMMENDED_MAX_OPERATIONS).toBeLessThan(MAX_OPERATIONS);
    expect(RECOMMENDED_MAX_BYTES).toBe(XDR_WARNING_BYTES);
    expect(XDR_WARNING_BYTES).toBe(50 * 1024);
    expect(MAX_XDR_BYTES).toBe(100 * 1024);
  });

  it("emits an over-limit size warning with actual/limit/percent and optimization tips", () => {
    const logger = makeLogger();
    const tracker = new TransactionSizeTracker({ logger, recommendedMaxBytes: 200, maxBytes: 400 });

    const snap = tracker.addOperation("manageData", { value: "x".repeat(500) });
    const warning = snap.warnings.find((w) => w.code === "ESTIMATED_SIZE_EXCEEDS_LIMIT");
    expect(warning).toBeDefined();
    expect(warning?.actualBytes).toBeGreaterThan(400);
    expect(warning?.limitBytes).toBe(400);
    expect(warning?.percentOfBudget).toBeGreaterThan(100);
    expect(warning?.message).toContain("104,000 bytes");
    expect(warning?.message).toContain("hash memo");
  });

  it("assessTransactionXdrSize reports actual size, limit, percent and tips", () => {
    const small = assessTransactionXdrSize("AAAA", { limitBytes: 100, warningBytes: 50 });
    expect(small.actualBytes).toBe(4);
    expect(small.limitBytes).toBe(100);
    expect(small.percentOfBudget).toBe(4);
    expect(small.overWarning).toBe(false);
    expect(small.overLimit).toBe(false);
    expect(small.message).toContain("Within budget");

    const big = assessTransactionXdrSize("x".repeat(120), { limitBytes: 100, warningBytes: 50, operationCount: 2, hasTextMemo: true });
    expect(big.overLimit).toBe(true);
    expect(big.percentOfBudget).toBe(120);
    expect(big.message).toContain("actual");
    expect(big.message).toContain("limit 100 bytes");
    expect(big.message).toContain("hash memo");
    expect(big.message).toContain("Optimization tips");
  });
});
