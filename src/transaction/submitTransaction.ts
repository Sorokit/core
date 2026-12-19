import { Horizon, TransactionBuilder, Keypair, FeeBumpTransaction, StrKey } from "@stellar/stellar-sdk";
import { ok, err, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";
import {
  checkMainnetSafety,
  isNetworkConnectivityError,
  isTimeoutError,
  isXdrInvalidError,
  retryWithBackoff,
  toMessage,
} from "../shared";
import type { MainnetSafetyOptions, SorokitLogger } from "../shared";
import type { TransactionResult } from "./types";
import { dispatchTransactionEvent } from "./webhooks";
import type { SorokitCache } from "../shared/cache";
import { DEFAULT_TX_CACHE_TTL_MS } from "../shared/constants";
import { createHorizonServer, createSorobanServer } from "../shared/serverFactory";
import { CircuitBreakerRegistry } from "../network/circuitBreaker";
import { mapHorizonErrorLegacy, isSequenceError } from "../shared/horizonErrorMapper";
import { mapHorizonError } from "../shared/errorMapping";
import { traceTransactionSubmit, type TelemetrySpan } from "../performance/telemetry";
import { invalidateAccount } from "../account/getAccount";
import { invalidateSequenceCacheEntry } from "./buildTransaction";

// Shared circuit breaker registry for Horizon operations
const horizonCircuitBreaker = new CircuitBreakerRegistry({
  failureThreshold: 5,
  recoveryWindowMs: 30_000,
});

// ── #569: XDR Replay Protection ───────────────────────────────────────────────
//
// In-process registry of successfully-submitted transaction hashes.
// Keyed by "<horizonUrl>|<txHash>" so separate networks are independent.
// Entries are stored with their submission timestamp so callers can detect
// how long ago the duplicate was submitted.
//
// This covers the most dangerous case: the same signed XDR being re-submitted
// within the same process lifetime (e.g. a double-click, a retry loop that
// fires before the previous call resolves, or a copied XDR being reused).
// Cross-process and cross-session protection is enforced by Horizon's
// sequence-number ledger rules — this layer is a fast client-side guard.

interface ReplayRecord {
  submittedAt: number;   // Unix ms
  hash: string;
  groupId: string;
}

const _submittedHashes = new Map<string, ReplayRecord>();
const _inFlightGroups = new Set<string>();

/** Key used to namespace replay entries per Horizon endpoint. */
function replayKey(horizonUrl: string, txHash: string): string {
  return `${horizonUrl}|${txHash}`;
}

/**
 * Register a transaction hash as successfully submitted.
 * Automatically prunes entries older than `ttlMs` on every write to keep
 * memory bounded. Defaults to 5 minutes, which is well past Stellar's
 * transaction timeout window.
 */
function registerSubmitted(horizonUrl: string, txHash: string, groupId = txHash, ttlMs = 300_000): void {
  const now = Date.now();
  // Prune stale entries before inserting
  for (const [key, record] of _submittedHashes) {
    if (now - record.submittedAt > ttlMs) _submittedHashes.delete(key);
  }
  _submittedHashes.set(replayKey(horizonUrl, txHash), { submittedAt: now, hash: txHash, groupId });
}

/**
 * Returns the replay record for a previously-submitted hash, or undefined
 * when no match is found (or the entry has expired).
 */
function getReplayRecord(horizonUrl: string, txHash: string, ttlMs = 300_000): ReplayRecord | undefined {
  const record = _submittedHashes.get(replayKey(horizonUrl, txHash));
  if (!record) return undefined;
  if (Date.now() - record.submittedAt > ttlMs) {
    _submittedHashes.delete(replayKey(horizonUrl, txHash));
    return undefined;
  }
  return record;
}

/** Snapshot of the in-process replay-protection registry (for observability/tests). */
export interface ReplayProtectionStats {
  /** Number of transaction hashes currently tracked. */
  trackedHashes: number;
  /** The tracked entries, including the Horizon endpoint they were submitted to. */
  entries: Array<{ horizonUrl: string; hash: string; groupId: string; submittedAt: number }>;
}

/**
 * Clear every entry from the in-process replay-protection registry.
 *
 * This is a test/reset helper — comparable to `clearThrottlingState` elsewhere
 * in the SDK. It only affects this process; Horizon's own sequence-number rules
 * remain the authoritative cross-process/replay guard.
 */
export function clearReplayProtection(): void {
  _submittedHashes.clear();
  _inFlightGroups.clear();
}

/** Inspect the in-process replay-protection registry (for observability/tests). */
export function getReplayProtectionStats(): ReplayProtectionStats {
  const entries = Array.from(_submittedHashes.entries()).map(([key, record]) => {
    const separator = key.indexOf("|");
    return {
      horizonUrl: separator === -1 ? key : key.slice(0, separator),
      hash: record.hash,
      groupId: record.groupId,
      submittedAt: record.submittedAt,
    };
  });
  return { trackedHashes: entries.length, entries };
}

function describeSubmissionFailure(cause: unknown): string {
  if (isXdrInvalidError(cause)) {
    return `Transaction submission failed because the signed XDR is malformed: ${toMessage(cause)}`;
  }
  if (isTimeoutError(cause)) {
    return `Transaction submission timed out while contacting Horizon: ${toMessage(cause)}`;
  }
  if (isNetworkConnectivityError(cause)) {
    return `Transaction submission failed due to network connectivity: ${toMessage(cause)}`;
  }
  return `Transaction submission failed: ${toMessage(cause)}`;
}

/**
 * Verify that signatures in the parsed transaction were made for the given
 * networkPassphrase by checking the source account's signature hint.
 * Returns true when a mismatch is detected (signatures don't verify for this network).
 * Returns false when the check passes or cannot be performed (falls back to Horizon).
 */
function detectNetworkPassphraseMismatch(
  tx: ReturnType<typeof TransactionBuilder.fromXDR>,
  networkPassphrase: string,
): boolean {
  const source = tx instanceof FeeBumpTransaction ? tx.feeSource : tx.source;

  if (!source) return false;

  // Extract the inner G-address from muxed accounts (M...)
  let sourceAccountId = source;
  if (source.startsWith("M")) {
    try {
      sourceAccountId = StrKey.encodeEd25519PublicKey(
        StrKey.decodeMed25519PublicKey(source).subarray(0, 32),
      );
    } catch {
      // If muxed account decoding fails, fall back to Horizon validation
      return false;
    }
  }

  try {
    const keypair = Keypair.fromPublicKey(sourceAccountId);
    const expectedHash = tx.hash();
    const hint = keypair.rawPublicKey().slice(-4);

    for (const decoratedSig of tx.signatures) {
      if (!decoratedSig.hint().equals(hint)) continue;
      // This signature claims to be from the source account.
      // If it doesn't verify for the given network, the transaction was signed for a different network.
      try {
        if (!keypair.verify(expectedHash, decoratedSig.signature())) return true;
      } catch {
        return true;
      }
    }
  } catch {
    // If key parsing or verification fails in an unexpected way, fall through.
  }

  return false;
}

/**
 * Submit a signed transaction XDR to the Stellar network via Horizon.
 *
 * Validates the network passphrase before submission so that testnet/mainnet
 * mismatches are caught client-side rather than with an unhelpful Horizon error.
 * Retries on transient network failures with exponential back-off.
 * When a `cache` is provided, a successful result is stored keyed by the
 * transaction hash to allow fast idempotent re-checks via `getTransactionStatus`.
 *
 * @param horizonUrl        - Base URL of the Horizon server.
 * @param networkPassphrase - Network passphrase used to sign the transaction.
 * @param signedXdr         - Signed transaction XDR produced by `signTransaction`.
 * @param cache             - Optional cache for deduplication and status look-ups.
 * @returns `ok(TransactionResult)` on success, or `error(TX_SUBMIT_FAILED)` on failure.
 *
 * @example
 * const result = await submitTransaction(horizonUrl, networkPassphrase, signedXdr);
 * if (result.status === "ok") {
 *   console.log("Confirmed in ledger", result.data.ledger);
 * }
 */
export async function submitTransaction(
  horizonUrl: string,
  networkPassphrase: string,
  signedXdr: string,
  cache?: SorokitCache,
  options?: MainnetSafetyOptions & { signal?: AbortSignal | undefined },
): Promise<SorokitResult<TransactionResult>> {
  return traceTransactionSubmit((span) =>
    submitTransactionImpl(horizonUrl, networkPassphrase, signedXdr, span, cache, options),
  );
}

async function submitTransactionImpl(
  horizonUrl: string,
  networkPassphrase: string,
  signedXdr: string,
  span: TelemetrySpan | undefined,
  cache?: SorokitCache,
  options?: MainnetSafetyOptions & { signal?: AbortSignal | undefined },
): Promise<SorokitResult<TransactionResult>> {
  if (isXdrInvalidError(signedXdr)) {
    return err(
      SorokitErrorCode.TX_SUBMIT_FAILED,
      "Transaction submission failed because the signed XDR is malformed.",
      signedXdr,
    );
  }

  const safetyCheck = checkMainnetSafety(signedXdr, networkPassphrase, options);
  if (safetyCheck.status === "error") {
    return safetyCheck;
  }

  let txHash: string | undefined;
  let replayGroupId: string | undefined;
  let parsedTx: unknown;

  try {
    const tx = TransactionBuilder.fromXDR(signedXdr, networkPassphrase);
    parsedTx = tx;
    try {
      // Only needed to label webhook events on failure paths; never let hash
      // computation itself fail a submission.
      txHash = tx.hash().toString("hex");
    } catch {
      txHash = undefined;
    }

    try {
      replayGroupId = tx instanceof FeeBumpTransaction
        ? tx.innerTransaction.hash().toString("hex")
        : txHash;
    } catch {
      replayGroupId = txHash;
    }

    if (detectNetworkPassphraseMismatch(tx, networkPassphrase)) {
      const isMuxed = (tx instanceof FeeBumpTransaction ? tx.feeSource : tx.source)?.startsWith("M");
      const message = isMuxed
        ? `Network passphrase mismatch: the muxed account transaction was signed for a different network. Expected: "${networkPassphrase}".`
        : `Network passphrase mismatch: the transaction was signed for a different network. Expected: "${networkPassphrase}".`;
      return err(
        SorokitErrorCode.TX_SUBMIT_FAILED,
        message,
      );
    }

    // ── #569: XDR Replay Protection ───────────────────────────────────────────
    // Reject duplicate XDR submissions within the same process lifetime.
    // This guards against double-clicks, retry loops, and copied XDRs being
    // reused — catastrophic for payment operations.
    if (replayGroupId) {
      const duplicate = getReplayRecord(horizonUrl, replayGroupId) ??
        (txHash ? getReplayRecord(horizonUrl, txHash) : undefined);
      if (duplicate) {
        const ageSeconds = Math.round((Date.now() - duplicate.submittedAt) / 1000);
        return err(
          SorokitErrorCode.TX_SUBMIT_FAILED,
          `Replay protection: this transaction (hash: ${txHash}) was already ` +
            `submitted to this network ${ageSeconds}s ago. ` +
            `Resubmitting the same signed XDR would create a duplicate transaction. ` +
            `Build and sign a new transaction if you want to retry the operation.`,
        );
      }
      const groupKey = replayKey(horizonUrl, replayGroupId);
      if (_inFlightGroups.has(groupKey)) {
        return err(
          SorokitErrorCode.TX_SUBMIT_FAILED,
          `Replay protection: a submission for transaction group ${replayGroupId} is already in flight.`,
        );
      }
      _inFlightGroups.add(groupKey);
    }

    const response = await horizonCircuitBreaker.call(horizonUrl, async () => {
      return await retryWithBackoff(async () => {
        const server = createHorizonServer(horizonUrl, options);
        return await server.submitTransaction(tx);
      });
    });

    // Invalidate cached/inflight getAccount sequence state for the source account (#752)
    invalidateSubmittedTxAccounts(tx, horizonUrl);

    const result: TransactionResult = {
      hash: response.hash,
      status: "success",
      ledger: response.ledger,
      envelopeXdr: response.envelope_xdr,
      resultXdr: response.result_xdr,
    };

    if (cache) {
      cache.set(`tx:${response.hash}`, result, DEFAULT_TX_CACHE_TTL_MS);
    }

    // Register in the replay-protection registry so the same XDR cannot be
    // submitted again within the TTL window.
    registerSubmitted(horizonUrl, response.hash, replayGroupId ?? response.hash);
    if (replayGroupId && replayGroupId !== response.hash) {
      registerSubmitted(horizonUrl, replayGroupId, replayGroupId);
    }

    // Horizon's synchronous submit returns after ledger inclusion, so a
    // success is both "submitted" and "confirmed". Fire-and-forget: webhook
    // delivery never blocks or fails the submission result.
    dispatchTransactionEvent("tx_submitted", result);
    dispatchTransactionEvent("tx_confirmed", result);

    span?.setAttribute("transaction.hash", result.hash);
    span?.setStatus("ok");
    return ok(result);
  } catch (cause) {
    if (parsedTx) {
      invalidateSubmittedTxAccounts(parsedTx, horizonUrl);
      // #836: a sequence-related submission failure (e.g. tx_bad_seq) means
      // the build-time autoFetchSequence cache is now stale for this
      // account. Invalidate it so the next build is forced to fetch a fresh
      // sequence from Horizon instead of reusing the bad one and cascading
      // into further tx_bad_seq failures.
      if (isSequenceError(cause)) {
        invalidateSequenceCacheAccounts(parsedTx);
      }
    }
    const mapped = mapHorizonErrorLegacy(cause, {
      resource: "transaction",
      fallbackCode: SorokitErrorCode.TX_SUBMIT_FAILED,
    });
    // Use the new structured mapper for the message when status/body are available.
    const responseBody = cause !== null && typeof cause === "object"
      ? (cause as Record<string, unknown>)["response"] as Record<string, unknown> | undefined
      : undefined;
    const responseStatus = typeof responseBody?.["status"] === "number" ? responseBody["status"] as number : undefined;
    const responseData = responseStatus !== undefined ? responseBody?.["data"] : undefined;
    const structuredMessage = responseStatus !== undefined
      ? mapHorizonError(responseStatus, responseData).message
      : undefined;
    span?.recordError(cause);
    if (txHash) {
      // A Horizon timeout leaves the transaction outcome unknown (it may
      // still make it into a ledger), so it is reported as pending timeout
      // rather than failed.
      const timedOut = isTimeoutError(cause);
      dispatchTransactionEvent(timedOut ? "tx_timeout" : "tx_failed", {
        hash: txHash,
        status: timedOut ? "pending" : "failed",
      });
    }
    return err(
      mapped.code,
      mapped.code === SorokitErrorCode.TX_SUBMIT_FAILED
        ? describeSubmissionFailure(cause)
        : structuredMessage ?? mapped.message,
      cause,
      undefined,
      mapped.recovery ? { recovery: mapped.recovery } : undefined,
    );
  } finally {
    if (replayGroupId) _inFlightGroups.delete(replayKey(horizonUrl, replayGroupId));
  }
}

/** Extract the set of source-account public keys (muxed accounts resolved to G...) from a tx. */
function extractSourceAccounts(tx: unknown): Set<string> {
  const accounts = new Set<string>();
  if (tx instanceof FeeBumpTransaction) {
    if (tx.feeSource) accounts.add(tx.feeSource);
    if (tx.innerTransaction?.source) accounts.add(tx.innerTransaction.source);
  } else if (tx && typeof tx === "object" && "source" in tx && typeof (tx as any).source === "string") {
    accounts.add((tx as any).source);
  }
  return accounts;
}

/** Resolve a (possibly muxed `M...`) account id to its underlying `G...` key. */
function resolveSourceKey(acc: string): string {
  if (!acc.startsWith("M")) return acc;
  try {
    return StrKey.encodeEd25519PublicKey(
      StrKey.decodeMed25519PublicKey(acc).subarray(0, 32),
    );
  } catch {
    return acc;
  }
}

/**
 * Invalidate cached and in-flight sequence fetches for all source accounts
 * involved in the submitted transaction (#752).
 */
function invalidateSubmittedTxAccounts(tx: unknown, horizonUrl: string): void {
  try {
    for (const acc of extractSourceAccounts(tx)) {
      const sourceKey = resolveSourceKey(acc);
      invalidateAccount(sourceKey, horizonUrl);
      if (acc !== sourceKey) {
        invalidateAccount(acc, horizonUrl);
      }
    }
  } catch {
    // Ignore invalidation errors during submit
  }
}

/**
 * Invalidate the build-time `autoFetchSequence` cache entry for every source
 * account in the transaction (#836). Separate from `invalidateSubmittedTxAccounts`
 * (which targets the `getAccount` cache) because it only applies when the
 * failure is sequence-related.
 */
function invalidateSequenceCacheAccounts(tx: unknown): void {
  try {
    for (const acc of extractSourceAccounts(tx)) {
      const sourceKey = resolveSourceKey(acc);
      invalidateSequenceCacheEntry(sourceKey);
      if (acc !== sourceKey) {
        invalidateSequenceCacheEntry(acc);
      }
    }
  } catch {
    // Ignore invalidation errors during submit
  }
}
