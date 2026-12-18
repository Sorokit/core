/**
 * Path payment and swap path discovery.
 * 
 * This module provides functionality for finding optimal swap paths
 * between assets on the Stellar DEX.
 */

import { Asset, StrKey } from "@stellar/stellar-sdk";
import { ok, err, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";
import { isSameAsset } from "../shared/validateToken";
import { toMessage } from "../shared";
import { createHorizonServer } from "../shared/serverFactory";
import {
  validateStellarAddress,
  validateAmount,
} from "../shared/validation";

/**
 * Asset in a swap path.
 */
export interface SwapRouteAsset {
  /** Asset code (e.g., "USDC") */
  code: string;
  /** Asset issuer (null for native XLM) */
  issuer: string | null;
}

/**
 * A swap route between two assets.
 */
export interface SwapRoute {
  /** Source asset */
  source: SwapRouteAsset;
  /** Destination asset */
  destination: SwapRouteAsset;
  /** Intermediate assets in the path (empty for direct pair) */
  path: SwapRouteAsset[];
  /** Estimated price (destination amount per source amount) */
  price: string;
}

/**
 * Options for finding swap paths.
 */
export interface FindSwapPathOptions {
  /** Maximum number of hops in the path (default: 3) */
  maxHops?: number;
  /** Minimum liquidity threshold (default: 0) */
  minLiquidity?: string;
}

/**
 * Parameters for building a path payment transaction.
 */
export interface BuildPathPaymentParams {
  /** Source public key */
  sourcePublicKey: string;
  /** Destination public key */
  destination: string;
  /** Send asset code */
  sendAssetCode: string;
  /** Send asset issuer (null for native) */
  sendAssetIssuer: string | null;
  /** Destination asset code */
  destAssetCode: string;
  /** Destination asset issuer (null for native) */
  destAssetIssuer: string | null;
  /** Amount to send (strict-send) or receive (strict-receive) */
  amount: string;
  /** Mode: strict-send or strict-receive */
  mode: "strict-send" | "strict-receive";
  /**
   * Pre-computed intermediate path.
   *
   * When provided, it must contain between 1 and 5 intermediate assets. An
   * explicit empty array is rejected as ambiguous: omit `path` to let the
   * builder auto-discover a route, or use a regular payment for a direct
   * same-asset transfer. A path discovered as empty is a valid direct
   * conversion under the Stellar protocol.
   */
  path?: SwapRouteAsset[];
  /** How to handle a destination equal to sourcePublicKey. Defaults to "warn". */
  selfPaymentBehavior?: "warn" | "error" | "allow";
  /** Convenience opt-in for callers that intentionally make self-payments. */
  allowSelfPayment?: boolean;
}

/**
 * Maximum number of intermediate assets a Stellar path payment can contain.
 * @see https://developers.stellar.org/docs/learn/fundamentals/operations/overview
 */
export const MAX_PATH_PAYMENT_INTERMEDIATE_ASSETS = 5;

/** Options for {@link validatePathPaymentPathLength}. */
export interface PathPaymentPathLengthOptions {
  /** Allow a zero-length path for a direct conversion. Defaults to false. */
  allowEmpty?: boolean;
  /** Field name used in error messages. Defaults to "path". */
  fieldName?: string;
}

/**
 * Validate the number of intermediate hops in a path payment.
 *
 * Stellar allows direct conversions with an empty path, but an explicit empty
 * path is ambiguous for callers of this module. By default the path must
 * contain at least one intermediate asset and no more than
 * {@link MAX_PATH_PAYMENT_INTERMEDIATE_ASSETS}. Pass `allowEmpty: true` for
 * paths returned by Horizon, where an empty path means a direct conversion.
 */
export function validatePathPaymentPathLength(
  pathLength: number,
  options?: PathPaymentPathLengthOptions,
): SorokitResult<number> {
  const fieldName = options?.fieldName ?? "path";

  if (!Number.isInteger(pathLength) || pathLength < 0) {
    return err(
      SorokitErrorCode.ROUTER_INVALID_PATH,
      `${fieldName} length must be a non-negative integer`,
    );
  }

  if (pathLength === 0 && options?.allowEmpty !== true) {
    return err(
      SorokitErrorCode.ROUTER_INVALID_PATH,
      `${fieldName} must contain at least one intermediate asset; omit it to auto-discover a route`,
    );
  }

  if (pathLength > MAX_PATH_PAYMENT_INTERMEDIATE_ASSETS) {
    return err(
      SorokitErrorCode.ROUTER_INVALID_PATH,
      `${fieldName} cannot contain more than ${MAX_PATH_PAYMENT_INTERMEDIATE_ASSETS} intermediate assets`,
    );
  }

  return ok(pathLength);
}

/**
 * Convert a router failure into a stable, descriptive Sorokit error code.
 *
 * Existing callers still receive the standard `SorokitResult` envelope while
 * new integrations can branch on a contract-specific code.
 */
export function describeRouterSwapFailure(cause: unknown): {
  code: SorokitErrorCode;
  message: string;
} {
  const message = cause instanceof Error ? cause.message : String(cause);
  const normalized = message.toLowerCase();

  if (normalized.includes("path") || normalized.includes("route")) {
    return {
      code: SorokitErrorCode.ROUTER_INVALID_PATH,
      message: `Router could not execute the requested swap path: ${message}`,
    };
  }
  if (normalized.includes("liquidity") || normalized.includes("underfunded")) {
    return {
      code: SorokitErrorCode.ROUTER_INSUFFICIENT_LIQUIDITY,
      message: `Router has insufficient liquidity for this swap: ${message}`,
    };
  }
  if (normalized.includes("slippage") || normalized.includes("minimum amount")) {
    return {
      code: SorokitErrorCode.ROUTER_SLIPPAGE_EXCEEDED,
      message: `Router swap exceeded the configured slippage limit: ${message}`,
    };
  }
  return {
    code: SorokitErrorCode.ROUTER_SWAP_FAILED,
    message: `Router swap execution failed: ${message}`,
  };
}

/**
 * Find the best swap path between two assets.
 * 
 * This is a placeholder implementation. In production, this would query
 * Stellar DEX liquidity pools to find optimal paths.
 * 
 * @param sourceAsset - Source asset
 * @param destAsset - Destination asset
 * @param options - Path finding options
 * @returns Swap route or error if no path found
 */
export async function findSwapPath(
  sourceAsset: SwapRouteAsset,
  destAsset: SwapRouteAsset,
  options?: FindSwapPathOptions,
): Promise<SorokitResult<SwapRoute>> {
  // Placeholder: return direct path with estimated price
  // In production, this would query Horizon for liquidity pools
  
  if (isSameAsset(sourceAsset, destAsset)) {
    return err(
      SorokitErrorCode.ROUTER_INVALID_PATH,
      "Router path is invalid: source and destination assets cannot be the same",
    );
  }

  // For now, return a simple direct path
  const route: SwapRoute = {
    source: sourceAsset,
    destination: destAsset,
    path: [],
    price: "1.0", // Placeholder price
  };

  return ok(route);
}

/**
 * Build a path payment transaction XDR.
 *
 * `params.path` must contain between 1 and 5 intermediate assets. Empty paths
 * are rejected here because this builder does not auto-discover routes; use
 * `buildPathPayment` to auto-discover, or a regular payment for a direct
 * same-asset transfer.
 *
 * @param params - Path payment parameters
 * @returns Transaction XDR or error
 */
export async function buildPathPaymentTransaction(
  params: BuildPathPaymentParams,
): Promise<SorokitResult<string>> {
  const selfPaymentAllowed = params.allowSelfPayment === true || params.selfPaymentBehavior === "allow";
  const selfPaymentBehavior = params.selfPaymentBehavior ?? "warn";
  if (params.sourcePublicKey === params.destination && !selfPaymentAllowed) {
    const message =
      "Path payment destination is the same as the source account; self-payments are usually unintended.";
    if (selfPaymentBehavior === "error") {
      return err(SorokitErrorCode.ROUTER_INVALID_PATH, message);
    }
    if (selfPaymentBehavior === "warn") {
      console.warn(message);
    }
  }

  const pathLengthResult = validatePathPaymentPathLength(
    params.path?.length ?? 0,
  );
  if (pathLengthResult.status === "error") return pathLengthResult;

  // Placeholder implementation
  // In production, this would use Stellar SDK to build the transaction

  return err(
    SorokitErrorCode.TX_BUILD_FAILED,
    "buildPathPaymentTransaction is not yet implemented",
  );
}

// ─── Multi-hop payment path discovery (#400) ──────────────────────────────────

/** Default TTL for cached payment-path discovery results: 5 minutes. */
export const DEFAULT_PATH_DISCOVERY_CACHE_TTL_MS = 5 * 60 * 1000;

/** Maximum number of ranked paths returned by {@link discoverPaymentPaths}. */
const MAX_PREFERRED_PATHS = 3;

/**
 * A single discovered payment path, ranked by the amount of source asset it
 * requires to satisfy the requested destination amount.
 */
export interface DiscoveredPaymentPath {
  /** Amount of the source asset required to satisfy destAmount along this path */
  sourceAmount: string;
  /** Source asset for this path */
  sourceAsset: SwapRouteAsset;
  /** Amount of the destination asset this path delivers (equals destAmount) */
  destinationAmount: string;
  /** Intermediate hops between source and destination (empty for a direct path) */
  path: SwapRouteAsset[];
  /** Number of intermediate hops (0 for a direct path) */
  hops: number;
}

/**
 * Result of a {@link discoverPaymentPaths} call.
 */
export interface PaymentPathDiscoveryResult {
  /** Up to three preferred paths, ranked ascending by required source amount (cheapest first) */
  paths: DiscoveredPaymentPath[];
  /** Whether this result was served from cache rather than a fresh Horizon query */
  fromCache: boolean;
}

/** Options for {@link discoverPaymentPaths}. */
export interface DiscoverPaymentPathsOptions {
  /**
   * Cache TTL in milliseconds for this lookup's cache entry.
   * Defaults to {@link DEFAULT_PATH_DISCOVERY_CACHE_TTL_MS} (5 minutes).
   */
  cacheTtlMs?: number;
  /** Bypass the cache and force a fresh Horizon query. */
  skipCache?: boolean;
}

interface PathDiscoveryCacheEntry {
  result: PaymentPathDiscoveryResult;
  expiresAt: number;
}

/**
 * Module-level cache of recent path discovery results, keyed by
 * horizonUrl + source + destination + destAsset + destAmount.
 *
 * NOTE: cached paths reflect liquidity at query time. They are not a
 * guarantee that the path remains fillable — callers building an actual
 * path payment transaction should treat a cached path as a starting point
 * and let `buildPathPayment` re-verify or re-discover if the transaction
 * fails due to insufficient liquidity (e.g. `op_too_few_offers`).
 */
const pathDiscoveryCache = new Map<string, PathDiscoveryCacheEntry>();

function pathDiscoveryCacheKey(
  horizonUrl: string,
  source: string,
  destination: string,
  destinationAsset: SwapRouteAsset,
  destAmount: string,
): string {
  const assetKey = `${destinationAsset.code}:${destinationAsset.issuer ?? "native"}`;
  return `${horizonUrl}|${source}|${destination}|${assetKey}|${destAmount}`;
}

/** Clear the module-level path discovery cache. Intended for tests. */
export function clearPathDiscoveryCache(): void {
  pathDiscoveryCache.clear();
}

function toSwapRouteAsset(hop: {
  asset_type: string;
  asset_code?: string;
  asset_issuer?: string;
}): SwapRouteAsset {
  if (hop.asset_type === "native") {
    return { code: "XLM", issuer: null };
  }
  return { code: hop.asset_code ?? "", issuer: hop.asset_issuer ?? null };
}

/**
 * Discover viable multi-hop payment paths from a source account to a
 * destination asset/amount, using Horizon's strict-receive path-finding
 * (which considers the source account's actual balances and available
 * order-book / liquidity-pool liquidity).
 *
 * Results are ranked ascending by required source amount (cheapest path
 * first) and limited to the top three. Recent results are cached in-memory
 * for a short, configurable TTL (default 5 minutes) to avoid repeated
 * Horizon round trips for the same query.
 *
 * @param horizonUrl        Base URL of the Horizon server.
 * @param source            G-address of the paying account. Horizon uses this
 *                           account's held assets as the candidate source assets.
 * @param destination       G-address of the receiving account (informational —
 *                           not used in path discovery, but validated so the
 *                           returned paths can be handed directly to a payment
 *                           builder alongside the destination).
 * @param destinationAsset  Asset the destination account should receive.
 * @param destAmount        Amount of `destinationAsset` the destination should receive.
 * @param options           Cache TTL / bypass options.
 * @returns `ok(result)` with up to three ranked paths (`result.paths` is empty,
 *          not an error, when no path currently exists), or an error for
 *          invalid input / Horizon failures.
 *
 * @example
 * const result = await discoverPaymentPaths(
 *   horizonUrl,
 *   sourcePublicKey,
 *   destinationPublicKey,
 *   { code: "USDC", issuer: "GA5ZS..." },
 *   "100",
 * );
 * if (result.status === "ok" && result.data.paths.length > 0) {
 *   const best = result.data.paths[0];
 * }
 */
export async function discoverPaymentPaths(
  horizonUrl: string,
  source: string,
  destination: string,
  destinationAsset: SwapRouteAsset,
  destAmount: string,
  options?: DiscoverPaymentPathsOptions,
): Promise<SorokitResult<PaymentPathDiscoveryResult>> {
  // ── Input validation (before any network call or side effect) ──────────────
  const sourceAddrResult = validateStellarAddress(source);
  if (sourceAddrResult.status === "error") {
    return err(SorokitErrorCode.INVALID_ADDRESS, `source — ${sourceAddrResult.error.message}`);
  }
  const destAddrResult = validateStellarAddress(destination);
  if (destAddrResult.status === "error") {
    return err(SorokitErrorCode.INVALID_ADDRESS, `destination — ${destAddrResult.error.message}`);
  }
  const amtResult = validateAmount(destAmount);
  if (amtResult.status === "error") {
    return err(SorokitErrorCode.ROUTER_INVALID_PATH, `destAmount — ${amtResult.error.message}`);
  }
  // ── End input validation ───────────────────────────────────────────────────

  if (
    !destinationAsset ||
    typeof destinationAsset.code !== "string" ||
    destinationAsset.code.trim().length === 0
  ) {
    return err(
      SorokitErrorCode.ROUTER_INVALID_PATH,
      "destinationAsset must have a non-empty asset code",
    );
  }
  if (destinationAsset.code.toUpperCase() !== "XLM" && !destinationAsset.issuer) {
    return err(
      SorokitErrorCode.ROUTER_INVALID_PATH,
      `destinationAsset issuer is required for non-native asset: ${destinationAsset.code}`,
    );
  }

  const cacheKey = pathDiscoveryCacheKey(
    horizonUrl,
    source,
    destination,
    destinationAsset,
    destAmount,
  );

  if (!options?.skipCache) {
    const cached = pathDiscoveryCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      return ok({ ...cached.result, fromCache: true });
    }
    if (cached) {
      pathDiscoveryCache.delete(cacheKey);
    }
  }

  try {
    const server = createHorizonServer(horizonUrl);
    const destAsset =
      destinationAsset.code.toUpperCase() === "XLM"
        ? Asset.native()
        : new Asset(destinationAsset.code, destinationAsset.issuer!);

    const response = await server
      .strictReceivePaths(source, destAsset, destAmount)
      .call();

    const ranked: DiscoveredPaymentPath[] = response.records
      .map((record) => ({
        sourceAmount: record.source_amount,
        sourceAsset: toSwapRouteAsset({
          asset_type: record.source_asset_type,
          asset_code: record.source_asset_code,
          asset_issuer: record.source_asset_issuer,
        }),
        destinationAmount: record.destination_amount,
        path: record.path.map(toSwapRouteAsset),
        hops: record.path.length,
      }))
      .sort((a, b) => Number(a.sourceAmount) - Number(b.sourceAmount))
      .slice(0, MAX_PREFERRED_PATHS);

    const result: PaymentPathDiscoveryResult = { paths: ranked, fromCache: false };

    const ttlMs = options?.cacheTtlMs ?? DEFAULT_PATH_DISCOVERY_CACHE_TTL_MS;
    pathDiscoveryCache.set(cacheKey, { result, expiresAt: Date.now() + ttlMs });

    return ok(result);
  } catch (cause) {
    return err(
      SorokitErrorCode.ROUTER_INVALID_PATH,
      `Failed to discover payment paths: ${toMessage(cause)}`,
      cause,
    );
  }
}


