import { StrKey } from "@stellar/stellar-sdk";
import type { SorokitCache } from "../shared/cache";
import { err, ok, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";
import { getContractMethods, type ContractMetadataOptions } from "./contractMetadata";

export type TokenStandard = "native" | "sep-41" | "sft";

export interface TokenStandardInfo {
  contractId: string;
  standard: TokenStandard;
  detectedAt: number;
  methods: string[];
}

export interface TokenStandardDetectionOptions extends ContractMetadataOptions {
  /** Explicit metadata standard, when supplied by an authoritative registry. */
  standard?: TokenStandard;
}

interface CachedTokenStandard {
  value: TokenStandardInfo;
  expiresAt: number;
}

const standardCache = new Map<string, CachedTokenStandard>();
const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
const NATIVE_IDS = new Set(["native", "xlm", "stellar-native"]);
const SFT_METHOD_MARKERS = [
  "fractional_share",
  "fractionalshare",
  "share_balance",
  "share_transfer",
  "transfer_shares",
  "mint_shares",
  "redeem_shares",
  "convert_to_shares",
  "shares_of",
];
const SEP41_METHODS = new Set(["balance", "transfer", "decimals", "name", "symbol"]);

function normalizeNativeAlias(value: string): boolean {
  return NATIVE_IDS.has(value.trim().toLowerCase());
}

function classifyMethods(methods: string[]): TokenStandard | null {
  const names = new Set(methods.map((name) => name.toLowerCase()));
  if (methods.some((name) => SFT_METHOD_MARKERS.some((marker) => name.toLowerCase().includes(marker)))) {
    return "sft";
  }
  const sep41Score = [...SEP41_METHODS].filter((name) => names.has(name)).length;
  if (names.has("balance") && names.has("transfer") && (names.has("decimals") || names.has("symbol"))) {
    return "sep-41";
  }
  // Metadata contracts sometimes omit convenience getters. Keep the minimal
  // standards check strict enough to avoid classifying generic contracts.
  return sep41Score === SEP41_METHODS.size ? "sep-41" : null;
}

function isContractId(value: string): boolean {
  try {
    StrKey.decodeContract(value);
    return true;
  } catch {
    return false;
  }
}

/** Detect native, SEP-41, or SFT token contracts and cache results by contract. */
export async function detectTokenStandard(
  rpcUrl: string,
  contractId: string,
  options: TokenStandardDetectionOptions = {},
): Promise<SorokitResult<TokenStandardInfo>> {
  if (typeof contractId !== "string" || contractId.trim().length === 0) {
    return err(SorokitErrorCode.VALIDATION, "A token contract ID or native asset alias is required.");
  }
  if (normalizeNativeAlias(contractId)) {
    return ok({ contractId, standard: "native", detectedAt: Date.now(), methods: [] });
  }
  if (!isContractId(contractId)) {
    return err(SorokitErrorCode.VALIDATION, `Invalid Soroban token contract ID: ${contractId}`);
  }

  const now = options.now?.() ?? Date.now();
  const cacheKey = `sorokit:token-standard:${contractId}`;
  const external = options.cache?.get(cacheKey) as CachedTokenStandard | undefined;
  if (external && typeof external.expiresAt === "number" && external.expiresAt > now) return ok(external.value);
  const cached = standardCache.get(contractId);
  if (cached && cached.expiresAt > now) return ok(cached.value);
  if (cached) standardCache.delete(contractId);

  const metadata = await getContractMethods(rpcUrl, contractId, options);
  if (metadata.status === "error") return metadata;
  const methods = metadata.data.map((method) => method.name);
  const standard = options.standard ?? classifyMethods(methods);
  if (!standard) {
    return err(
      SorokitErrorCode.CONTRACT_READ_FAILED,
      `Unable to identify a supported token standard for contract ${contractId}.`,
    );
  }

  const value: TokenStandardInfo = { contractId, standard, detectedAt: now, methods };
  const entry = { value, expiresAt: now + (options.ttlMs ?? DEFAULT_CACHE_TTL_MS) };
  standardCache.set(contractId, entry);
  options.cache?.set(cacheKey, entry, options.ttlMs ?? DEFAULT_CACHE_TTL_MS);
  return ok(value);
}

/** Clear detected standards from the in-memory cache. */
export function clearTokenStandardCache(contractId?: string): void {
  if (contractId) standardCache.delete(contractId);
  else standardCache.clear();
}

export interface TokenStandardHandlers<TArgs extends unknown[], TResult> {
  native: (...args: TArgs) => TResult;
  "sep-41": (...args: TArgs) => TResult;
  sft: (...args: TArgs) => TResult;
}

/** Route an operation to the handler matching its detected standard. */
export function routeTokenOperation<TArgs extends unknown[], TResult>(
  standard: TokenStandard,
  handlers: TokenStandardHandlers<TArgs, TResult>,
  ...args: TArgs
): TResult {
  return handlers[standard](...args);
}

/** Detect a contract's standard first, then invoke the matching operation handler. */
export async function routeDetectedTokenOperation<TArgs extends unknown[], TResult>(
  rpcUrl: string,
  contractId: string,
  handlers: TokenStandardHandlers<TArgs, TResult | Promise<TResult>>,
  args: TArgs,
  options?: TokenStandardDetectionOptions,
): Promise<SorokitResult<Awaited<TResult>>> {
  const detection = await detectTokenStandard(rpcUrl, contractId, options);
  if (detection.status === "error") return detection;
  try {
    const result = await handlers[detection.data.standard](...args);
    return ok(result as Awaited<TResult>);
  } catch (cause) {
    return err(SorokitErrorCode.CONTRACT_READ_FAILED, "Token operation failed.", cause);
  }
}

/** Convert a human-readable fractional share amount to integer base units. */
export function toFractionalShareUnits(amount: string, decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 38) {
    throw new RangeError("decimals must be an integer from 0 through 38.");
  }
  const match = /^([+]?)((?:0|[1-9]\d*))(?:\.(\d+))?$/.exec(amount.trim());
  if (!match) throw new TypeError("Share amount must be a non-negative decimal string.");
  const fraction = match[3] ?? "";
  if (fraction.length > decimals) throw new RangeError(`Share amount exceeds ${decimals} decimal places.`);
  const whole = BigInt(match[2]!) * 10n ** BigInt(decimals);
  const fractional = fraction.length === 0 ? 0n : BigInt(fraction.padEnd(decimals, "0"));
  return whole + fractional;
}

/** Format integer fractional-share base units as a normalized decimal string. */
export function fromFractionalShareUnits(units: bigint, decimals: number): string {
  if (units < 0n) throw new RangeError("Share units must be non-negative.");
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 38) {
    throw new RangeError("decimals must be an integer from 0 through 38.");
  }
  if (decimals === 0) return units.toString();
  const digits = units.toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, -decimals);
  const fraction = digits.slice(-decimals).replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}
