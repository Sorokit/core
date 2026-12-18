import {
  Account,
  Asset,
  TransactionBuilder,
  Operation,
  Horizon,
} from "@stellar/stellar-sdk";
import { SorokitResult, ok, err, SorokitErrorCode } from "../shared/response";
import {
  toMessage,
  isTimeoutError,
  isNetworkConnectivityError,
} from "../shared/errors";
import type { SorokitMemo } from "./index";

// ─── Constants ────────────────────────────────────────────────────────────────
const BASE_FEE = "100"; // stroops per operation
const DEFAULT_TX_TIMEOUT_SECONDS = 30;
const SEQUENCE_CACHE_TTL_MS = 5_000;

// ─── Sequence cache ───────────────────────────────────────────────────────────
const sequenceCache = new Map<string, { sequence: string; cachedAt: number }>();

function getSequenceCacheEntry(publicKey: string): Account | null {
  const entry = sequenceCache.get(publicKey);
  if (!entry || Date.now() - entry.cachedAt > SEQUENCE_CACHE_TTL_MS) {
    sequenceCache.delete(publicKey);
    return null;
  }
  return new Account(publicKey, entry.sequence);
}

function updateSequenceCache(publicKey: string, seqNum: string): void {
  sequenceCache.set(publicKey, { sequence: seqNum, cachedAt: Date.now() });
}

const POOL_ID_PATTERN = /^[0-9a-fA-F]{64}$/;

/**
 * Describes a transaction build failure with proper error context.
 */
function describeTransactionBuildFailure(
  action: string,
  cause: unknown,
): string {
  if (isTimeoutError(cause)) {
    return `Failed to build ${action} transaction because Horizon timed out: ${toMessage(cause)}`;
  }
  if (isNetworkConnectivityError(cause)) {
    return `Failed to build ${action} transaction due to network connectivity: ${toMessage(cause)}`;
  }
  return `Failed to build ${action} transaction: ${toMessage(cause)}`;
}

/**
 * Validates a liquidity pool ID.
 * Must be a 64-character hex string.
 */
function validatePoolId(poolId: string): SorokitResult<void> {
  if (typeof poolId !== "string" || poolId.trim() === "") {
    return err(
      SorokitErrorCode.TX_BUILD_FAILED,
      "liquidityPoolId is required.",
    );
  }
  if (!POOL_ID_PATTERN.test(poolId)) {
    return err(
      SorokitErrorCode.TX_BUILD_FAILED,
      `liquidityPoolId must be a 64-character hex string, got: "${poolId}".`,
    );
  }
  return ok(undefined);
}

/**
 * Validates a positive decimal amount with at most 7 decimal places.
 */
function validatePoolAmount(
  label: string,
  amount: string,
): SorokitResult<void> {
  if (typeof amount !== "string" || amount.trim() === "") {
    return err(SorokitErrorCode.TX_BUILD_FAILED, `${label} is required.`);
  }
  const num = parseFloat(amount);
  if (isNaN(num) || num <= 0) {
    return err(
      SorokitErrorCode.TX_BUILD_FAILED,
      `${label} must be a positive number, got: "${amount}".`,
    );
  }
  const match = amount.match(/^(\d+)\.?(\d*)$/);
  if (!match) {
    return err(
      SorokitErrorCode.TX_BUILD_FAILED,
      `${label} has an invalid format: "${amount}". Expected a positive decimal number.`,
    );
  }
  const decimals = match[2]?.length ?? 0;
  if (decimals > 7) {
    return err(
      SorokitErrorCode.TX_BUILD_FAILED,
      `${label} exceeds maximum precision of 7 decimal places: "${amount}".`,
    );
  }
  return ok(undefined);
}

/**
 * Builder class for liquidity pool withdrawal transactions.
 * Provides a fluent interface for constructing withdrawals with slippage protection.
 */
export class LiquidityPoolWithdrawBuilder {
  private _poolId: string | null = null;
  private _shares: string | null = null;
  private _minAmountA: string | null = null;
  private _minAmountB: string | null = null;
  private _memo: SorokitMemo | null = null;
  private _horizonUrl: string;
  private _networkPassphrase: string;
  private _sourcePublicKey: string;
  private _autoFetchSequence: boolean = true;