// ─── Route optimization (#1086) ───────────────────────────────────────────────

/** Default number of optimized routes returned by {@link optimizePaymentRoutes}. */
export const DEFAULT_OPTIMIZED_ROUTE_LIMIT = 5;

/** A single leg of an optimized route, with its own rate and fee estimate. */
export interface OptimizedRouteLeg {
  /** Asset sold on this leg */
  from: SwapRouteAsset;
  /** Asset bought on this leg */
  to: SwapRouteAsset;
  /** Amount of `from` consumed by this leg */
  sourceAmount: string;
  /** Amount of `to` produced by this leg */
  destinationAmount: string;
  /** Exchange rate for this leg (destinationAmount / sourceAmount) */
  rate: string;
  /** Estimated network fee (in stroops) attributable to this leg */
  feeStroops: string;
}

/** Diagnostics describing how an optimized route was produced. */
export interface RouteDiagnostics {
  /** Number of intermediate hops in the route */
  hops: number;
  /** Number of legs (hops + 1) */
  legs: number;
  /** Overall exchange rate (final destination amount / source amount) */
  effectiveRate: string;
  /** Total estimated fee across all legs, in stroops */
  totalFeeStroops: string;
  /** Estimated fee as a fraction of the source amount (fee / sourceAmount) */
  feeRate: string;
  /** Whether the route is a direct conversion (no intermediate assets) */
  isDirect: boolean;
  /** Whether the route was served from cache */
  fromCache: boolean;
}

