import { Asset, BASE_FEE, Horizon, Keypair, Operation, StrKey, TransactionBuilder } from "@stellar/stellar-sdk";
import type { ResolvedNetworkConfig } from "../shared/types";
import { err, ok, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";
import { buildTimeLockTransaction } from "./timelock";

export type EscrowAction = "release" | "refund" | "dispute";
export type EscrowState = "pending" | "released" | "refunded" | "disputed" | "expired";

export interface EscrowTiming {
  releaseAfter: number;
  refundAfter?: number;
  minReleaseTime?: number;
  maxReleaseTime?: number;
}

export interface EscrowParams extends EscrowTiming {
  buyer: string;
  seller: string;
  assetCode?: string;
  assetIssuer?: string;
  amount: string;
  action?: EscrowAction;
  state?: EscrowState;
  fee?: string;
  sequenceNumber?: string;
}

export interface EscrowValidation {
  valid: boolean;
  action: EscrowAction;
  timelock: { releaseAfter: number; refundAfter?: number };
}

const DEFAULT_MIN_RELEASE_SECONDS = 60;
const DEFAULT_MAX_RELEASE_SECONDS = 30 * 24 * 60 * 60;

function invalid(message: string): SorokitResult<never> {
  return err(SorokitErrorCode.TX_BUILD_FAILED, message);
}

function validateAddress(value: string, name: string): string | null {
  if (!value || !StrKey.isValidEd25519PublicKey(value)) return `${name} must be a valid Stellar public key.`;
  return null;
}

export function validateEscrow(
  params: EscrowParams,
  nowSeconds = Math.floor(Date.now() / 1000),
): SorokitResult<EscrowValidation> {
  for (const [value, name] of [[params.buyer, "buyer"], [params.seller, "seller"]] as const) {
    const addressError = validateAddress(value, name);
    if (addressError) return invalid(addressError);
  }
  if (params.buyer === params.seller) return invalid("buyer and seller must be different accounts.");
  const amount = Number(params.amount);
  if (!Number.isFinite(amount) || amount <= 0) return invalid("Escrow amount must be positive.");
  if (!Number.isInteger(params.releaseAfter) || params.releaseAfter <= nowSeconds)
    return invalid("releaseAfter must be a future Unix timestamp.");
  const minRelease = params.minReleaseTime ?? nowSeconds + DEFAULT_MIN_RELEASE_SECONDS;
  const maxRelease = params.maxReleaseTime ?? nowSeconds + DEFAULT_MAX_RELEASE_SECONDS;
  if (params.releaseAfter < minRelease || params.releaseAfter > maxRelease)
    return invalid("releaseAfter is outside the configured timelock window.");
  if (params.refundAfter !== undefined) {
    if (!Number.isInteger(params.refundAfter) || params.refundAfter <= params.releaseAfter)
      return invalid("refundAfter must be later than releaseAfter.");
  }
  const action = params.action ?? "release";
  const state = params.state ?? "pending";
  if (state !== "pending") return invalid(`Cannot ${action} escrow from ${state} state.`);
  return ok({ valid: true, action, timelock: { releaseAfter: params.releaseAfter, ...(params.refundAfter !== undefined ? { refundAfter: params.refundAfter } : {}) } });
}

export function validateEscrowAction(
  state: EscrowState,
  action: EscrowAction,
  nowSeconds = Math.floor(Date.now() / 1000),
  releaseAfter?: number,
  refundAfter?: number,
): SorokitResult<void> {
  if (state !== "pending") return invalid(`Cannot ${action} escrow from ${state} state.`);
  if (action === "release" && releaseAfter !== undefined && nowSeconds < releaseAfter)
    return invalid("Escrow release timelock has not elapsed.");
  if (action === "refund" && refundAfter !== undefined && nowSeconds < refundAfter)
    return invalid("Escrow refund timelock has not elapsed.");
  return ok(undefined);
}

export async function buildEscrowTransaction(
  horizonUrl: string,
  networkConfig: ResolvedNetworkConfig,
  params: EscrowParams,
): Promise<SorokitResult<string>> {
  const validation = validateEscrow(params);
  if (validation.status === "error") return validation;
  const action = validation.data.action;
  const transition = validateEscrowAction(params.state ?? "pending", action, Math.floor(Date.now() / 1000), params.releaseAfter, params.refundAfter);
  if (transition.status === "error") return transition;
  if (action === "dispute") return invalid("Dispute actions require an escrow contract or multisignature workflow and cannot be a direct payment.");
  const destination = action === "release" ? params.seller : params.buyer;
  const minTime = action === "release" ? params.releaseAfter : params.refundAfter;
  if (minTime === undefined) return invalid(`refundAfter is required for ${action}.`);
  try {
    const server = new Horizon.Server(horizonUrl);
    const sourceAccount = await server.loadAccount(params.buyer);
    const asset = !params.assetCode || params.assetCode.toUpperCase() === "XLM"
      ? Asset.native()
      : params.assetIssuer && StrKey.isValidEd25519PublicKey(params.assetIssuer)
        ? new Asset(params.assetCode, params.assetIssuer)
        : null;
    if (!asset) return invalid("assetIssuer must be a valid Stellar public key for non-native assets.");
    const builder = new TransactionBuilder(sourceAccount, {
      fee: params.fee ?? BASE_FEE,
      networkPassphrase: networkConfig.networkPassphrase,
    }).addOperation(Operation.payment({ destination, asset, amount: params.amount }));
    builder.setTimebounds(minTime, 0);
    return ok(builder.build().toXDR());
  } catch (cause) {
    return err(SorokitErrorCode.TX_BUILD_FAILED, cause instanceof Error ? cause.message : String(cause), cause);
  }
}

export function createEscrowRelease(params: Omit<EscrowParams, "action">): EscrowParams {
  return { ...params, action: "release" };
}
export function createEscrowRefund(params: Omit<EscrowParams, "action">): EscrowParams {
  return { ...params, action: "refund" };
}
export function createEscrowDispute(params: Omit<EscrowParams, "action">): EscrowParams {
  return { ...params, action: "dispute" };
}

export function isEscrowExpired(timing: EscrowTiming, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  return timing.refundAfter !== undefined && nowSeconds >= timing.refundAfter;
}

export function isValidEscrowSecret(secret: string): boolean {
  try { return Keypair.fromSecret(secret).canSign(); } catch { return false; }
}

/** Average Stellar ledger close time in seconds (5s target). */
export const LEDGER_CLOSE_TIME_SECONDS = 5;

export interface EscrowTransactionParams extends EscrowParams {
  /** Future ledger number at which the escrow becomes executable. */
  releaseLedger?: number;
  /** Current ledger number, used to convert a ledger timelock into a timestamp. */
  currentLedger?: number;
  /** Optional duration (seconds) from now used when no ledger number is given. */
  releaseDurationSeconds?: number;
}

export interface EscrowExpiry {
  releaseAfter: number;
  refundAfter?: number;
  releaseLedger?: number;
  expiresAt: number;
}

export interface EarlyReleaseParams {
  escrow: EscrowParams;
  /** Signers that must co-sign the early release (multisig). */
  signers: string[];
  /** Required number of signers for the multisig threshold. */
  threshold: number;
  /** Optional ledger number for the early release timelock. */
  releaseLedger?: number;
  currentLedger?: number;
  nowSeconds?: number;
}

export interface EscrowRecord {
  id: string;
  buyer: string;
  seller: string;
  amount: string;
  assetCode?: string;
  assetIssuer?: string;
  state: EscrowState;
  releaseAfter: number;
  refundAfter?: number;
  expiresAt: number;
  createdAt: number;
  updatedAt: number;
  xdr?: string;
}

/**
 * Convert a ledger number or duration into an expiry timestamp using
 * ledger close-time estimates.
 */
export function calculateEscrowExpiry(
  timing: EscrowTiming & { releaseLedger?: number; currentLedger?: number; releaseDurationSeconds?: number },
  nowSeconds = Math.floor(Date.now() / 1000),
): SorokitResult<EscrowExpiry> {
  let releaseAfter = timing.releaseAfter;
  if (timing.releaseLedger !== undefined) {
    if (!Number.isInteger(timing.releaseLedger) || timing.releaseLedger <= 0)
      return invalid("releaseLedger must be a positive integer.");
    const currentLedger = timing.currentLedger ?? 0;
    if (timing.currentLedger !== undefined && timing.releaseLedger <= currentLedger)
      return invalid("releaseLedger must be a future ledger number.");
    const deltaLedgers = timing.releaseLedger - currentLedger;
    releaseAfter = nowSeconds + deltaLedgers * LEDGER_CLOSE_TIME_SECONDS;
  } else if (timing.releaseDurationSeconds !== undefined) {
    if (!Number.isFinite(timing.releaseDurationSeconds) || timing.releaseDurationSeconds <= 0)
      return invalid("releaseDurationSeconds must be positive.");
    releaseAfter = nowSeconds + Math.ceil(timing.releaseDurationSeconds);
  }
  if (!Number.isInteger(releaseAfter) || releaseAfter <= nowSeconds)
    return invalid("Escrow expiry must be in the future.");
  if (timing.refundAfter !== undefined && timing.refundAfter <= releaseAfter)
    return invalid("refundAfter must be later than releaseAfter.");
  const expiresAt = timing.refundAfter ?? releaseAfter;
  return ok({
    releaseAfter,
    ...(timing.refundAfter !== undefined ? { refundAfter: timing.refundAfter } : {}),
    ...(timing.releaseLedger !== undefined ? { releaseLedger: timing.releaseLedger } : {}),
    expiresAt,
  });
}

/**
 * Build a timelock escrow transaction. Uses a future ledger number when
 * provided, otherwise falls back to time bounds.
 */
export async function createEscrowTransaction(
  horizonUrl: string,
  networkConfig: ResolvedNetworkConfig,
  params: EscrowTransactionParams,
): Promise<SorokitResult<string>> {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const expiry = calculateEscrowExpiry(params, nowSeconds);
  if (expiry.status === "error") return expiry;
  const resolved: EscrowTransactionParams = {
    ...params,
    releaseAfter: expiry.data.releaseAfter,
    ...(expiry.data.refundAfter !== undefined ? { refundAfter: expiry.data.refundAfter } : {}),
  };
  if (params.releaseLedger !== undefined) {
    const timelock = await buildTimeLockTransaction(horizonUrl, networkConfig, {
      source: params.buyer,
      destination: params.seller,
      amount: params.amount,
      ...(params.assetCode ? { assetCode: params.assetCode } : {}),
      ...(params.assetIssuer ? { assetIssuer: params.assetIssuer } : {}),
      unlockLedger: params.releaseLedger,
      ...(params.fee ? { fee: params.fee } : {}),
    });
    if (timelock.status === "error") return timelock;
    return ok(timelock.data);
  }
  return buildEscrowTransaction(horizonUrl, networkConfig, resolved);
}

/**
 * Build an early release transaction that requires a multisig threshold
 * before the escrow timelock has elapsed.
 */
export async function earlyReleaseEscrow(
  horizonUrl: string,
  networkConfig: ResolvedNetworkConfig,
  params: EarlyReleaseParams,
): Promise<SorokitResult<string>> {
  const nowSeconds = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const { escrow, signers, threshold } = params;
  if (!Number.isInteger(threshold) || threshold < 1)
    return invalid("Multisig threshold must be at least 1.");
  if (!Array.isArray(signers) || signers.length < threshold)
    return invalid("Not enough signers to satisfy the multisig threshold.");
  const uniqueSigners = new Set(signers);
  if (uniqueSigners.size < threshold) return invalid("Signers must be unique to satisfy the threshold.");
  for (const signer of signers) {
    const addressError = validateAddress(signer, "signer");
    if (addressError) return invalid(addressError);
  }
  const validation = validateEscrow({ ...escrow, action: "release" }, nowSeconds);
  if (validation.status === "error") return validation;
  const expiry = calculateEscrowExpiry(
    {
      ...escrow,
      ...(params.releaseLedger !== undefined ? { releaseLedger: params.releaseLedger } : {}),
      ...(params.currentLedger !== undefined ? { currentLedger: params.currentLedger } : {}),
    },
    nowSeconds,
  );
  if (expiry.status === "error") return expiry;
  try {
    const server = new Horizon.Server(horizonUrl);
    const sourceAccount = await server.loadAccount(escrow.buyer);
    const asset = !escrow.assetCode || escrow.assetCode.toUpperCase() === "XLM"
      ? Asset.native()
      : escrow.assetIssuer && StrKey.isValidEd25519PublicKey(escrow.assetIssuer)
        ? new Asset(escrow.assetCode, escrow.assetIssuer)
        : null;
    if (!asset) return invalid("assetIssuer must be a valid Stellar public key for non-native assets.");
    const builder = new TransactionBuilder(sourceAccount, {
      fee: escrow.fee ?? BASE_FEE,
      networkPassphrase: networkConfig.networkPassphrase,
    })
      .addOperation(
        Operation.setOptions({
          masterWeight: 1,
          lowThreshold: threshold,
          medThreshold: threshold,
          highThreshold: threshold,
        }),
      )
      .addOperation(Operation.payment({ destination: escrow.seller, asset, amount: escrow.amount }));
    builder.setTimebounds(nowSeconds, 0);
    return ok(builder.build().toXDR());
  } catch (cause) {
    return err(SorokitErrorCode.TX_BUILD_FAILED, cause instanceof Error ? cause.message : String(cause), cause);
  }
}

/** Tracks escrow status and expiry for a set of escrows. */
export class EscrowTracker {
  private readonly records = new Map<string, EscrowRecord>();

  constructor(private readonly now: () => number = () => Math.floor(Date.now() / 1000)) {}

  register(id: string, params: EscrowParams, xdr?: string): SorokitResult<EscrowRecord> {
    if (!id) return invalid("Escrow id is required.");
    if (this.records.has(id)) return invalid(`Escrow ${id} is already registered.`);
    const nowSeconds = this.now();
    const expiry = calculateEscrowExpiry(params, nowSeconds);
    if (expiry.status === "error") return expiry;
    const record: EscrowRecord = {
      id,
      buyer: params.buyer,
      seller: params.seller,
      amount: params.amount,
      ...(params.assetCode ? { assetCode: params.assetCode } : {}),
      ...(params.assetIssuer ? { assetIssuer: params.assetIssuer } : {}),
      state: params.state ?? "pending",
      releaseAfter: expiry.data.releaseAfter,
      ...(expiry.data.refundAfter !== undefined ? { refundAfter: expiry.data.refundAfter } : {}),
      expiresAt: expiry.data.expiresAt,
      createdAt: nowSeconds,
      updatedAt: nowSeconds,
      ...(xdr ? { xdr } : {}),
    };
    this.records.set(id, record);
    return ok(record);
  }

  get(id: string): EscrowRecord | undefined {
    const record = this.records.get(id);
    if (!record) return undefined;
    return this.refresh(record);
  }

  list(): EscrowRecord[] {
    return [...this.records.values()].map((record) => this.refresh(record));
  }

  updateState(id: string, action: EscrowAction): SorokitResult<EscrowRecord> {
    const record = this.records.get(id);
    if (!record) return invalid(`Escrow ${id} not found.`);
    const nowSeconds = this.now();
    const transition = validateEscrowAction(
      record.state,
      action,
      nowSeconds,
      record.releaseAfter,
      record.refundAfter,
    );
    if (transition.status === "error") return transition;
    const nextState: EscrowState = action === "release" ? "released" : action === "refund" ? "refunded" : "disputed";
    const updated: EscrowRecord = { ...record, state: nextState, updatedAt: nowSeconds };
    this.records.set(id, updated);
    return ok(updated);
  }

  isExpired(id: string): boolean {
    const record = this.records.get(id);
    if (!record) return false;
    return this.now() >= record.expiresAt;
  }

  private refresh(record: EscrowRecord): EscrowRecord {
    if (record.state === "pending" && this.now() >= record.expiresAt) {
      const expired: EscrowRecord = { ...record, state: "expired", updatedAt: this.now() };
      this.records.set(record.id, expired);
      return expired;
    }
    return record;
  }
}