  /**
   * Constructs a new LiquidityPoolWithdrawBuilder.
   * @param sourcePublicKey The public key of the source account.
   * @param horizonUrl The Horizon server URL.
   * @param networkPassphrase The Stellar network passphrase.
   */
  constructor(
    sourcePublicKey: string,
    horizonUrl: string,
    networkPassphrase: string,
  ) {
    this._sourcePublicKey = sourcePublicKey;
    this._horizonUrl = horizonUrl;
    this._networkPassphrase = networkPassphrase;
  }

  /**
   * Sets the liquidity pool ID to withdraw from.
   * @param poolId The pool ID (64 lowercase hex characters).
   */
  poolId(poolId: string): this {
    this._poolId = poolId;
    return this;
  }

  /**
   * Sets the LP shares to burn.
   * @param amount The number of shares (positive decimal, max 7 decimals).
   */
  shares(amount: string): this {
    this._shares = amount;
    return this;
  }

  /**
   * Sets the minimum asset A return.
   * @param amount Minimum amount of asset A to receive (positive decimal, max 7 decimals).
   */
  minAmountA(amount: string): this {
    this._minAmountA = amount;
    return this;
  }

  /**
   * Sets the minimum asset B return.
   * @param amount Minimum amount of asset B to receive (positive decimal, max 7 decimals).
   */
  minAmountB(amount: string): this {
    this._minAmountB = amount;
    return this;
  }

  /**
   * Sets a memo for the transaction.
   * @param memo A valid Stellar memo.
   */
  memo(memo: SorokitMemo): this {
    this._memo = memo;
    return this;
  }

  /**
   * Enables or disables automatic sequence number fetching from Horizon.
   * @param enable If true, sequence is cached and reused; if false, always fetch fresh.
   */
  autoFetchSequence(enable: boolean): this {
    this._autoFetchSequence = enable;
    return this;
  }

  /**
   * Builds and returns the transaction XDR as a SorokitResult.
   * Validates all required parameters and returns an error if validation fails.
   */
  async build(): Promise<SorokitResult<string>> {
    // ── Pool ID validation ─────────────────────────────────────────────────────
    if (this._poolId === null) {
      return err(
        SorokitErrorCode.TX_BUILD_FAILED,
        "Pool ID is required. Call .poolId() first.",
      );
    }
    const poolIdResult = validatePoolId(this._poolId);
    if (poolIdResult.status === "error") return poolIdResult;

    // ── Shares amount validation ───────────────────────────────────────────────
    if (this._shares === null) {
      return err(
        SorokitErrorCode.TX_BUILD_FAILED,
        "Share amount is required. Call .shares() first.",
      );
    }
    const sharesResult = validatePoolAmount("shares", this._shares);
    if (sharesResult.status === "error") return sharesResult;

    // ── Min amount A validation ────────────────────────────────────────────────
    if (this._minAmountA === null) {
      return err(
        SorokitErrorCode.TX_BUILD_FAILED,
        "Minimum amount A is required. Call .minAmountA() first.",
      );
    }
    const minAResult = validatePoolAmount("minAmountA", this._minAmountA);
    if (minAResult.status === "error") return minAResult;

    // ── Min amount B validation ────────────────────────────────────────────────
    if (this._minAmountB === null) {
      return err(
        SorokitErrorCode.TX_BUILD_FAILED,
        "Minimum amount B is required. Call .minAmountB() first.",
      );
    }
    const minBResult = validatePoolAmount("minAmountB", this._minAmountB);
    if (minBResult.status === "error") return minBResult;

    // ── Build transaction ──────────────────────────────────────────────────────
    try {
      const useCache = this._autoFetchSequence;
      let sourceAccount:
        | Account
        | Awaited<ReturnType<Horizon.Server["loadAccount"]>>;

      if (useCache) {
        const cached = getSequenceCacheEntry(this._sourcePublicKey);
        if (cached) {
          sourceAccount = cached;
        } else {
          const server = new Horizon.Server(this._horizonUrl);
          sourceAccount = await server.loadAccount(this._sourcePublicKey);
        }
      } else {
        const server = new Horizon.Server(this._horizonUrl);
        sourceAccount = await server.loadAccount(this._sourcePublicKey);
      }

      const builder = new TransactionBuilder(sourceAccount, {
        fee: BASE_FEE,
        networkPassphrase: this._networkPassphrase,
      })
        .addOperation(
          Operation.liquidityPoolWithdraw({
            liquidityPoolId: this._poolId,
            amount: this._shares,
            minAmountA: this._minAmountA,
            minAmountB: this._minAmountB,
          }),
        )
        .setTimeout(DEFAULT_TX_TIMEOUT_SECONDS);

      if (this._memo) {
        builder.addMemo(this._memo);
      }

      const tx = builder.build();

      if (useCache) {
        updateSequenceCache(
          this._sourcePublicKey,
          sourceAccount.sequenceNumber(),
        );
      }

      return ok(tx.toXDR());
    } catch (cause) {
      return err(
        SorokitErrorCode.TX_BUILD_FAILED,
        describeTransactionBuildFailure("liquidity pool withdraw", cause),
        cause,
      );
    }
  }
}