/** A ranked, optimized payment route with per-leg and aggregate diagnostics. */
export interface OptimizedPaymentRoute {
  /** Source asset */
  source: SwapRouteAsset;
  /** Destination asset */
  destination: SwapRouteAsset;
  /** Intermediate assets (0–5) */
  path: SwapRouteAsset[];
  /** Amount of the source asset required */
  sourceAmount: string;
  /** Amount of the destination asset delivered */
  destinationAmount: string;
  /** Overall exchange rate (destinationAmount / sourceAmount) */
  rate: string;
  /** Per-leg breakdown */
  legs: OptimizedRouteLeg[];
  /** Route diagnostics */
  diagnostics: RouteDiagnostics;
}

/** Result of {@link optimizePaymentRoutes}. */
export interface OptimizedRoutesResult {
  /** Top N routes, ranked by best final amount received (highest first) */
  routes: OptimizedPaymentRoute[];
  /** Number of candidate paths considered before ranking */
  candidatesConsidered: number;
  /** Whether the result was served from cache */
  fromCache: boolean;
}

/** Options for {@link optimizePaymentRoutes}. */
export interface OptimizePaymentRoutesOptions {
  /** Maximum number of routes to return (default: 5) */
  limit?: number;
  /** Maximum intermediate hops allowed per route (default: 5, max: 5) */
  maxHops?: number;
  /** Cache TTL in milliseconds (default: 5 minutes) */
  cacheTtlMs?: number;
  /** Bypass the cache and force a fresh Horizon query */
  skipCache?: boolean;
}

