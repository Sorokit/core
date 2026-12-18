/**
 * Transaction sponsorship builder (#974).
 *
 * Wraps operations in a `beginSponsoringFutureReserves` /
 * `endSponsoringFutureReserves` pair so that a sponsor account pays the
 * reserves for what those operations create (accounts, trustlines, offers,
 * data entries, ...) on behalf of another account.
 *
 * Requirements:
 * - The sponsor must be a valid `G...` account that exists on the network and
 *   holds enough XLM to cover the sponsored reserves.
 * - The sponsor and the sponsored account must both sign the final
 *   transaction (the sponsor authorises `begin`, the sponsored account
 *   authorises `end`). Any signatures on the original transaction are dropped,
 *   because wrapping changes its contents; sign the returned transaction again.
 * - The sponsor must differ from the sponsored account.
 * - Soroban operations (`invokeHostFunction`, `extendFootprintTtl`,
 *   `restoreFootprint`) cannot be combined with other operations, so they
 *   cannot be wrapped.
 *
 * This builds the transaction only; collecting the sponsor's approval is out of
 * scope. To have an account pay only the *network fee* of an existing signed
 * transaction, use `buildFeeBumpTransaction`.
 */

import {
  Account,
  Asset,
  MuxedAccount,
  Operation,
  StrKey,
  Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { ok, err, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";
import { isValidPublicKey } from "../shared/utils";
import { toMessage } from "../shared";

const SOROBAN_OPERATION_TYPES = new Set<string>([
  "invokeHostFunction",
  "extendFootprintTtl",
  "restoreFootprint",
]);

function operationAddress(op: xdr.Operation): string | undefined {
  const source = op.sourceAccount();
  if (!source) return undefined;
  const type = source.switch().name;
  if (type === "keyTypeEd25519") {
    return StrKey.encodeEd25519PublicKey(source.ed25519());
  }
  // Muxed source: the sponsored account is its underlying G... account.
  return StrKey.encodeEd25519PublicKey(source.med25519().ed25519());
}

function wrapOperations(
  operations: xdr.Operation[],
  sponsorKey: string,
  sponsoredKey: string,
): xdr.Operation[] {
  return [
    Operation.beginSponsoringFutureReserves({
      sponsoredId: sponsoredKey,
      source: sponsorKey,
    }),
    ...operations,
    Operation.endSponsoringFutureReserves({ source: sponsoredKey }),
  ];
}

function envelopeOperations(tx: Transaction): xdr.Operation[] {
  const envelope = tx.toEnvelope();
  return envelope.switch().name === "envelopeTypeTxV0"
    ? envelope.v0().tx().operations()
    : envelope.v1().tx().operations();
}

function isUsableOperation(op: xdr.Operation): boolean {
  return !SOROBAN_OPERATION_TYPES.has(op.body().switch().name);
}

/**
 * Sponsor the reserves of every operation in a transaction.
 *
 * Returns a new transaction (same source, memo, time/ledger bounds and
 * per-operation fee) whose operations are wrapped in a sponsorship pair with
 * `sponsorKey` as sponsor and the transaction source as the sponsored account.
 * The result is unsigned; the sponsor and the source must both sign it.
 *
 * @param tx         - Transaction to sponsor.
 * @param sponsorKey - `G...` address of the account paying the reserves.
 * @returns `ok(Transaction)`; `INVALID_ADDRESS` for a bad or identical sponsor,
 *          `INVALID_TRANSACTION` for an unsupported transaction,
 *          `TX_BUILD_FAILED` if the SDK rejects the rebuilt transaction.
 *
 * @example
 * const sponsored = sponsorTransaction(tx, "GSPONSOR...");
 * if (sponsored.status === "ok") {
 *   // sign with the sponsor and the original source, then submit
 * }
 */
export function sponsorTransaction(
  tx: Transaction,
  sponsorKey: string,
): SorokitResult<Transaction> {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  if (!sponsorKey || !isValidPublicKey(sponsorKey)) {
    return err(
      SorokitErrorCode.INVALID_ADDRESS,
      `Invalid sponsor address: ${sponsorKey}`,
    );
  }
  if (!(tx instanceof Transaction)) {
    return err(
      SorokitErrorCode.INVALID_TRANSACTION,
      "sponsorTransaction expects a Transaction (fee-bump transactions are not supported)",
    );
  }

  try {
    const baseSource = tx.source.startsWith("M")
      ? MuxedAccount.fromAddress(tx.source, "0").baseAccount().accountId()
      : tx.source;
    if (baseSource === sponsorKey) {
      return err(
        SorokitErrorCode.INVALID_ADDRESS,
        "Sponsor must differ from the transaction source account",
      );
    }

    const operations = envelopeOperations(tx);
    if (operations.length === 0) {
      return err(
        SorokitErrorCode.INVALID_TRANSACTION,
        "Cannot sponsor a transaction with no operations",
      );
    }
    if (!operations.every(isUsableOperation)) {
      return err(
        SorokitErrorCode.INVALID_TRANSACTION,
        "Soroban operations cannot be wrapped in a sponsorship",
      );
    }

    // The builder bumps the sequence number itself, so start one below.
    const sequence = (BigInt(tx.sequence) - 1n).toString();
    const source = tx.source.startsWith("M")
      ? MuxedAccount.fromAddress(tx.source, sequence)
      : new Account(tx.source, sequence);

    // Keep the per-operation fee; the total grows with the two added operations.
    const perOperationFee = Math.max(
      Math.floor(Number(tx.fee) / tx.operations.length),
      100,
    );

    const builder = new TransactionBuilder(source, {
      fee: String(perOperationFee),
      networkPassphrase: tx.networkPassphrase,
      memo: tx.memo,
      ...(tx.timeBounds ? { timebounds: tx.timeBounds } : {}),
      ...(tx.ledgerBounds ? { ledgerbounds: tx.ledgerBounds } : {}),
    });
    if (!tx.timeBounds) builder.setTimeout(0);

    for (const op of wrapOperations(operations, sponsorKey, baseSource)) {
      builder.addOperation(op);
    }
    return ok(builder.build());
  } catch (cause) {
    return err(
      SorokitErrorCode.TX_BUILD_FAILED,
      `Failed to build sponsored transaction: ${toMessage(cause)}`,
      cause,
    );
  }
}

/**
 * Sponsor the reserves of a single operation.
 *
 * Returns `[beginSponsoring, op, endSponsoring]`, ready to be added to a
 * transaction in order. The sponsored account is `sponsoredKey` when given,
 * otherwise the operation's own source account.
 *
 * @param op          - Operation to sponsor.
 * @param sponsorKey  - `G...` address of the account paying the reserves.
 * @param sponsoredKey - `G...` address of the sponsored account. Required when
 *                       `op` has no source account of its own.
 * @returns `ok(xdr.Operation[])`; `INVALID_ADDRESS` for a bad or identical
 *          sponsor or an unresolvable sponsored account, `INVALID_TRANSACTION`
 *          for a Soroban operation.
 *
 * @example
 * const op = Operation.changeTrust({ asset, source: "GUSER..." });
 * const wrapped = sponsorOperation(op, "GSPONSOR...");
 * if (wrapped.status === "ok") wrapped.data.forEach((o) => builder.addOperation(o));
 */
export function sponsorOperation(
  op: xdr.Operation,
  sponsorKey: string,
  sponsoredKey?: string,
): SorokitResult<xdr.Operation[]> {
  if (!sponsorKey || !isValidPublicKey(sponsorKey)) {
    return err(
      SorokitErrorCode.INVALID_ADDRESS,
      `Invalid sponsor address: ${sponsorKey}`,
    );
  }
  try {
    if (!isUsableOperation(op)) {
      return err(
        SorokitErrorCode.INVALID_TRANSACTION,
        "Soroban operations cannot be wrapped in a sponsorship",
      );
    }
    const sponsored = sponsoredKey ?? operationAddress(op);
    if (!sponsored || !isValidPublicKey(sponsored)) {
      return err(
        SorokitErrorCode.INVALID_ADDRESS,
        sponsored
          ? `Invalid sponsored address: ${sponsored}`
          : "Cannot determine the sponsored account: pass sponsoredKey or give the operation a source",
      );
    }
    if (sponsored === sponsorKey) {
      return err(
        SorokitErrorCode.INVALID_ADDRESS,
        "Sponsor must differ from the sponsored account",
      );
    }
    return ok(wrapOperations([op], sponsorKey, sponsored));
  } catch (cause) {
    return err(
      SorokitErrorCode.TX_BUILD_FAILED,
      `Failed to build sponsored operation: ${toMessage(cause)}`,
      cause,
    );
  }
}

/**
 * Build a complete sponsorship transaction.
 *
 * Composes `BeginSponsoringFutureReserves`, the sponsored operations and
 * `EndSponsoringFutureReserves` in the correct order, validating that the
 * sponsor and sponsored accounts are valid and differ, and that the
 * begin/end pair is properly formed. Any begin/end sponsorship operations
 * already present in `operations` are rejected so the pair is not duplicated.
 *
 * @param sourceKey    - `G...` address of the transaction source account.
 * @param sponsorKey   - `G...` address of the account paying the reserves.
 * @param sponsoredKey - `G...` address of the sponsored account.
 * @param operations   - Operations to sponsor (must not include begin/end
 *                       sponsorship operations).
 * @param options      - Optional fee, network passphrase, memo and timeout.
 * @returns `ok(Transaction)`; `INVALID_ADDRESS` for bad or identical accounts,
 *          `INVALID_TRANSACTION` for empty/unsupported operations,
 *          `TX_BUILD_FAILED` if the SDK rejects the transaction.
 */
export function buildSponsorshipTransaction(
  sourceKey: string,
  sponsorKey: string,
  sponsoredKey: string,
  operations: xdr.Operation[],
  options: {
    fee?: string;
    networkPassphrase?: string;
    memo?: Transaction["memo"];
    timeout?: number;
  } = {},
): SorokitResult<Transaction> {
  if (!sourceKey || !isValidPublicKey(sourceKey)) {
    return err(
      SorokitErrorCode.INVALID_ADDRESS,
      `Invalid source address: ${sourceKey}`,
    );
  }
  if (!sponsorKey || !isValidPublicKey(sponsorKey)) {
    return err(
      SorokitErrorCode.INVALID_ADDRESS,
      `Invalid sponsor address: ${sponsorKey}`,
    );
  }
  if (!sponsoredKey || !isValidPublicKey(sponsoredKey)) {
    return err(
      SorokitErrorCode.INVALID_ADDRESS,
      `Invalid sponsored address: ${sponsoredKey}`,
    );
  }
  if (sponsorKey === sponsoredKey) {
    return err(
      SorokitErrorCode.INVALID_ADDRESS,
      "Sponsor must differ from the sponsored account",
    );
  }
  if (!Array.isArray(operations) || operations.length === 0) {
    return err(
      SorokitErrorCode.INVALID_TRANSACTION,
      "Cannot build a sponsorship transaction with no operations",
    );
  }
  if (!operations.every(isUsableOperation)) {
    return err(
      SorokitErrorCode.INVALID_TRANSACTION,
      "Soroban operations cannot be wrapped in a sponsorship",
    );
  }
  const hasSponsorshipOp = operations.some((op) => {
    const name = op.body().switch().name;
    return (
      name === "beginSponsoringFutureReserves" ||
      name === "endSponsoringFutureReserves"
    );
  });
  if (hasSponsorshipOp) {
    return err(
      SorokitErrorCode.INVALID_TRANSACTION,
      "Operations must not already contain begin/end sponsorship operations",
    );
  }

  try {
    const source = new Account(sourceKey, "0");
    const builder = new TransactionBuilder(source, {
      fee: options.fee ?? "100",
      networkPassphrase: options.networkPassphrase ?? "Test SDF Network ; September 2015",
      ...(options.memo ? { memo: options.memo } : {}),
    });
    if (options.timeout !== undefined) {
      builder.setTimeout(options.timeout);
    }
    for (const op of wrapOperations(operations, sponsorKey, sponsoredKey)) {
      builder.addOperation(op);
    }
    return ok(builder.build());
  } catch (cause) {
    return err(
      SorokitErrorCode.TX_BUILD_FAILED,
      `Failed to build sponsorship transaction: ${toMessage(cause)}`,
      cause,
    );
  }
}

/**
 * Revoke the sponsorship of an account's reserves.
 *
 * @param accountKey - `G...` address of the sponsored account.
 * @param sourceKey  - Optional `G...` source account for the operation.
 * @returns `ok(xdr.Operation)`; `INVALID_ADDRESS` for a bad address.
 */
export function revokeAccountSponsorship(
  accountKey: string,
  sourceKey?: string,
): SorokitResult<xdr.Operation> {
  if (!accountKey || !isValidPublicKey(accountKey)) {
    return err(
      SorokitErrorCode.INVALID_ADDRESS,
      `Invalid account address: ${accountKey}`,
    );
  }
  if (sourceKey !== undefined && (!sourceKey || !isValidPublicKey(sourceKey))) {
    return err(
      SorokitErrorCode.INVALID_ADDRESS,
      `Invalid source address: ${sourceKey}`,
    );
  }
  try {
    return ok(
      Operation.revokeAccountSponsorship({
        account: accountKey,
        ...(sourceKey ? { source: sourceKey } : {}),
      }),
    );
  } catch (cause) {
    return err(
      SorokitErrorCode.TX_BUILD_FAILED,
      `Failed to build revoke account sponsorship operation: ${toMessage(cause)}`,
      cause,
    );
  }
}

/**
 * Revoke the sponsorship of a trustline's reserves.
 *
 * @param accountKey - `G...` address of the sponsored account.
 * @param asset      - Asset of the trustline.
 * @param sourceKey  - Optional `G...` source account for the operation.
 * @returns `ok(xdr.Operation)`; `INVALID_ADDRESS` for a bad address.
 */
export function revokeTrustlineSponsorship(
  accountKey: string,
  asset: Asset,
  sourceKey?: string,
): SorokitResult<xdr.Operation> {
  if (!accountKey || !isValidPublicKey(accountKey)) {
    return err(
      SorokitErrorCode.INVALID_ADDRESS,
      `Invalid account address: ${accountKey}`,
    );
  }
  if (sourceKey !== undefined && (!sourceKey || !isValidPublicKey(sourceKey))) {
    return err(
      SorokitErrorCode.INVALID_ADDRESS,
      `Invalid source address: ${sourceKey}`,
    );
  }
  try {
    return ok(
      Operation.revokeTrustlineSponsorship({
        account: accountKey,
        asset,
        ...(sourceKey ? { source: sourceKey } : {}),
      }),
    );
  } catch (cause) {
    return err(
      SorokitErrorCode.TX_BUILD_FAILED,
      `Failed to build revoke trustline sponsorship operation: ${toMessage(cause)}`,
      cause,
    );
  }
}

/**
 * Revoke the sponsorship of an offer's reserves.
 *
 * @param sellerKey - `G...` address of the sponsored account.
 * @param offerId   - ID of the sponsored offer.
 * @param sourceKey - Optional `G...` source account for the operation.
 * @returns `ok(xdr.Operation)`; `INVALID_ADDRESS` for a bad address.
 */
export function revokeOfferSponsorship(
  sellerKey: string,
  offerId: string,
  sourceKey?: string,
): SorokitResult<xdr.Operation> {
  if (!sellerKey || !isValidPublicKey(sellerKey)) {
    return err(
      SorokitErrorCode.INVALID_ADDRESS,
      `Invalid seller address: ${sellerKey}`,
    );
  }
  if (sourceKey !== undefined && (!sourceKey || !isValidPublicKey(sourceKey))) {
    return err(
      SorokitErrorCode.INVALID_ADDRESS,
      `Invalid source address: ${sourceKey}`,
    );
  }
  try {
    return ok(
      Operation.revokeOfferSponsorship({
        seller: sellerKey,
        offerId,
        ...(sourceKey ? { source: sourceKey } : {}),
      }),
    );
  } catch (cause) {
    return err(
      SorokitErrorCode.TX_BUILD_FAILED,
      `Failed to build revoke offer sponsorship operation: ${toMessage(cause)}`,
      cause,
    );
  }
}

/**
 * Revoke the sponsorship of a data entry's reserves.
 *
 * @param accountKey - `G...` address of the sponsored account.
 * @param dataName   - Name of the sponsored data entry.
 * @param sourceKey  - Optional `G...` source account for the operation.
 * @returns `ok(xdr.Operation)`; `INVALID_ADDRESS` for a bad address.
 */
export function revokeDataSponsorship(
  accountKey: string,
  dataName: string,
  sourceKey?: string,
): SorokitResult<xdr.Operation> {
  if (!accountKey || !isValidPublicKey(accountKey)) {
    return err(
      SorokitErrorCode.INVALID_ADDRESS,
      `Invalid account address: ${accountKey}`,
    );
  }
  if (sourceKey !== undefined && (!sourceKey || !isValidPublicKey(sourceKey))) {
    return err(
      SorokitErrorCode.INVALID_ADDRESS,
      `Invalid source address: ${sourceKey}`,
    );
  }
  try {
    return ok(
      Operation.revokeDataSponsorship({
        account: accountKey,
        name: dataName,
        ...(sourceKey ? { source: sourceKey } : {}),
      }),
    );
  } catch (cause) {
    return err(
      SorokitErrorCode.TX_BUILD_FAILED,
      `Failed to build revoke data sponsorship operation: ${toMessage(cause)}`,
      cause,
    );
  }
}

/**
 * Tracks sponsored accounts and the number of reserves sponsored for each.
 *
 * Useful for keeping a local view of sponsorship relationships so they can be
 * validated and revoked cleanly.
 */
export class SponsorshipTracker {
  private readonly sponsors = new Map<string, Set<string>>();
  private readonly reserves = new Map<string, number>();

  /**
   * Record that `sponsorKey` sponsors `sponsoredKey`.
   *
   * @returns `true` if the relationship was newly recorded, `false` if it
   *          already existed.
   */
  addSponsorship(sponsorKey: string, sponsoredKey: string, reserveCount = 1): boolean {
    if (!isValidPublicKey(sponsorKey) || !isValidPublicKey(sponsoredKey)) {
      throw new Error("SponsorshipTracker requires valid G... addresses");
    }
    if (sponsorKey === sponsoredKey) {
      throw new Error("Sponsor must differ from the sponsored account");
    }
    let sponsored = this.sponsors.get(sponsorKey);
    if (!sponsored) {
      sponsored = new Set<string>();
      this.sponsors.set(sponsorKey, sponsored);
    }
    const isNew = !sponsored.has(sponsoredKey);
    sponsored.add(sponsoredKey);
    const key = `${sponsorKey}:${sponsoredKey}`;
    this.reserves.set(key, (this.reserves.get(key) ?? 0) + reserveCount);
    return isNew;
  }

  /**
   * Remove a sponsorship relationship.
   *
   * @returns `true` if the relationship existed and was removed.
   */
  removeSponsorship(sponsorKey: string, sponsoredKey: string): boolean {
    const sponsored = this.sponsors.get(sponsorKey);
    if (!sponsored || !sponsored.has(sponsoredKey)) return false;
    sponsored.delete(sponsoredKey);
    if (sponsored.size === 0) this.sponsors.delete(sponsorKey);
    this.reserves.delete(`${sponsorKey}:${sponsoredKey}`);
    return true;
  }

  /** Whether `sponsorKey` currently sponsors `sponsoredKey`. */
  isSponsoredBy(sponsorKey: string, sponsoredKey: string): boolean {
    return this.sponsors.get(sponsorKey)?.has(sponsoredKey) ?? false;
  }

  /** All accounts sponsored by `sponsorKey`. */
  getSponsoredAccounts(sponsorKey: string): string[] {
    return Array.from(this.sponsors.get(sponsorKey) ?? []);
  }

  /** Number of reserves recorded for a sponsorship relationship. */
  getReserveCount(sponsorKey: string, sponsoredKey: string): number {
    return this.reserves.get(`${sponsorKey}:${sponsoredKey}`) ?? 0;
  }

  /** Total number of reserves recorded across all relationships. */
  getTotalReserves(): number {
    let total = 0;
    for (const count of this.reserves.values()) total += count;
    return total;
  }

  /** Clear all tracked sponsorships. */
  clear(): void {
    this.sponsors.clear();
    this.reserves.clear();
  }
}