/**
 * Factory function to create a new LiquidityPoolWithdrawBuilder.
 * @param sourcePublicKey The public key of the source account.
 * @param horizonUrl The Horizon server URL.
 * @param networkPassphrase The Stellar network passphrase.
 * @returns A new builder instance ready for configuration.
 */
export function createLiquidityPoolWithdrawBuilder(
  sourcePublicKey: string,
  horizonUrl: string,
  networkPassphrase: string,
): LiquidityPoolWithdrawBuilder {
  return new LiquidityPoolWithdrawBuilder(
    sourcePublicKey,
    horizonUrl,
    networkPassphrase,
  );
}

// ─── Deposit builder ──────────────────────────────────────────────────────────

/**
 * Validates a positive decimal price (no 7-decimal restriction since prices
 * are ratios and may require more precision).
 */
function validatePoolPrice(label: string, price: string): SorokitResult<void> {
  if (typeof price !== "string" || price.trim() === "") {
    return err(SorokitErrorCode.TX_BUILD_FAILED, `${label} is required.`);
  }
  const num = parseFloat(price);
  if (isNaN(num) || num <= 0) {
    return err(
      SorokitErrorCode.TX_BUILD_FAILED,
      `${label} must be a positive number, got: "${price}".`,
    );
  }
  if (!/^\d+\.?\d*$/.test(price)) {
    return err(
      SorokitErrorCode.TX_BUILD_FAILED,
      `${label} has an invalid format: "${price}". Expected a positive decimal number.`,
    );
  }
  return ok(undefined);
}

/**
 * Builder class for liquidity pool deposit transactions.
 * Provides a fluent interface for constructing deposits with slippage protection.
 */
export class LiquidityPoolDepositBuilder {
  private _poolId: string | null = null;
  private _maxAmountA: string | null = null;
  private _maxAmountB: string | null = null;
  private _minPrice: string | null = null;
  private _maxPrice: string | null = null;
  private _memo: SorokitMemo | null = null;
  private _horizonUrl: string;
  private _networkPassphrase: string;
  private _sourcePublicKey: string;
  private _autoFetchSequence: boolean = true;

  /**
   * Constructs a new LiquidityPoolDepositBuilder.
   * @param sourcePublicKey The public key of the source account.
   * @param horizonUrl The Horizon server URL.
   * @param networkPassphrase The Stellar network passphrase.
   */
  constructor(
    sourcePublicKey: string,
    horizonUrl: string,
    networkPassphrase: string,
  ) {
    this._sourcePublicKey = sourcePublicKey;
    this._horizonUrl = horizonUrl;
    this._networkPassphrase = networkPassphrase;
  }

  /**
   * Sets the liquidity pool ID to deposit into.
   * @param poolId The pool ID (64 hex characters).
   */
  poolId(poolId: string): this {
    this._poolId = poolId;
    return this;
  }

  /**
   * Sets the maximum amount of asset A to deposit.
   * @param amount Maximum amount of asset A (positive decimal, max 7 decimals).
   */
  maxAmountA(amount: string): this {
    this._maxAmountA = amount;
    return this;
  }