const optimizeRoutesCache = new Map<string, { result: OptimizedRoutesResult; expiresAt: number }>();

/** Clear the module-level optimized route cache. Intended for tests. */
export function clearOptimizedRoutesCache(): void {
  optimizeRoutesCache.clear();
}

function assetKey(asset: SwapRouteAsset): string {
  return `${asset.code.toUpperCase()}:${asset.issuer ?? "native"}`;
}

function toStellarAsset(asset: SwapRouteAsset): Asset {
  return asset.code.toUpperCase() === "XLM"
    ? Asset.native()
    : new Asset(asset.code, asset.issuer!);
}

function validateRouteAsset(asset: SwapRouteAsset, field: string): SorokitResult<SwapRouteAsset> {
  if (!asset || typeof asset.code !== "string" || asset.code.trim().length === 0) {
    return err(SorokitErrorCode.ROUTER_INVALID_PATH, `${field} must have a non-empty asset code`);
  }
  if (asset.code.toUpperCase() !== "XLM" && !asset.issuer) {
    return err(
      SorokitErrorCode.ROUTER_INVALID_PATH,
      `${field} issuer is required for non-native asset: ${asset.code}`,
    );
  }
  return ok(asset);
}

function computeRate(numerator: string, denominator: string): string {
  const n = Number(numerator);
  const d = Number(denominator);
  if (!Number.isFinite(n) || !Number.isFinite(d) || d <= 0) return "0";
  return (n / d).toString();
}

