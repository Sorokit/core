import { describe, expect, it, vi } from "vitest";
import { clearNftMetadataCache, getNftMetadata, parseNftMetadataValue, resolveNftMetadataUri } from "./nftMetadata";

describe("NFT metadata parsing", () => {
  it("resolves IPFS and legacy paths to a configurable gateway", () => {
    expect(resolveNftMetadataUri("ipfs://ipfs/bafy/item.json", "https://gateway.test/ipfs")).toBe("https://gateway.test/ipfs/bafy/item.json");
    expect(resolveNftMetadataUri("/ipfs/cid/item.json")).toBe("https://ipfs.io/ipfs/cid/item.json");
  });

  it("parses standard JSON and embedded data URIs", () => {
    expect(parseNftMetadataValue('{"name":"Token"}')).toEqual({ name: "Token" });
    expect(parseNftMetadataValue('data:application/json,%7B%22name%22%3A%22Inline%22%7D')).toEqual({ name: "Inline" });
  });

  it("fetches IPFS metadata, caches by URI, and maps standard attributes", async () => {
    clearNftMetadataCache();
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ name: "NFT", image: "ipfs://image", attributes: [{ trait_type: "rank", value: 4 }] })));
    const result = await getNftMetadata("token-1", "ipfs://cid/metadata.json", { fetchFn, ipfsGateway: "https://gw.test/ipfs/" });
    expect(result.data?.name).toBe("NFT");
    expect(result.data?.attributes).toEqual([{ trait_type: "rank", value: 4 }]);
    expect(fetchFn).toHaveBeenCalledWith("https://gw.test/ipfs/cid/metadata.json", expect.any(Object));
    await getNftMetadata("token-1", "ipfs://cid/metadata.json", { fetchFn });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    await getNftMetadata("token-1", "{\"name\":\"embedded\"}", { fetchFn });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});
