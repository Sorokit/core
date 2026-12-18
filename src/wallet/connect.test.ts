import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { connectWallet } from "./connect";
import { ok, err, SorokitErrorCode } from "../shared/response";
import {
  WalletType,
  type WalletAdapter,
  type WalletConnectOptions,
} from "./types";

function mockAdapter(overrides: Partial<WalletAdapter> = {}): WalletAdapter {
  return {
    walletType: WalletType.FREIGHTER,
    isAvailable: () => true,
    connect: async () => ok("GABC123"),
    disconnect: async () => ok(undefined),
    signTransaction: async () => ok("signed-xdr"),
    ...overrides,
  };
}

describe("connectWallet - Timeout Configuration", () => {
  it("respects custom timeout when provided in options", async () => {
    const progressUpdates: any[] = [];

    const adapter = mockAdapter({
      connect: async () => ok("GABC123"),
    });

    const options: WalletConnectOptions = {
      timeoutMs: 5000,
      onProgress: (progress) => progressUpdates.push(progress),
    };

    const result = await connectWallet(adapter, options);

    expect(result.status).toBe("ok");
    expect(result.data?.publicKey).toBe("GABC123");
  });

  it("includes timeout duration in error message when timeout occurs", async () => {
    const progressUpdates: any[] = [];

    const adapter = mockAdapter({
      connect: () => new Promise(() => {}), // Never resolves - will timeout
    });

    const options: WalletConnectOptions = {
      timeoutMs: 100,
      maxRetries: 1,
      onProgress: (progress) => progressUpdates.push(progress),
    };

    const result = await connectWallet(adapter, options);

    expect(result.status).toBe("error");
    expect(result.error.message).toContain("0 seconds");
    expect(result.error.message).toContain("wallet is open");

    const failedUpdate = progressUpdates.find((p) => p.state === "failed");
    expect(failedUpdate).toBeDefined();
  });

  it("timeout error is marked with isTimeout flag in progress callback", async () => {
    const progressUpdates: any[] = [];

    const adapter = mockAdapter({
      connect: () => new Promise(() => {}), // Never resolves
    });

    const options: WalletConnectOptions = {
      timeoutMs: 100,
      maxRetries: 1,
      onProgress: (progress) => progressUpdates.push(progress),
    };

    await connectWallet(adapter, options);

    const failedUpdate = progressUpdates.find((p) => p.state === "failed");
    expect(failedUpdate).toBeDefined();
    expect(failedUpdate.isTimeout).toBe(true);
  });

  it("non-timeout errors are marked with isTimeout=false in progress callback", async () => {
    const progressUpdates: any[] = [];

    const adapter = mockAdapter({
      connect: async () =>
        err(SorokitErrorCode.WALLET_CONNECT_FAILED, "Connection refused"),
    });

    const options: WalletConnectOptions = {
      timeoutMs: 5000,
      maxRetries: 1,
      onProgress: (progress) => progressUpdates.push(progress),
    };

    await connectWallet(adapter, options);

    const failedUpdate = progressUpdates.find((p) => p.state === "failed");
    expect(failedUpdate).toBeDefined();
    expect(failedUpdate.isTimeout).toBe(false);
    expect(failedUpdate.error).toContain("Connection refused");
  });

  it("successful connection includes publicKey in progress callback", async () => {
    const progressUpdates: any[] = [];

    const adapter = mockAdapter();

    const options: WalletConnectOptions = {
      timeoutMs: 20000,
      onProgress: (progress) => progressUpdates.push(progress),
    };

    const result = await connectWallet(adapter, options);

    expect(result.status).toBe("ok");
    expect(result.data?.publicKey).toBe("GABC123");

    const connectedUpdate = progressUpdates.find(
      (p) => p.state === "connected",
    );
    expect(connectedUpdate).toBeDefined();
    expect(connectedUpdate.publicKey).toBe("GABC123");
  });

  it("retries with custom timeout across multiple attempts", async () => {
    let attemptCount = 0;
    const progressUpdates: any[] = [];

    const adapter = mockAdapter({
      connect: async () => {
        attemptCount++;
        if (attemptCount < 2) {
          // First attempt fails
          return err(SorokitErrorCode.WALLET_CONNECT_FAILED, "Transient error");
        }
        // Second attempt succeeds
        return ok("GABC123");
      },
    });

    const options: WalletConnectOptions = {
      timeoutMs: 5000,
      maxRetries: 2,
      backoffMs: 100,
      onProgress: (progress) => progressUpdates.push(progress),
    };

    const result = await connectWallet(adapter, options);

    expect(result.status).toBe("ok");
    expect(attemptCount).toBe(2);
    // Should have connecting and connected progress updates
    const connectingUpdates = progressUpdates.filter(
      (p) => p.state === "connecting",
    );
    expect(connectingUpdates.length).toBeGreaterThanOrEqual(2);
  });

  it("clears timeout timer when connection succeeds", async () => {
    const clearTimeoutSpy = vi.spyOn(global, "clearTimeout");

    const adapter = mockAdapter({
      connect: async () => ok("GABC123"),
    });

    const options: WalletConnectOptions = { timeoutMs: 10000 };
    const result = await connectWallet(adapter, options);

    expect(result.status).toBe("ok");
    expect(clearTimeoutSpy).toHaveBeenCalled();
    clearTimeoutSpy.mockRestore();
  });

  it("clears timeout timer when connection fails", async () => {
    const clearTimeoutSpy = vi.spyOn(global, "clearTimeout");

    const adapter = mockAdapter({
      connect: async () =>
        err(SorokitErrorCode.WALLET_CONNECT_FAILED, "Failed"),
    });

    const options: WalletConnectOptions = { timeoutMs: 10000, maxRetries: 1 };
    const result = await connectWallet(adapter, options);

    expect(result.status).toBe("error");
    expect(clearTimeoutSpy).toHaveBeenCalled();
    clearTimeoutSpy.mockRestore();
  });

  it("uses default 30-second timeout when not specified", async () => {
    const adapter = mockAdapter({
      connect: async () => ok("GABC123"),
    });

    // No timeoutMs specified - should use default 30000
    const result = await connectWallet(adapter);

    expect(result.status).toBe("ok");
  });

  it("supports custom timeout with retry logic", async () => {
    let attemptCount = 0;

    const adapter = mockAdapter({
      connect: async () => {
        attemptCount++;
        if (attemptCount < 3) {
          // Attempts 1-2 fail
          return err(SorokitErrorCode.WALLET_CONNECT_FAILED, "Transient error");
        }
        // Attempt 3 succeeds
        return ok("GABC123");
      },
    });

    const options: WalletConnectOptions = {
      timeoutMs: 3000,
      maxRetries: 3,
      backoffMs: 50,
    };

    const result = await connectWallet(adapter, options);

    expect(result.status).toBe("ok");
    expect(attemptCount).toBe(3);
  });

  it("timeout applies per adapter connection, not globally", async () => {
    let attemptCount = 0;

    const adapter = mockAdapter({
      connect: async () => {
        attemptCount++;
        if (attemptCount < 2) {
          // First attempt times out
          return new Promise(() => {});
        }
        // Second attempt succeeds
        return ok("GABC123");
      },
    });

    const options: WalletConnectOptions = {
      timeoutMs: 100,
      maxRetries: 2,
      backoffMs: 50,
    };

    const result = await connectWallet(adapter, options);

    // Should eventually succeed after retry
    expect(result.status).toBe("ok");
    expect(attemptCount).toBe(2);
  });

  it("WalletConnectOptions accepts optional timeoutMs parameter", () => {
    // Type check - this should compile without errors
    const options1: WalletConnectOptions = { timeoutMs: 5000 };
    const options2: WalletConnectOptions = { timeoutMs: 60000, maxRetries: 2 };
    const options3: WalletConnectOptions = {}; // timeoutMs is optional

    expect(options1.timeoutMs).toBe(5000);
    expect(options2.timeoutMs).toBe(60000);
    expect(options3.timeoutMs).toBeUndefined();
  });
});
