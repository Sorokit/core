import { describe, expect, it, vi } from "vitest";
import { initiateBridgeTransfer, trackBridgeTransfer, type BridgeProvider } from "./bridges";

const input = { bridge: "ibc", sourceChain: "stellar-testnet", destinationChain: "cosmoshub-testnet", asset: "USDC", amount: "12.5", sender: "alice", recipient: "bob" };
describe("bridge flows", () => {
  it("initiates a transfer with a chain-qualified tx ID and notifies callbacks", async () => {
    const onStatus = vi.fn();
    const provider: BridgeProvider = { initiate: vi.fn(async () => ({ txId: "tx-1" })), getStatus: vi.fn(async () => "pending") };
    const result = await initiateBridgeTransfer(input, { provider, onStatus });
    expect(result.status).toBe("ok");
    expect(result.data?.id).toBe("stellar-testnet:tx-1");
    expect(onStatus).toHaveBeenCalledWith(result.data);
  });

  it("tracks confirmations through to completion", async () => {
    const provider: BridgeProvider = { initiate: vi.fn(async () => ({ txId: "confirm-tx" })), getStatus: vi.fn().mockResolvedValueOnce("confirming").mockResolvedValueOnce("completed") };
    const onStatus = vi.fn();
    const started = await initiateBridgeTransfer(input, { provider });
    const done = await trackBridgeTransfer(started.data!, { provider, intervalMs: 0, onStatus });
    expect(done.status).toBe("ok");
    expect(done.data?.status).toBe("completed");
    expect(provider.getStatus).toHaveBeenCalledTimes(2);
    expect(onStatus).toHaveBeenCalledTimes(2);
  });

  it("returns graceful errors for rejected initiation or broken tracking", async () => {
    const rejected: BridgeProvider = { initiate: async () => { throw new Error("bridge unavailable"); }, getStatus: async () => "pending" };
    expect((await initiateBridgeTransfer(input, { provider: rejected })).error?.message).toContain("bridge unavailable");
    const broken: BridgeProvider = { initiate: async () => ({ txId: "tx" }), getStatus: async () => { throw new Error("RPC down"); } };
    const started = await initiateBridgeTransfer(input, { provider: broken });
    const result = await trackBridgeTransfer(started.data!, { provider: broken, intervalMs: 0 });
    expect(result.error?.message).toContain("RPC down");
  });
});