  /**
   * Sets the maximum amount of asset B to deposit.
   * @param amount Maximum amount of asset B (positive decimal, max 7 decimals).
   */
  maxAmountB(amount: string): this {
    this._maxAmountB = amount;
    return this;
  }

  /**
   * Sets the minimum acceptable price.
   * @param price Minimum price (positive decimal).
   */
  minPrice(price: string): this {
    this._minPrice = price;
    return this;
  }

  /**
   * Sets the maximum acceptable price.
   * @param price Maximum price (positive decimal).
   */
  maxPrice(price: string): this {
    this._maxPrice = price;
    return this;
  }

  /**
   * Sets a memo for the transaction.
   * @param memo A valid Stellar memo.
   */
  memo(memo: SorokitMemo): this {
    this._memo = memo;
    return this;
  }

  /**
   * Enables or disables automatic sequence number fetching from Horizon.
   * @param enable If true, sequence is cached and reused; if false, always fetch fresh.
   */
  autoFetchSequence(enable: boolean): this {
    this._autoFetchSequence = enable;
    return this;
  }

  /**
   * Builds and returns the transaction XDR as a SorokitResult.
   * Validates all required parameters and returns an error if validation fails.
   */
  async build(): Promise<SorokitResult<string>> {
    // ── Pool ID validation ─────────────────────────────────────────────────────
    if (this._poolId === null) {
      return err(
        SorokitErrorCode.TX_BUILD_FAILED,
        "Pool ID is required. Call .poolId() first.",
      );
    }
    const poolIdResult = validatePoolId(this._poolId);
    if (poolIdResult.status === "error") return poolIdResult;

    // ── Max amount A validation ────────────────────────────────────────────────
    if (this._maxAmountA === null) {
      return err(
        SorokitErrorCode.TX_BUILD_FAILED,
        "Maximum amount A is required. Call .maxAmountA() first.",
      );
    }
    const maxAResult = validatePoolAmount("maxAmountA", this._maxAmountA);
    if (maxAResult.status === "error") return maxAResult;

    // ── Max amount B validation ────────────────────────────────────────────────
    if (this._maxAmountB === null) {
      return err(
        SorokitErrorCode.TX_BUILD_FAILED,
        "Maximum amount B is required. Call .maxAmountB() first.",
      );
    }
    const maxBResult = validatePoolAmount("maxAmountB", this._maxAmountB);
    if (maxBResult.status === "error") return maxBResult;

    // ── Min price validation ───────────────────────────────────────────────────
    if (this._minPrice === null) {
      return err(
        SorokitErrorCode.TX_BUILD_FAILED,
        "Minimum price is required. Call .minPrice() first.",
      );
    }
    const minPriceResult = validatePoolPrice("minPrice", this._minPrice);
    if (minPriceResult.status === "error") return minPriceResult;

    // ── Max price validation ───────────────────────────────────────────────────
    if (this._maxPrice === null) {
      return err(
        SorokitErrorCode.TX_BUILD_FAILED,
        "Maximum price is required. Call .maxPrice() first.",
      );
    }
    const maxPriceResult = validatePoolPrice("maxPrice", this._maxPrice);
    if (maxPriceResult.status === "error") return maxPriceResult;

    if (parseFloat(this._minPrice) > parseFloat(this._maxPrice)) {
      return err(
        SorokitErrorCode.TX_BUILD_FAILED,
        `minPrice (${this._minPrice}) must not exceed maxPrice (${this._maxPrice}).`,
      );
    }

    // ── Build transaction ──────────────────────────────────────────────────────
    try {
      const useCache = this._autoFetchSequence;
      let sourceAccount:
        | Account
        | Awaited<ReturnType<Horizon.Server["loadAccount"]>>;

      if (useCache) {
        const cached = getSequenceCacheEntry(this._sourcePublicKey);
        if (cached) {
          sourceAccount = cached;
        } else {
          const server = new Horizon.Server(this._horizonUrl);
          sourceAccount = await server.loadAccount(this._sourcePublicKey);
        }
      } else {
        const server = new Horizon.Server(this._horizonUrl);
        sourceAccount = await server.loadAccount(this._sourcePublicKey);
      }

      const builder = new TransactionBuilder(sourceAccount, {
        fee: BASE_FEE,
        networkPassphrase: this._networkPassphrase,
      })
        .addOperation(
          Operation.liquidityPoolDeposit({
            liquidityPoolId: this._poolId,
            maxAmountA: this._maxAmountA,
            maxAmountB: this._maxAmountB,
            minPrice: this._minPrice,
            maxPrice: this._maxPrice,
          }),
        )
        .setTimeout(DEFAULT_TX_TIMEOUT_SECONDS);

      if (this._memo) {
        builder.addMemo(this._memo);
      }

      const tx = builder.build();

      if (useCache) {
        updateSequenceCache(
          this._sourcePublicKey,
          sourceAccount.sequenceNumber(),
        );
      }

      return ok(tx.toXDR());
    } catch (cause) {
      return err(
        SorokitErrorCode.TX_BUILD_FAILED,
        describeTransactionBuildFailure("liquidity pool deposit", cause),
        cause,
      );
    }
  }
}

