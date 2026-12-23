import { beforeEach, describe, expect, it } from "vitest";
import {
  clearPayloadCache,
  decodeTransaction,
  encodeTransaction,
  getPayloadCacheStats,
  registerBasePayload,
} from "../transaction/xdrEncodingCore";

// #1129: XDR compression already lived in xdrEncodingCore.ts (auto strategy,
// size-threshold detection, compression-ratio/bandwidth measurement via
// `node:zlib` deflate) but had no test coverage. These tests exercise it
// directly, since the issue's named target file (src/utilities/compression.ts)
// was never created in this repo.

function repeatingXdr(length: number): string {
  return "AAAABBBBCCCCDDDD".repeat(Math.ceil(length / 16)).slice(0, length);
}

describe("xdrEncodingCore: automatic compression detection (#1129)", () => {
  beforeEach(() => {
    clearPayloadCache();
  });

  it("skips compression for payloads below the minimum size threshold", async () => {
    const result = await encodeTransaction("short-xdr", "auto", { minCompressionSize: 256 });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.data.optimized).toBe(false);
      expect(result.data.encoded.metadata.strategy).toBe("none");
      expect(result.data.encoded.metadata.worthCompressing).toBe(false);
    }
  });

  it("compresses a large, compressible payload and reports a smaller encoded size", async () => {
    const xdr = repeatingXdr(2000);
    const result = await encodeTransaction(xdr, "auto", { minCompressionSize: 256 });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.data.encoded.metadata.strategy).toBe("deflate");
      expect(result.data.encoded.metadata.encodedSize).toBeLessThan(result.data.encoded.metadata.originalSize);
      expect(result.data.encoded.metadata.compressionRatio).toBeLessThan(1);
      expect(result.data.optimized).toBe(true);
    }
  });

  it("measures bandwidth savings via the reported compression ratio", async () => {
    const xdr = repeatingXdr(4000);
    const result = await encodeTransaction(xdr);
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      const { originalSize, encodedSize, compressionRatio } = result.data.encoded.metadata;
      expect(compressionRatio).toBeCloseTo(encodedSize / originalSize, 5);
      expect(originalSize - encodedSize).toBeGreaterThan(0);
    }
  });

  it("falls back to uncompressed when compression overhead exceeds the configured limit", async () => {
    // Pathological input: borderline-sized and already near-incompressible,
    // forcing deflate's overhead past maxCompressionOverhead.
    const xdr = Array.from({ length: 260 }, (_, i) => String.fromCharCode(33 + (i % 94))).join("");
    const result = await encodeTransaction(xdr, "deflate", {
      minCompressionSize: 256,
      maxCompressionOverhead: -100, // force "not worth it" regardless of actual ratio
    });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.data.optimized).toBe(false);
      expect(result.data.encoded.metadata.strategy).toBe("none");
    }
  });

  it("rejects a non-string xdr input", async () => {
    // @ts-expect-error — exercising the runtime guard against bad input
    const result = await encodeTransaction(null);
    expect(result.status).toBe("error");
  });
});

describe("xdrEncodingCore: round-trip compression (#1129)", () => {
  beforeEach(() => {
    clearPayloadCache();
  });

  it("round-trips a compressed payload back to the original XDR", async () => {
    const xdr = repeatingXdr(3000);
    const encoded = await encodeTransaction(xdr, "deflate", { minCompressionSize: 256 });
    expect(encoded.status).toBe("ok");
    if (encoded.status !== "ok") return;

    const decoded = await decodeTransaction(encoded.data.encoded);
    expect(decoded.status).toBe("ok");
    if (decoded.status === "ok") {
      expect(decoded.data.xdr).toBe(xdr);
      expect(decoded.data.verified).toBe(true);
    }
  });

  it("round-trips an uncompressed (below-threshold) payload unchanged", async () => {
    const xdr = "tiny-xdr-payload";
    const encoded = await encodeTransaction(xdr);
    expect(encoded.status).toBe("ok");
    if (encoded.status !== "ok") return;

    const decoded = await decodeTransaction(encoded.data.encoded);
    expect(decoded.status).toBe("ok");
    if (decoded.status === "ok") expect(decoded.data.xdr).toBe(xdr);
  });

  it("rejects decoding a malformed encoded transaction", async () => {
    // @ts-expect-error — exercising the runtime guard against bad input
    const result = await decodeTransaction({ metadata: null, payload: null });
    expect(result.status).toBe("error");
  });

  it("reports an unknown encoding strategy as an error", async () => {
    const result = await decodeTransaction({
      payload: Buffer.from("x"),
      metadata: {
        strategy: "bogus" as any,
        originalSize: 1,
        encodedSize: 1,
        compressionRatio: 1,
        worthCompressing: false,
      },
    });
    expect(result.status).toBe("error");
  });
});

describe("xdrEncodingCore: delta encoding against a registered base payload (#1129)", () => {
  beforeEach(() => {
    clearPayloadCache();
  });

  it("delta-encodes a payload against a similar registered base and round-trips it", async () => {
    const base = repeatingXdr(2000);
    registerBasePayload(base);

    const similar = base.slice(0, 1900) + "ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ";
    const encoded = await encodeTransaction(similar, "delta", { minCompressionSize: 256 });
    expect(encoded.status).toBe("ok");
    if (encoded.status !== "ok") return;
    expect(encoded.data.encoded.metadata.strategy).toBe("delta");
    expect(encoded.data.encoded.metadata.basePayloadId).toBeDefined();

    const decoded = await decodeTransaction(encoded.data.encoded);
    expect(decoded.status).toBe("ok");
    if (decoded.status === "ok") expect(decoded.data.xdr).toBe(similar);
  });

  it("falls back to deflate when no similar base payload is registered", async () => {
    const xdr = repeatingXdr(2000);
    const result = await encodeTransaction(xdr, "delta", { minCompressionSize: 256 });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.data.encoded.metadata.strategy).toBe("deflate");
    }
  });

  it("clearPayloadCache empties the base-payload cache", () => {
    registerBasePayload(repeatingXdr(100));
    expect(getPayloadCacheStats().entries).toBe(1);
    clearPayloadCache();
    expect(getPayloadCacheStats().entries).toBe(0);
  });

  it("getPayloadCacheStats reports entry count and total cached size", () => {
    registerBasePayload("aaa");
    registerBasePayload("bbbbb");
    const stats = getPayloadCacheStats();
    expect(stats.entries).toBe(2);
    expect(stats.size).toBe(8);
  });
});