/**
 * Discover and rank optimized payment routes between two assets.
 *
 * Queries Horizon's strict-receive path-finding endpoint for the requested
 * destination amount, enumerates candidate paths (up to 5 intermediate
 * assets), computes per-leg exchange rates and fee estimates, and ranks the
 * routes by the final amount received (highest first). The top `limit`
 * routes are returned along with diagnostics.
 *
 * @param horizonUrl   Base URL of the Horizon server.
 * @param source       G-address of the paying account.
 * @param destination  G-address of the receiving account.
 * @param sourceAsset  Asset the source account will spend.
 * @param destAsset    Asset the destination account should receive.
 * @param destAmount   Amount of `destAsset` to receive.
 * @param options      Ranking, hop, and cache options.
 */
export async function optimizePaymentRoutes(
  horizonUrl: string,
  source: string,
  destination: string,
  sourceAsset: SwapRouteAsset,
  destAsset: SwapRouteAsset,
  destAmount: string,
  options?: OptimizePaymentRoutesOptions,
): Promise<SorokitResult<OptimizedRoutesResult>> {
  const sourceAddrResult = validateStellarAddress(source);
  if (sourceAddrResult.status === "error") {
    return err(SorokitErrorCode.INVALID_ADDRESS, `source — ${sourceAddrResult.error.message}`);
  }
  const destAddrResult = validateStellarAddress(destination);
  if (destAddrResult.status === "error") {
    return err(SorokitErrorCode.INVALID_ADDRESS, `destination — ${destAddrResult.error.message}`);
  }
  const amtResult = validateAmount(destAmount);
  if (amtResult.status === "error") {
    return err(SorokitErrorCode.ROUTER_INVALID_PATH, `destAmount — ${amtResult.error.message}`);
  }
  const srcAssetResult = validateRouteAsset(sourceAsset, "sourceAsset");
  if (srcAssetResult.status === "error") return srcAssetResult;
  const dstAssetResult = validateRouteAsset(destAsset, "destAsset");
  if (dstAssetResult.status === "error") return dstAssetResult;

  if (isSameAsset(sourceAsset, destAsset)) {
    return err(
      SorokitErrorCode.ROUTER_INVALID_PATH,
      "Router path is invalid: source and destination assets cannot be the same",
    );
  }

  const limit = options?.limit ?? DEFAULT_OPTIMIZED_ROUTE_LIMIT;
  if (!Number.isInteger(limit) || limit <= 0) {
    return err(SorokitErrorCode.ROUTER_INVALID_PATH, "limit must be a positive integer");
  }
  const maxHops = options?.maxHops ?? MAX_PATH_PAYMENT_INTERMEDIATE_ASSETS;
  if (!Number.isInteger(maxHops) || maxHops < 0 || maxHops > MAX_PATH_PAYMENT_INTERMEDIATE_ASSETS) {
    return err(
      SorokitErrorCode.ROUTER_INVALID_PATH,
      `maxHops must be an integer between 0 and ${MAX_PATH_PAYMENT_INTERMEDIATE_ASSETS}`,
    );
  }

  const cacheKey = `${horizonUrl}|${source}|${destination}|${assetKey(sourceAsset)}|${assetKey(destAsset)}|${destAmount}|${limit}|${maxHops}`;
  if (!options?.skipCache) {
    const cached = optimizeRoutesCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      return ok({ ...cached.result, fromCache: true });
    }
    if (cached) optimizeRoutesCache.delete(cacheKey);
  }

  try {
    const server = createHorizonServer(horizonUrl);
    const response = await server
      .strictReceivePaths(source, toStellarAsset(destAsset), destAmount)
      .call();

    const baseFeeStroops = 100; // base fee per operation in stroops
    const candidates: OptimizedPaymentRoute[] = [];

    for (const record of response.records) {
      const recordSourceAsset = toSwapRouteAsset({
        asset_type: record.source_asset_type,
        asset_code: record.source_asset_code,
        asset_issuer: record.source_asset_issuer,
      });
      if (assetKey(recordSourceAsset) !== assetKey(sourceAsset)) continue;

      const intermediate = record.path.map(toSwapRouteAsset);
      if (intermediate.length > maxHops) continue;

      const chain: SwapRouteAsset[] = [sourceAsset, ...intermediate, destAsset];
      const legs: OptimizedRouteLeg[] = [];
      const totalSource = Number(record.source_amount);
      const totalDest = Number(record.destination_amount);
      const legCount = chain.length - 1;
      // Distribute the source/destination amounts proportionally across legs
      // as a best-effort estimate; Horizon only reports aggregate amounts.
      const perLegSource = legCount > 0 ? totalSource / legCount : totalSource;
      const perLegDest = legCount > 0 ? totalDest / legCount : totalDest;
      for (let i = 0; i < legCount; i++) {
        const from = chain[i];
        const to = chain[i + 1];
        const legSource = perLegSource.toString();
        const legDest = perLegDest.toString();
        legs.push({
          from,
          to,
          sourceAmount: legSource,
          destinationAmount: legDest,
          rate: computeRate(legDest, legSource),
          feeStroops: String(baseFeeStroops),
        });
      }

      const totalFeeStroops = baseFeeStroops * Math.max(legCount, 1);
      const effectiveRate = computeRate(record.destination_amount, record.source_amount);
      const feeRate = computeRate(String(totalFeeStroops / 1e7), record.source_amount);

      candidates.push({
        source: sourceAsset,
        destination: destAsset,
        path: intermediate,
        sourceAmount: record.source_amount,
        destinationAmount: record.destination_amount,
        rate: effectiveRate,
        legs,
        diagnostics: {
          hops: intermediate.length,
          legs: legCount,
          effectiveRate,
          totalFeeStroops: String(totalFeeStroops),
          feeRate,
          isDirect: intermediate.length === 0,
          fromCache: false,
        },
      });
    }

    const ranked = candidates
      .sort((a, b) => Number(b.destinationAmount) - Number(a.destinationAmount))
      .slice(0, limit);

    const result: OptimizedRoutesResult = {
      routes: ranked,
      candidatesConsidered: candidates.length,
      fromCache: false,
    };

    const ttlMs = options?.cacheTtlMs ?? DEFAULT_PATH_DISCOVERY_CACHE_TTL_MS;
    optimizeRoutesCache.set(cacheKey, { result, expiresAt: Date.now() + ttlMs });

    return ok(result);
  } catch (cause) {
    return err(
      SorokitErrorCode.ROUTER_INVALID_PATH,
      `Failed to optimize payment routes: ${toMessage(cause)}`,
      cause,
    );
  }
}

