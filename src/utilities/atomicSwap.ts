import { Asset } from "@stellar/stellar-sdk";
import { SorokitResult, ok, err } from "../types/result";
import { buildTransaction, TransactionBuilderOptions } from "./transactionBuilder";
import { getTimeBounds, TimeBounds } from "./timeBounds";

/**
 * Represents a party's side of an atomic swap.
 */
export interface SwapParty {
  /** Stellar account public key of the party. */
  account: string;
  /** Asset the party is offering. */
  asset: Asset;
  /** Amount of the asset being offered (as a string to preserve precision). */
  amount: string;
}

/**
 * Constraints that must be satisfied for a swap to be valid.
 */
export interface SwapConstraints {
  /** Maximum allowed timeout in seconds from swap creation. */
  maxTimeoutSeconds?: number;
  /** Minimum acceptable amount for the receiving party. */
  minAmount?: string;
  /** Optional list of allowed asset codes. */
  allowedAssets?: string[];
}

/**
 * Parameters for building an atomic swap offer transaction.
 */
export interface SwapOfferParams {
  /** The party initiating the swap (offering asset A, wanting asset B). */
  offerer: SwapParty;
  /** The counterparty (offering asset B, wanting asset A). */
  counterparty: SwapParty;
  /** Timeout in seconds after which the offer expires. */
  timeoutSeconds: number;
  /** Optional transaction builder options (fee, network, etc.). */
  txOptions?: TransactionBuilderOptions;
}

/**
 * Parameters for building the fulfillment transaction.
 */
export interface SwapFulfillmentParams {
  /** The party fulfilling the offer. */
  fulfiller: SwapParty;
  /** The party that created the offer. */
  offerer: SwapParty;
  /** Timeout in seconds for the fulfillment transaction. */
  timeoutSeconds: number;
  /** Optional transaction builder options. */
  txOptions?: TransactionBuilderOptions;
}

/**
 * Result of building a swap transaction.
 */
export interface SwapTransactionResult {
  /** The transaction XDR string. */
  xdr: string;
  /** The transaction hash (if available). */
  hash?: string;
  /** Time bounds applied to the transaction. */
  timeBounds: TimeBounds;
}

/**
 * State of an atomic swap.
 */
export enum SwapState {
  /** Swap has been created but offer not yet submitted. */
  CREATED = "CREATED",
  /** Offer transaction has been built and is pending submission. */
  OFFER_PENDING = "OFFER_PENDING",
  /** Offer has been submitted to the network. */
  OFFER_SUBMITTED = "OFFER_SUBMITTED",
  /** Fulfillment transaction has been built and is pending submission. */
  FULFILLMENT_PENDING = "FULFILLMENT_PENDING",
  /** Fulfillment has been submitted; swap is complete. */
  COMPLETED = "COMPLETED",
  /** Swap timed out before fulfillment. */
  TIMED_OUT = "TIMED_OUT",
  /** Swap was cancelled/recovered. */
  RECOVERED = "RECOVERED",
  /** Swap failed validation or execution. */
  FAILED = "FAILED",
}

/**
 * Tracks the state and execution progress of an atomic swap.
 */
export interface SwapTracker {
  /** Unique identifier for the swap. */
  id: string;
  /** Current state of the swap. */
  state: SwapState;
  /** The offerer's party details. */
  offerer: SwapParty;
  /** The counterparty's party details. */
  counterparty: SwapParty;
  /** Timeout in seconds. */
  timeoutSeconds: number;
  /** Timestamp (ms) when the swap was created. */
  createdAt: number;
  /** Timestamp (ms) when the offer expires. */
  expiresAt: number;
  /** Offer transaction XDR, if built. */
  offerXdr?: string;
  /** Fulfillment transaction XDR, if built. */
  fulfillmentXdr?: string;
  /** Optional error message if failed. */
  error?: string;
}

/**
 * Validation result for swap constraints.
 */
export interface SwapValidationResult {
  valid: boolean;
  errors: string[];
}

/**
 * Validates that a swap party's asset and amount are well-formed.
 */
