/**
 * Trustline Manager — safe, opinionated trustline lifecycle utilities (#1091).
 *
 * Sits above the low-level `validateTrustline` / `getBulkTrustlines` /
 * `buildBulkTrustlineTransaction` primitives and adds:
 *
 * - Issuer allow-list validation before creation
 * - Limit recommendations and low-limit warnings
 * - Duplicate detection (avoid paying the base reserve twice)
 * - Safe-removal checks (warn when a trustline still carries a balance)
 * - Account-level trustline auditing
 */

import { StrKey } from "@stellar/stellar-sdk";
import { createHorizonServer } from "../shared/serverFactory";
import { err, ok, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";
import { isNotFoundError, toMessage } from "../shared";

// ─── Constants ────────────────────────────────────────────────────────────────

/**
 * Stellar's minimum trustline limit expressed in XLM-equivalent stroops.
 * Limits below this are almost certainly a configuration mistake.
 */
export const TRUSTLINE_MINIMUM_RECOMMENDED_LIMIT = "1";

/**
 * Default recommended limit when no asset-specific recommendation exists.
 * Large enough to hold meaningful balances, small enough not to alarm auditors.
 */
export const TRUSTLINE_DEFAULT_RECOMMENDED_LIMIT = "100000000";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface TrustlineAsset {
  /** Asset code, e.g. "USDC", "EURC". */
  code: string;
  /**
   * Asset issuer G-address.
   * Required for all non-native assets; `null` / `undefined` only for XLM.
   */
  issuer: string | null;
}

export type TrustlineWarningCode =
  | "LOW_LIMIT"
  | "BELOW_MINIMUM_LIMIT"
  | "TRUSTLINE_EXISTS"
  | "BALANCE_WILL_BE_LOST"
  | "UNTRUSTED_ISSUER"
  | "ISSUER_NOT_VALIDATED";

export interface TrustlineWarning {
  code: TrustlineWarningCode;
  message: string;
}

/** Full result from a creation pre-flight check. */
export interface TrustlineCreationCheck {
  asset: TrustlineAsset;
  /** Whether the trustline already exists for this account. */
  alreadyExists: boolean;
  /** Current balance on the trustline (null if it does not yet exist). */
  existingBalance: string | null;
  /** Current limit on the trustline (null if it does not yet exist). */
  existingLimit: string | null;
  /** Recommended limit to use when creating/updating the trustline. */
  recommendedLimit: string;
  /** Non-fatal warnings about the proposed configuration. */
  warnings: TrustlineWarning[];
}

/** Full result from a removal pre-flight check. */
export interface TrustlineRemovalCheck {
  asset: TrustlineAsset;
  /** Whether the trustline currently exists for this account. */
  exists: boolean;
  /** Current balance — if non-zero, removing will fail on-chain. */
  currentBalance: string | null;
  /** True if the account still has a non-zero balance on this trustline. */
  hasBalance: boolean;
  /** Non-fatal warnings about the proposed removal. */
  warnings: TrustlineWarning[];
  /**
   * Whether it is safe to proceed with on-chain removal.
   * `false` when the account still holds a balance on this trustline —
   * the network rejects such a remove operation.
   */
  safeToRemove: boolean;
}

/** A single entry in the trustline audit report. */
export interface TrustlineAuditEntry {
  assetCode: string;
  assetIssuer: string | null;
  balance: string;
  limit: string | null;
  /** True if the balance is at or above 90 % of the limit. */
  nearLimit: boolean;
  /** True if the balance is zero (trustline is unused). */
  unused: boolean;
  /** Whether the issuer appears in the configured allow-list. */
  issuerTrusted: boolean | null;
}

/** Summary produced by `auditTrustlines`. */
export interface TrustlineAuditReport {
  accountId: string;
  entries: TrustlineAuditEntry[];
  totalTrustlines: number;
  unusedCount: number;
  nearLimitCount: number;
  untrustedCount: number;
}

export interface TrustlineManagerConfig {
  /** Horizon base URL. */
  horizonUrl: string;
  /**
   * Optional allow-list of trusted issuer G-addresses.
   * When provided, issuer validation is enforced during creation checks and
   * flagged as `UNTRUSTED_ISSUER` or `ISSUER_NOT_VALIDATED` in audit reports.
   */
  trustedIssuers?: string[];
  /**
   * Per-asset recommended limits, keyed by `"<CODE>:<ISSUER>"` or just `"<CODE>"`.
   * Falls back to `TRUSTLINE_DEFAULT_RECOMMENDED_LIMIT` when not found.
   */
  recommendedLimits?: Record<string, string>;
}

// ─── Internal helpers ─────────────────────────────────────────────────────────

function parseBalance(raw: string | null | undefined): number {
  if (!raw) return 0;
  return parseFloat(raw);
}

function isNativeAsset(asset: TrustlineAsset): boolean {
  return asset.code.toUpperCase() === "XLM";
}

function validateIssuerAddress(issuer: string): boolean {
  return StrKey.isValidEd25519PublicKey(issuer);
}

// ─── TrustlineManager ─────────────────────────────────────────────────────────

/**
 * High-level trustline lifecycle manager.
 *
 * ```ts
 * const mgr = createTrustlineManager({ horizonUrl: "https://..." });
 *
 * // Check before creating
 * const check = await mgr.checkCreation(publicKey, { code: "USDC", issuer: "GA5..." });
 * if (check.status === "ok" && !check.data.alreadyExists) {
 *   // proceed to buildBulkTrustlineTransaction(...)
 * }
 *
 * // Audit all trustlines on an account
 * const audit = await mgr.auditTrustlines(publicKey);
 * ```
 */
export class TrustlineManager {
  private readonly _horizonUrl: string;
  private readonly _trustedIssuers: Set<string>;
  private readonly _recommendedLimits: Record<string, string>;

  constructor(config: TrustlineManagerConfig) {
    if (!config.horizonUrl) {
      throw new RangeError("TrustlineManager: horizonUrl is required");
    }
    this._horizonUrl = config.horizonUrl;
    this._trustedIssuers = new Set(config.trustedIssuers ?? []);
    this._recommendedLimits = config.recommendedLimits ?? {};
  }

  // ── Recommended limit ───────────────────────────────────────────────────────

  /**
   * Return the recommended limit for a given asset.
   * Looks up `"<CODE>:<ISSUER>"` first, then `"<CODE>"`, then falls back to
   * the module-level default.
   */
  getRecommendedLimit(asset: TrustlineAsset): string {
    if (asset.issuer) {
      const specific = this._recommendedLimits[`${asset.code}:${asset.issuer}`];
      if (specific) return specific;
    }
    const byCode = this._recommendedLimits[asset.code];
    if (byCode) return byCode;
    return TRUSTLINE_DEFAULT_RECOMMENDED_LIMIT;
  }

  // ── Issuer validation ───────────────────────────────────────────────────────

  /**
   * Check whether an issuer G-address is on the trusted allow-list.
   * Returns `null` when no allow-list is configured (validation is disabled).
   */
  isIssuerTrusted(issuer: string): boolean | null {
    if (this._trustedIssuers.size === 0) return null;
    return this._trustedIssuers.has(issuer);
  }

  // ── Creation pre-flight ─────────────────────────────────────────────────────

  /**
   * Run a full creation pre-flight check for a single trustline.
   *
   * Checks:
   * 1. Valid public key and issuer address format.
   * 2. Whether a trustline already exists (avoids wasting base reserve).
   * 3. Issuer allow-list (if configured).
   * 4. Proposed limit vs. the recommended limit.
   */
  async checkCreation(
    publicKey: string,
    asset: TrustlineAsset,
    proposedLimit?: string,
  ): Promise<SorokitResult<TrustlineCreationCheck>> {
    // ── Input validation ──────────────────────────────────────────────────────
    if (!StrKey.isValidEd25519PublicKey(publicKey)) {
      return err(
        SorokitErrorCode.INVALID_ADDRESS,
        `Invalid account address: ${publicKey}`,
      );
    }

    if (!isNativeAsset(asset)) {
      if (!asset.issuer || !validateIssuerAddress(asset.issuer)) {
        return err(
          SorokitErrorCode.VALIDATION,
          `Invalid or missing issuer address for asset ${asset.code}: "${asset.issuer}"`,
        );
      }
    }

    const warnings: TrustlineWarning[] = [];
    const recommendedLimit = this.getRecommendedLimit(asset);

    // ── Issuer allow-list check ───────────────────────────────────────────────
    if (!isNativeAsset(asset) && asset.issuer) {
      const trusted = this.isIssuerTrusted(asset.issuer);
      if (trusted === false) {
        warnings.push({
          code: "UNTRUSTED_ISSUER",
          message: `Issuer ${asset.issuer} for ${asset.code} is not on the trusted issuers list.`,
        });
      }
      // null means no allow-list configured — no warning needed
    }

    // ── Proposed limit checks ─────────────────────────────────────────────────
    if (proposedLimit !== undefined) {
      const proposed = parseFloat(proposedLimit);
      const minimum = parseFloat(TRUSTLINE_MINIMUM_RECOMMENDED_LIMIT);
      const recommended = parseFloat(recommendedLimit);

      if (Number.isFinite(proposed)) {
        if (proposed < minimum) {
          warnings.push({
            code: "BELOW_MINIMUM_LIMIT",
            message: `Proposed limit ${proposedLimit} is below the recommended minimum of ${TRUSTLINE_MINIMUM_RECOMMENDED_LIMIT}. The trustline may not be able to hold any balance.`,
          });
        } else if (proposed < recommended) {
          warnings.push({
            code: "LOW_LIMIT",
            message: `Proposed limit ${proposedLimit} is lower than the recommended limit of ${recommendedLimit} for ${asset.code}. Consider increasing it to avoid being unable to receive full payments.`,
          });
        }
      }
    }

    // ── Horizon look-up ───────────────────────────────────────────────────────
    try {
      const server = createHorizonServer(this._horizonUrl);
      const account = await server.loadAccount(publicKey);

      let alreadyExists = false;
      let existingBalance: string | null = null;
      let existingLimit: string | null = null;

      if (isNativeAsset(asset)) {
        // Native XLM always "exists" — no trustline needed.
        const nativeLine = account.balances.find(
          (b: any) => b.asset_type === "native",
        );
        alreadyExists = nativeLine !== undefined;
        existingBalance = nativeLine ? (nativeLine as any).balance : null;
        existingLimit = null;
      } else {
        for (const balance of account.balances) {
          if ((balance as any).asset_type === "native") continue;
          const line = balance as any;
          if (
            line.asset_code === asset.code &&
            line.asset_issuer === asset.issuer
          ) {
            alreadyExists = true;
            existingBalance = line.balance;
            existingLimit = line.limit;
            break;
          }
        }
      }

      if (alreadyExists) {
        warnings.push({
          code: "TRUSTLINE_EXISTS",
          message: `A trustline for ${asset.code} (issuer: ${asset.issuer ?? "native"}) already exists on this account with a balance of ${existingBalance ?? "0"} and limit ${existingLimit ?? "none"}.`,
        });
      }

      return ok({
        asset,
        alreadyExists,
        existingBalance,
        existingLimit,
        recommendedLimit,
        warnings,
      });
    } catch (cause) {
      return err(
        isNotFoundError(cause)
          ? SorokitErrorCode.ACCOUNT_NOT_FOUND
          : SorokitErrorCode.ACCOUNT_FETCH_FAILED,
        isNotFoundError(cause)
          ? `Account not found: ${publicKey}`
          : `Failed to load account ${publicKey}: ${toMessage(cause)}`,
        cause,
      );
    }
  }

  // ── Removal pre-flight ──────────────────────────────────────────────────────

  /**
   * Run a safety check before removing a trustline.
   *
   * Warns (and sets `safeToRemove = false`) when the account still holds a
   * non-zero balance on the trustline — the Stellar network will reject such
   * a removal operation.
   */
  async checkRemoval(
    publicKey: string,
    asset: TrustlineAsset,
  ): Promise<SorokitResult<TrustlineRemovalCheck>> {
    if (!StrKey.isValidEd25519PublicKey(publicKey)) {
      return err(
        SorokitErrorCode.INVALID_ADDRESS,
        `Invalid account address: ${publicKey}`,
      );
    }

    if (!isNativeAsset(asset)) {
      if (!asset.issuer || !validateIssuerAddress(asset.issuer)) {
        return err(
          SorokitErrorCode.VALIDATION,
          `Invalid or missing issuer address for asset ${asset.code}: "${asset.issuer}"`,
        );
      }
    }

    const warnings: TrustlineWarning[] = [];

    try {
      const server = createHorizonServer(this._horizonUrl);
      const account = await server.loadAccount(publicKey);

      let exists = false;
      let currentBalance: string | null = null;

      if (isNativeAsset(asset)) {
        // The native XLM "trustline" can never be removed — always flag this.
        const nativeLine = account.balances.find(
          (b: any) => b.asset_type === "native",
        );
        exists = nativeLine !== undefined;
        currentBalance = nativeLine ? (nativeLine as any).balance : null;
      } else {
        for (const balance of account.balances) {
          if ((balance as any).asset_type === "native") continue;
          const line = balance as any;
          if (
            line.asset_code === asset.code &&
            line.asset_issuer === asset.issuer
          ) {
            exists = true;
            currentBalance = line.balance;
            break;
          }
        }
      }

      const hasBalance =
        currentBalance !== null && parseBalance(currentBalance) > 0;

      if (hasBalance) {
        warnings.push({
          code: "BALANCE_WILL_BE_LOST",
          message: `The trustline for ${asset.code} still has a balance of ${currentBalance}. Remove or send the balance before removing the trustline, otherwise the operation will be rejected by the network.`,
        });
      }

      return ok({
        asset,
        exists,
        currentBalance,
        hasBalance,
        warnings,
        safeToRemove: exists && !hasBalance,
      });
    } catch (cause) {
      return err(
        isNotFoundError(cause)
          ? SorokitErrorCode.ACCOUNT_NOT_FOUND
          : SorokitErrorCode.ACCOUNT_FETCH_FAILED,
        isNotFoundError(cause)
          ? `Account not found: ${publicKey}`
          : `Failed to load account ${publicKey}: ${toMessage(cause)}`,
        cause,
      );
    }
  }

  // ── Audit ───────────────────────────────────────────────────────────────────

  /**
   * Produce a full trustline audit report for an account.
   *
   * Reports every trustline with:
   * - Current balance and limit
   * - Whether the balance is near the limit (≥ 90 %)
   * - Whether the trustline is completely unused (zero balance)
   * - Whether the issuer appears on the trusted allow-list
   */
  async auditTrustlines(
    publicKey: string,
  ): Promise<SorokitResult<TrustlineAuditReport>> {
    if (!StrKey.isValidEd25519PublicKey(publicKey)) {
      return err(
        SorokitErrorCode.INVALID_ADDRESS,
        `Invalid account address: ${publicKey}`,
      );
    }

    try {
      const server = createHorizonServer(this._horizonUrl);
      const account = await server.loadAccount(publicKey);

      const entries: TrustlineAuditEntry[] = [];

      for (const balance of account.balances) {
        const b = balance as any;
        const isNative = b.asset_type === "native";
        const code: string = isNative ? "XLM" : b.asset_code;
        const issuer: string | null = isNative ? null : b.asset_issuer;
        const bal: string = b.balance ?? "0";
        const limit: string | null = isNative ? null : b.limit ?? null;

        const balNum = parseBalance(bal);
        const limNum = limit !== null ? parseFloat(limit) : null;

        const nearLimit =
          limNum !== null && limNum > 0 ? balNum / limNum >= 0.9 : false;
        const unused = balNum === 0;

        let issuerTrusted: boolean | null = null;
        if (!isNative && issuer) {
          issuerTrusted = this.isIssuerTrusted(issuer);
        }

        entries.push({
          assetCode: code,
          assetIssuer: issuer,
          balance: bal,
          limit,
          nearLimit,
          unused,
          issuerTrusted,
        });
      }

      const unusedCount = entries.filter((e) => e.unused && e.assetCode !== "XLM").length;
      const nearLimitCount = entries.filter((e) => e.nearLimit).length;
      const untrustedCount = entries.filter((e) => e.issuerTrusted === false).length;

      return ok({
        accountId: publicKey,
        entries,
        totalTrustlines: entries.filter((e) => e.assetCode !== "XLM").length,
        unusedCount,
        nearLimitCount,
        untrustedCount,
      });
    } catch (cause) {
      return err(
        isNotFoundError(cause)
          ? SorokitErrorCode.ACCOUNT_NOT_FOUND
          : SorokitErrorCode.ACCOUNT_FETCH_FAILED,
        isNotFoundError(cause)
          ? `Account not found: ${publicKey}`
          : `Failed to load account ${publicKey}: ${toMessage(cause)}`,
        cause,
      );
    }
  }
}

// ─── Factory ──────────────────────────────────────────────────────────────────

/**
 * Create a `TrustlineManager` instance.
 *
 * @example
 * ```ts
 * const mgr = createTrustlineManager({
 *   horizonUrl: "https://horizon-testnet.stellar.org",
 *   trustedIssuers: ["GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN"],
 * });
 * ```
 */
export function createTrustlineManager(
  config: TrustlineManagerConfig,
): TrustlineManager {
  return new TrustlineManager(config);
}