/**
 * Factory function to create a new LiquidityPoolDepositBuilder.
 * @param sourcePublicKey The public key of the source account.
 * @param horizonUrl The Horizon server URL.
 * @param networkPassphrase The Stellar network passphrase.
 * @returns A new builder instance ready for configuration.
 */
export function createLiquidityPoolDepositBuilder(
  sourcePublicKey: string,
  horizonUrl: string,
  networkPassphrase: string,
): LiquidityPoolDepositBuilder {
  return new LiquidityPoolDepositBuilder(
    sourcePublicKey,
    horizonUrl,
    networkPassphrase,
  );
}

// ─── Pool state & math helpers ────────────────────────────────────────────────

/**
 * Snapshot of a liquidity pool's reserves and fee.
 */
export interface LiquidityPoolState {
  poolId: string;
  reserves: Array<{ asset: string; amount: string }>;
  feeBps: number;
  totalShares: string;
  totalTrustlines?: number;
}

/**
 * Fetches the current state (reserves and fee) of a liquidity pool from Horizon.
 * @param horizonUrl The Horizon server URL.
 * @param poolId The 64-character hex pool ID.
 */
export async function fetchLiquidityPoolState(
  horizonUrl: string,
  poolId: string,
): Promise<SorokitResult<LiquidityPoolState>> {
  const poolIdResult = validatePoolId(poolId);
  if (poolIdResult.status === "error") return poolIdResult;

  try {
    const server = new Horizon.Server(horizonUrl);
    const pool = await server.liquidityPools().liquidityPoolId(poolId).call();
    const record = pool as unknown as {
      id: string;
      fee_bp?: number;
      total_shares?: string;
      total_trustlines?: string | number;
      reserves?: Array<{
        asset: string;
        amount: string;
      }>;
    };

    const reserves = (record.reserves ?? []).map((r) => ({
      asset: r.asset,
      amount: r.amount,
    }));

    return ok({
      poolId: record.id ?? poolId,
      reserves,
      feeBps: record.fee_bp ?? 30,
      totalShares: record.total_shares ?? "0",
      totalTrustlines:
        record.total_trustlines !== undefined
          ? Number(record.total_trustlines)
          : undefined,
    });
  } catch (cause) {
    return err(
      SorokitErrorCode.TX_BUILD_FAILED,
      describeTransactionBuildFailure("liquidity pool state fetch", cause),
      cause,
    );
  }
}

/**
 * Calculates the proportional LP shares minted for a deposit.
 *
 * Shares = totalShares * min(depositA / reserveA, depositB / reserveB)
 *
 * @param depositA Amount of asset A being deposited.
 * @param depositB Amount of asset B being deposited.
 * @param reserveA Current reserve of asset A.
 * @param reserveB Current reserve of asset B.
 * @param totalShares Current total LP shares outstanding.
 * @returns The number of shares, rounded down to 7 decimal places.
 */