/** A route quote with a maximum fillable destination amount. */
export interface PaymentRouteQuote {
  route: SwapRoute;
  /** Maximum destination amount this route can currently deliver. */
  maxDestinationAmount: string;
  /** Source amount required to fill maxDestinationAmount. */
  sourceAmount: string;
}

export interface SplitPaymentLeg {
  route: SwapRoute;
  destinationAmount: string;
  sourceAmount: string;
}

export interface SplitPaymentPlan {
  legs: readonly SplitPaymentLeg[];
  totalDestinationAmount: string;
  totalSourceAmount: string;
}

export interface SplitPaymentOptions {
  /** Do not use more than this many routes. Defaults to all supplied quotes. */
  maxPaths?: number;
  /** Reject plans containing a leg smaller than this destination amount. */
  minLegDestinationAmount?: string;
}

const AMOUNT_SCALE = 7n;
const AMOUNT_FACTOR = 10n ** AMOUNT_SCALE;

function parseStellarAmount(value: string, field: string): bigint {
  const normalized = value.trim();
  if (!/^\d+(?:\.\d{1,7})?$/.test(normalized)) {
    throw new Error(`${field} must be a non-negative Stellar amount with at most 7 decimals`);
  }
  const [whole = "0", fraction = ""] = normalized.split(".");
  return BigInt(whole) * AMOUNT_FACTOR + BigInt(fraction.padEnd(7, "0"));
}

