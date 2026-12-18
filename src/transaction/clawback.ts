import {
  Asset,
  Keypair,
  Operation,
  TransactionBuilder,
  BASE_FEE,
  Networks,
  Horizon,
} from '@stellar/stellar-sdk';

/**
 * Error thrown when a clawback operation cannot be built or validated.
 */
export class ClawbackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClawbackError';
  }
}

/**
 * Parameters required to build a clawback operation.
 */
export interface ClawbackParams {
  /** The issuer keypair (or secret) authorized to claw back the asset. */
  issuer: Keypair | string;
  /** The asset to claw back. Must be an issued (non-native) asset. */
  asset: Asset;
  /** The holder's Stellar account address. */
  holder: string;
  /** The amount to claw back, as a decimal string. */
  amount: string;
  /** Optional: the holder's current balance of the asset, used for validation. */
  holderBalance?: string;
}

/**
 * A record of a clawback operation that has been built.
 */
export interface ClawbackRecord {
  /** The issuer address that performed the clawback. */
  issuer: string;
  /** The holder address the asset was clawed back from. */
  holder: string;
  /** The asset code. */
  assetCode: string;
  /** The asset issuer. */
  assetIssuer: string;
  /** The amount clawed back, as a decimal string. */
  amount: string;
  /** ISO timestamp of when the record was created. */
  timestamp: string;
}

/**
 * In-memory store tracking clawed-back amounts and history.
 */
export class ClawbackStore {
  private history: ClawbackRecord[] = [];
  private totals: Map<string, number> = new Map();

  /**
   * Record a clawback operation.
   */
  record(entry: ClawbackRecord): void {
    this.history.push(entry);
    const key = this.totalKey(entry.assetCode, entry.assetIssuer, entry.holder);
    const current = this.totals.get(key) ?? 0;
    this.totals.set(key, current + Number(entry.amount));
  }

  /**
   * Get the total amount clawed back for a given asset and holder.
   */
  getTotalClawedBack(assetCode: string, assetIssuer: string, holder: string): string {
    const key = this.totalKey(assetCode, assetIssuer, holder);
    return (this.totals.get(key) ?? 0).toString();
  }

  /**
   * Get the full clawback history, optionally filtered.
   */
  getHistory(filter?: {
    issuer?: string;
    holder?: string;
    assetCode?: string;
    assetIssuer?: string;
  }): ClawbackRecord[] {
    if (!filter) {
      return [...this.history];
    }
    return this.history.filter((entry) => {
      if (filter.issuer && entry.issuer !== filter.issuer) return false;
      if (filter.holder && entry.holder !== filter.holder) return false;
      if (filter.assetCode && entry.assetCode !== filter.assetCode) return false;
      if (filter.assetIssuer && entry.assetIssuer !== filter.assetIssuer) return false;
      return true;
    });
  }

  /**
   * Clear all tracked clawback data.
   */
  clear(): void {
    this.history = [];
    this.totals.clear();
  }

  private totalKey(assetCode: string, assetIssuer: string, holder: string): string {
    return `${assetCode}:${assetIssuer}:${holder}`;
  }
}

/** Default in-memory store instance. */
export const clawbackStore = new ClawbackStore();

/**
 * Resolve an issuer input into a public key string.
 */
function resolveIssuerAddress(issuer: Keypair | string): string {
  if (typeof issuer === 'string') {
    return issuer;
  }
  return issuer.publicKey();
}

/**
 * Validate the clawback parameters.
 */
function validateClawbackParams(params: ClawbackParams): void {
  const { issuer, asset, holder, amount, holderBalance } = params;

  if (!issuer) {
    throw new ClawbackError('Issuer key or address is required for clawback.');
  }

  if (!asset) {
    throw new ClawbackError('Asset is required for clawback.');
  }

  if (asset.isNative()) {
    throw new ClawbackError('Cannot claw back the native asset (XLM).');
  }

  if (!holder) {
    throw new ClawbackError('Holder address is required for clawback.');
  }

  if (!amount) {
    throw new ClawbackError('Amount is required for clawback.');
  }

  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    throw new ClawbackError(`Invalid clawback amount: "${amount}". Amount must be a positive number.`);
  }

  const issuerAddress = resolveIssuerAddress(issuer);
  if (issuerAddress !== asset.getIssuer()) {
    throw new ClawbackError(
      `Unauthorized issuer: ${issuerAddress} is not the issuer of asset ${asset.getCode()} (expected ${asset.getIssuer()}).`
    );
  }

  if (holderBalance !== undefined) {
    const numericBalance = Number(holderBalance);
    if (!Number.isFinite(numericBalance) || numericBalance < 0) {
      throw new ClawbackError(`Invalid holder balance: "${holderBalance}".`);
    }
    if (numericAmount > numericBalance) {
      throw new ClawbackError(
        `Insufficient balance: cannot claw back ${amount} from holder ${holder} who holds only ${holderBalance}.`
      );
    }
  }
}

/**
 * Build a Stellar clawback operation.
 *
 * Validates that the issuer is authorized to claw back the asset and that the
 * requested amount does not exceed the holder's balance (when provided).
 */
export function buildClawbackOperation(params: ClawbackParams): Operation {
  validateClawbackParams(params);

  const issuerAddress = resolveIssuerAddress(params.issuer);

  return Operation.clawback({
    asset: params.asset,
    from: params.holder,
    amount: params.amount,
    source: issuerAddress,
  });
}

/**
 * Builder class for constructing clawback operations and tracking history.
 */
export class ClawbackBuilder {
  private params: ClawbackParams;
  private store: ClawbackStore;

  constructor(params: ClawbackParams, store: ClawbackStore = clawbackStore) {
    this.params = params;
    this.store = store;
  }

  /**
   * Validate the configured parameters without building the operation.
   */
  validate(): void {
    validateClawbackParams(this.params);
  }

  /**
   * Build the clawback operation and record it in the store.
   */
  build(): Operation {
    const operation = buildClawbackOperation(this.params);
    this.record();
    return operation;
  }

  /**
   * Build the operation without recording it in the store.
   */
  buildWithoutRecording(): Operation {
    return buildClawbackOperation(this.params);
  }

  /**
   * Record the clawback in the store.
   */
  private record(): void {
    const issuerAddress = resolveIssuerAddress(this.params.issuer);
    this.store.record({
      issuer: issuerAddress,
      holder: this.params.holder,
      assetCode: this.params.asset.getCode(),
      assetIssuer: this.params.asset.getIssuer(),
      amount: this.params.amount,
      timestamp: new Date().toISOString(),
    });
  }
}

/**
 * Build a full transaction containing a single clawback operation.
 */
export function buildClawbackTransaction(
  params: ClawbackParams,
  sourceAccount: string,
  sequence: string,
  networkPassphrase: string = Networks.TESTNET
): TransactionBuilder {
  const operation = buildClawbackOperation(params);
  const builder = new TransactionBuilder(
    new Horizon.AccountResponse(sourceAccount, sequence),
    {
      fee: BASE_FEE,
      networkPassphrase,
    }
  );
  builder.addOperation(operation);
  return builder;
}

export default ClawbackBuilder;