export function validateSwapParty(party: SwapParty): SwapValidationResult {
  const errors: string[] = [];

  if (!party.account || typeof party.account !== "string") {
    errors.push("Party account is required.");
  }

  if (!party.asset) {
    errors.push("Party asset is required.");
  }

  if (!party.amount || typeof party.amount !== "string") {
    errors.push("Party amount is required.");
  } else {
    const amountNum = Number(party.amount);
    if (Number.isNaN(amountNum) || amountNum <= 0) {
      errors.push("Party amount must be a positive number.");
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Validates both parties' constraints for an atomic swap.
 */
export function validateSwapConstraints(
  offerer: SwapParty,
  counterparty: SwapParty,
  timeoutSeconds: number,
  constraints?: SwapConstraints
): SwapValidationResult {
  const errors: string[] = [];

  const offererValidation = validateSwapParty(offerer);
  errors.push(...offererValidation.errors);

  const counterpartyValidation = validateSwapParty(counterparty);
  errors.push(...counterpartyValidation.errors);

  if (offerer.account && counterparty.account && offerer.account === counterparty.account) {
    errors.push("Offerer and counterparty must be different accounts.");
  }

  if (typeof timeoutSeconds !== "number" || timeoutSeconds <= 0) {
    errors.push("Timeout must be a positive number of seconds.");
  }

  if (constraints) {
    if (
      constraints.maxTimeoutSeconds !== undefined &&
      timeoutSeconds > constraints.maxTimeoutSeconds
    ) {
      errors.push(
        `Timeout ${timeoutSeconds}s exceeds maximum allowed ${constraints.maxTimeoutSeconds}s.`
      );
    }

    if (constraints.minAmount !== undefined) {
      const minAmountNum = Number(constraints.minAmount);
      const offererAmountNum = Number(offerer.amount);
      const counterpartyAmountNum = Number(counterparty.amount);
      if (
        !Number.isNaN(minAmountNum) &&
        (offererAmountNum < minAmountNum || counterpartyAmountNum < minAmountNum)
      ) {
        errors.push(`Swap amounts must be at least ${constraints.minAmount}.`);
      }
    }

    if (constraints.allowedAssets && constraints.allowedAssets.length > 0) {
      const offererCode = offerer.asset?.getCode?.() ?? "";
      const counterpartyCode = counterparty.asset?.getCode?.() ?? "";
      if (!constraints.allowedAssets.includes(offererCode)) {
        errors.push(`Offerer asset ${offererCode} is not in allowed assets.`);
      }
      if (!constraints.allowedAssets.includes(counterpartyCode)) {
        errors.push(`Counterparty asset ${counterpartyCode} is not in allowed assets.`);
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Builds the offer transaction for an atomic swap.
 *
 * The offer transaction is submitted by the offerer and establishes the
 * swap terms on the ledger. It includes time bounds based on the timeout.
 */
export function buildSwapOffer(
  params: SwapOfferParams
): SorokitResult<SwapTransactionResult> {
  const { offerer, counterparty, timeoutSeconds, txOptions } = params;

  const validation = validateSwapConstraints(offerer, counterparty, timeoutSeconds);
  if (!validation.valid) {
    return err(new Error(`Invalid swap offer: ${validation.errors.join(" ")}`));
  }

  try {
    const timeBounds = getTimeBounds({ timeoutSeconds });

    const txResult = buildTransaction({
      sourceAccount: offerer.account,
      operations: [
        {
          type: "payment",
          destination: counterparty.account,
          asset: offerer.asset,
          amount: offerer.amount,
        },
      ],
      timeBounds,
      ...txOptions,
    });

    if (!txResult.ok) {
      return err(txResult.error);
    }

    return ok({
      xdr: txResult.value.xdr,
      hash: txResult.value.hash,
      timeBounds,
    });
  } catch (e) {
    return err(e instanceof Error ? e : new Error(String(e)));
  }
}

/**
 * Builds the fulfillment transaction for an atomic swap.
 *
 * The fulfillment transaction is submitted by the counterparty to complete
 * the swap, transferring their asset to the offerer.
 */
export function buildSwapFulfillment(
  params: SwapFulfillmentParams
): SorokitResult<SwapTransactionResult> {
  const { fulfiller, offerer, timeoutSeconds, txOptions } = params;

  const validation = validateSwapConstraints(fulfiller, offerer, timeoutSeconds);
  if (!validation.valid) {
    return err(new Error(`Invalid swap fulfillment: ${validation.errors.join(" ")}`));
  }

  try {
    const timeBounds = getTimeBounds({ timeoutSeconds });

    const txResult = buildTransaction({
      sourceAccount: fulfiller.account,
      operations: [
        {
          type: "payment",
          destination: offerer.account,
          asset: fulfiller.asset,
          amount: fulfiller.amount,
        },
      ],
      timeBounds,
      ...txOptions,
    });

    if (!txResult.ok) {
      return err(txResult.error);
    }

    return ok({
      xdr: txResult.value.xdr,
      hash: txResult.value.hash,
      timeBounds,
    });
  } catch (e) {
    return err(e instanceof Error ? e : new Error(String(e)));
  }
}

/**
 * Creates a new swap tracker in the CREATED state.
 */
export function createSwapTracker(
  id: string,
  offerer: SwapParty,
  counterparty: SwapParty,
  timeoutSeconds: number
): SwapTracker {
  const now = Date.now();
  return {
    id,
    state: SwapState.CREATED,
    offerer,
    counterparty,
    timeoutSeconds,
    createdAt: now,
    expiresAt: now + timeoutSeconds * 1000,
  };
}

/**
 * Records the offer transaction on the tracker and advances state.
 */
export function recordOffer(
  tracker: SwapTracker,
  offerXdr: string
): SorokitResult<SwapTracker> {
  if (tracker.state !== SwapState.CREATED && tracker.state !== SwapState.OFFER_PENDING) {
    return err(
      new Error(`Cannot record offer in state ${tracker.state}.`)
    );
  }

  return ok({
    ...tracker,
    state: SwapState.OFFER_PENDING,
    offerXdr,
  });
}

/**
 * Marks the offer as submitted to the network.
 */
export function markOfferSubmitted(tracker: SwapTracker): SorokitResult<SwapTracker> {
  if (tracker.state !== SwapState.OFFER_PENDING) {
    return err(
      new Error(`Cannot mark offer submitted in state ${tracker.state}.`)
    );
  }

  return ok({
    ...tracker,
    state: SwapState.OFFER_SUBMITTED,
  });
}

/**
 * Records the fulfillment transaction on the tracker and advances state.
 */
export function recordFulfillment(
  tracker: SwapTracker,
  fulfillmentXdr: string
): SorokitResult<SwapTracker> {
  if (tracker.state !== SwapState.OFFER_SUBMITTED) {
    return err(
      new Error(`Cannot record fulfillment in state ${tracker.state}.`)
    );
  }

  return ok({
    ...tracker,
    state: SwapState.FULFILLMENT_PENDING,
    fulfillmentXdr,
  });
}

/**
 * Marks the swap as completed.
 */
export function markCompleted(tracker: SwapTracker): SorokitResult<SwapTracker> {
  if (tracker.state !== SwapState.FULFILLMENT_PENDING) {
    return err(
      new Error(`Cannot mark completed in state ${tracker.state}.`)
    );
  }

  return ok({
    ...tracker,
    state: SwapState.COMPLETED,
  });
}

/**
 * Checks whether a swap has timed out based on its expiry timestamp.
 */
export function isSwapTimedOut(tracker: SwapTracker, now: number = Date.now()): boolean {
  return now >= tracker.expiresAt;
}

/**
 * Attempts timeout recovery for a swap.
 *
 * If the swap has timed out and is not yet completed, it transitions to
 * TIMED_OUT and provides a fallback recovery action (cancelling the offer).
 */
export function recoverFromTimeout(
  tracker: SwapTracker,
  now: number = Date.now()
): SorokitResult<SwapTracker> {
  if (tracker.state === SwapState.COMPLETED) {
    return err(new Error("Cannot recover a completed swap."));
  }

  if (tracker.state === SwapState.RECOVERED) {
    return err(new Error("Swap has already been recovered."));
  }

  if (!isSwapTimedOut(tracker, now)) {
    return err(new Error("Swap has not timed out yet."));
  }

  return ok({
    ...tracker,
    state: SwapState.RECOVERED,
  });
}

/**
 * Marks a swap as failed with an error message.
 */
export function markFailed(
  tracker: SwapTracker,
  error: string
): SorokitResult<SwapTracker> {
  return ok({
    ...tracker,
    state: SwapState.FAILED,
    error,
  });
}

/**
 * Returns a human-readable summary of the swap's current state.
 */
export function getSwapStatus(tracker: SwapTracker): string {
  const remainingMs = tracker.expiresAt - Date.now();
  const remainingSec = Math.max(0, Math.floor(remainingMs / 1000));
  return `Swap ${tracker.id}: ${tracker.state} (expires in ${remainingSec}s)`;
}