function formatStellarAmount(value: bigint): string {
  const whole = value / AMOUNT_FACTOR;
  const fraction = (value % AMOUNT_FACTOR).toString().padStart(7, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

/**
 * Build an optimized split plan for a strict-receive payment.
 *
 * Quotes are ranked by effective source cost and filled greedily. Every leg
 * remains a normal path payment, so callers can build and submit the legs as
 * one atomic transaction where the network or application supports batching.
 * The planner is deterministic and never over-allocates a route’s quoted
 * capacity.
 */
export function buildOptimizedSplitPaymentPlan(
  quotes: readonly PaymentRouteQuote[],
  destinationAmount: string,
  options?: SplitPaymentOptions,
): SorokitResult<SplitPaymentPlan> {
  let target: bigint;
  try {
    target = parseStellarAmount(destinationAmount, "destinationAmount");
  } catch (cause) {
    return err(SorokitErrorCode.ROUTER_INVALID_PATH, toMessage(cause), cause);
  }
  if (target <= 0n) {
    return err(SorokitErrorCode.ROUTER_INVALID_PATH, "destinationAmount must be positive");
  }
  if (quotes.length === 0) {
    return err(SorokitErrorCode.ROUTER_INVALID_PATH, "at least one route quote is required");
  }

  let normalized: Array<{
    quote: PaymentRouteQuote;
    capacity: bigint;
    source: bigint;
    rate: number;
  }>;
  try {
    normalized = quotes.map((quote) => {
      const capacity = parseStellarAmount(quote.maxDestinationAmount, "maxDestinationAmount");
      const source = parseStellarAmount(quote.sourceAmount, "sourceAmount");
      if (capacity <= 0n || source <= 0n) throw new Error("route quote amounts must be positive");
      return { quote, capacity, source, rate: Number(source) / Number(capacity) };
    });
  } catch (cause) {
    return err(SorokitErrorCode.ROUTER_INVALID_PATH, toMessage(cause), cause);
  }
  const maxPaths = options?.maxPaths ?? normalized.length;
  if (!Number.isInteger(maxPaths) || maxPaths <= 0) {
    return err(SorokitErrorCode.ROUTER_INVALID_PATH, "maxPaths must be a positive integer");
  }
  const minLeg = options?.minLegDestinationAmount
    ? parseStellarAmount(options.minLegDestinationAmount, "minLegDestinationAmount")
    : 0n;
  normalized.sort((a, b) => a.rate - b.rate);

  let remaining = target;
  let totalSource = 0n;
  const legs: SplitPaymentLeg[] = [];
  for (const candidate of normalized.slice(0, maxPaths)) {
    if (remaining === 0n) break;
    const destination = remaining < candidate.capacity ? remaining : candidate.capacity;
    if (destination < minLeg && remaining !== target) continue;
    const source = (candidate.source * destination + candidate.capacity - 1n) / candidate.capacity;
    legs.push({
      route: candidate.quote.route,
      destinationAmount: formatStellarAmount(destination),
      sourceAmount: formatStellarAmount(source),
    });
    remaining -= destination;
    totalSource += source;
  }
  if (remaining > 0n) {
    return err(
      SorokitErrorCode.ROUTER_INSUFFICIENT_LIQUIDITY,
      `route quotes cannot deliver the requested destination amount; short by ${formatStellarAmount(remaining)}`,
    );
  }
  return ok({
    legs,
    totalDestinationAmount: formatStellarAmount(target),
    totalSourceAmount: formatStellarAmount(totalSource),
  });
}