export function calculatePoolShares(
  depositA: string,
  depositB: string,
  reserveA: string,
  reserveB: string,
  totalShares: string,
): SorokitResult<string> {
  const values = { depositA, depositB, reserveA, reserveB, totalShares };
  for (const [key, value] of Object.entries(values)) {
    const num = parseFloat(value);
    if (isNaN(num) || num < 0) {
      return err(
        SorokitErrorCode.TX_BUILD_FAILED,
        `${key} must be a non-negative number, got: "${value}".`,
      );
    }
  }
  const rA = parseFloat(reserveA);
  const rB = parseFloat(reserveB);
  if (rA <= 0 || rB <= 0) {
    return err(
      SorokitErrorCode.TX_BUILD_FAILED,
      "Pool reserves must be greater than zero to calculate shares.",
    );
  }
  const ratioA = parseFloat(depositA) / rA;
  const ratioB = parseFloat(depositB) / rB;
  const ratio = Math.min(ratioA, ratioB);
  const shares = ratio * parseFloat(totalShares);
  // Round down to 7 decimal places to avoid over-minting.
  const floored = Math.floor(shares * 1e7) / 1e7;
  return ok(floored.toFixed(7));
}

/**
 * Calculates slippage bounds for an expected amount.
 *
 * @param amount The expected amount as a decimal string.
 * @param toleranceBps Slippage tolerance in basis points (e.g. 50 = 0.5%).
 * @returns min and max amounts as decimal strings (7 decimal places).
 */
export function calculateSlippageBounds(
  amount: string,
  toleranceBps: number,
): SorokitResult<{ min: string; max: string }> {
  const num = parseFloat(amount);
  if (isNaN(num) || num <= 0) {
    return err(
      SorokitErrorCode.TX_BUILD_FAILED,
      `amount must be a positive number, got: "${amount}".`,
    );
  }
  if (!Number.isFinite(toleranceBps) || toleranceBps < 0 || toleranceBps > 10_000) {
    return err(
      SorokitErrorCode.TX_BUILD_FAILED,
      `toleranceBps must be between 0 and 10000, got: ${toleranceBps}.`,
    );
  }
  const factor = toleranceBps / 10_000;
  const min = num * (1 - factor);
  const max = num * (1 + factor);
  return ok({
    min: Math.max(0, min).toFixed(7),
    max: max.toFixed(7),
  });
}

// ─── Pool tracker ─────────────────────────────────────────────────────────────

/**
 * Tracks liquidity pool state and LP share balances for one or more pools.
 */
export class LiquidityPoolTracker {
  private _pools = new Map<string, LiquidityPoolState>();
  private _shares = new Map<string, Map<string, string>>();

  /**
   * Records the latest state of a pool.
   */
  recordPoolState(state: LiquidityPoolState): void {
    this._pools.set(state.poolId, state);
  }

  /**
   * Returns the recorded state for a pool, if any.
   */
  getPoolState(poolId: string): LiquidityPoolState | undefined {
    return this._pools.get(poolId);
  }

  /**
   * Records an LP share balance for an account in a pool.
   */
  recordShares(poolId: string, account: string, shares: string): void {
    let poolShares = this._shares.get(poolId);
    if (!poolShares) {
      poolShares = new Map<string, string>();
      this._shares.set(poolId, poolShares);
    }
    poolShares.set(account, shares);
  }

  /**
   * Returns the recorded LP share balance for an account in a pool.
   */
  getShares(poolId: string, account: string): string | undefined {
    return this._shares.get(poolId)?.get(account);
  }

  /**
   * Returns all recorded share balances for a pool.
   */
  getPoolShares(poolId: string): Record<string, string> {
    const poolShares = this._shares.get(poolId);
    if (!poolShares) return {};
    return Object.fromEntries(poolShares.entries());
  }

  /**
   * Clears all recorded state and share balances.
   */
  clear(): void {
    this._pools.clear();
    this._shares.clear();
  }
}

/**
 * Helper to build an Asset from a canonical string ("native" or "CODE:ISSUER").
 */
export function assetFromString(asset: string): Asset {
  if (asset === "native") return Asset.native();
  const [code, issuer] = asset.split(":");
  return new Asset(code, issuer);
}
