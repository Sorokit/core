import {
  Account,
  Asset,
  BASE_FEE,
  Keypair,
  Memo,
  MemoType,
  Operation,
  Transaction,
  TransactionBuilder as StellarTransactionBuilder,
} from "@stellar/stellar-sdk";

/**
 * Options accepted when constructing a {@link TransactionBuilder}.
 */
export interface TransactionBuilderOptions {
  /** Source account (Account instance or public key string). */
  sourceAccount?: Account | string;
  /** Network passphrase used to build the transaction. */
  networkPassphrase?: string;
  /** Base fee in stroops (must be a positive integer). */
  fee?: string | number;
  /** Transaction timeout in seconds (must be positive). */
  timeout?: number;
  /** Optional memo for the transaction. */
  memo?: Memo;
}

/**
 * A fluent, chainable wrapper around the Stellar SDK's TransactionBuilder.
 *
 * All configuration methods return `this`, so calls can be chained in any
 * order. Constraints are validated as they are applied and again at
 * {@link TransactionBuilder.build} time, so invalid transactions fail early
 * with descriptive errors instead of at submission time.
 *
 * @example
 * ```ts
 * const tx = new TransactionBuilder({ networkPassphrase: Networks.TESTNET })
 *   .source(sourceAccount)
 *   .fee(BASE_FEE)
 *   .timeout(30)
 *   .addPayment({ destination, asset: Asset.native(), amount: "10" })
 *   .addMemo(Memo.text("hello"))
 *   .build();
 * ```
 */
export class TransactionBuilder {
  private sourceAccount?: Account;
  private networkPassphrase?: string;
  private feeValue?: string;
  private timeoutValue?: number;
  private memoValue?: Memo;
  private operations: Operation[] = [];

  constructor(options: TransactionBuilderOptions = {}) {
    if (options.sourceAccount !== undefined) {
      this.source(options.sourceAccount);
    }
    if (options.networkPassphrase !== undefined) {
      this.network(options.networkPassphrase);
    }
    if (options.fee !== undefined) {
      this.fee(options.fee);
    }
    if (options.timeout !== undefined) {
      this.timeout(options.timeout);
    }
    if (options.memo !== undefined) {
      this.addMemo(options.memo);
    }
  }

  /**
   * Set the source account for the transaction.
   * Accepts an {@link Account} instance or a public key string.
   */
  source(account: Account | string): this {
    if (typeof account === "string") {
      if (!account || account.trim().length === 0) {
        throw new Error("TransactionBuilder: source account public key cannot be empty");
      }
      try {
        Keypair.fromPublicKey(account);
      } catch {
        throw new Error(`TransactionBuilder: invalid source account public key "${account}"`);
      }
      this.sourceAccount = new Account(account, "0");
    } else if (account instanceof Account) {
      this.sourceAccount = account;
    } else {
      throw new Error("TransactionBuilder: source account must be an Account or public key string");
    }
    return this;
  }

  /** Set the network passphrase used to build the transaction. */
  network(passphrase: string): this {
    if (!passphrase || passphrase.trim().length === 0) {
      throw new Error("TransactionBuilder: network passphrase cannot be empty");
    }
    this.networkPassphrase = passphrase;
    return this;
  }

  /** Set the base fee in stroops. Must be a positive integer. */
  fee(fee: string | number): this {
    const normalized = typeof fee === "number" ? String(fee) : fee;
    if (!/^\d+$/.test(normalized)) {
      throw new Error(`TransactionBuilder: fee must be a positive integer, received "${fee}"`);
    }
    if (BigInt(normalized) <= 0n) {
      throw new Error(`TransactionBuilder: fee must be greater than zero, received "${fee}"`);
    }
    this.feeValue = normalized;
    return this;
  }

  /** Set the transaction timeout in seconds. Must be a positive number. */
  timeout(seconds: number): this {
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
      throw new Error(`TransactionBuilder: timeout must be a positive number, received "${seconds}"`);
    }
    this.timeoutValue = seconds;
    return this;
  }

  /** Attach a memo to the transaction. */
  addMemo(memo: Memo): this {
    if (!memo || typeof memo !== "object" || !("type" in memo)) {
      throw new Error("TransactionBuilder: memo must be a valid Memo instance");
    }
    const memoType = (memo as Memo<MemoType>).type;
    if (!memoType) {
      throw new Error("TransactionBuilder: memo is missing a memo type");
    }
    this.memoValue = memo;
    return this;
  }

  /** Add a raw Stellar operation. */
  addOperation(operation: Operation): this {
    if (!operation || typeof operation !== "object") {
      throw new Error("TransactionBuilder: operation must be a valid Operation object");
    }
    this.operations.push(operation);
    return this;
  }

  /**
   * Add a payment operation.
   * Validates destination, asset, and amount before adding.
   */
  addPayment(params: {
    destination: string;
    asset: Asset;
    amount: string;
  }): this {
    const { destination, asset, amount } = params;
    this.validateDestination(destination);
    this.validateAsset(asset);
    this.validateAmount(amount);
    return this.addOperation(
      Operation.payment({
        destination,
        asset,
        amount,
      })
    );
  }

  /**
   * Add a create account operation.
   * Validates destination and starting balance before adding.
   */
  addCreateAccount(params: {
    destination: string;
    startingBalance: string;
  }): this {
    const { destination, startingBalance } = params;
    this.validateDestination(destination);
    this.validateAmount(startingBalance, "startingBalance");
    return this.addOperation(
      Operation.createAccount({
        destination,
        startingBalance,
      })
    );
  }

  /**
   * Add a change trust (trustline) operation.
   * Validates asset and optional limit before adding.
   */
  addTrustline(params: {
    asset: Asset;
    limit?: string;
    source?: string;
  }): this {
    const { asset, limit, source } = params;
    this.validateAsset(asset);
    if (limit !== undefined) {
      this.validateAmount(limit, "limit");
    }
    if (source !== undefined) {
      this.validateDestination(source, "source");
    }
    return this.addOperation(
      Operation.changeTrust({
        asset,
        limit,
        source,
      })
    );
  }

  /**
   * Build the underlying Stellar transaction.
   * Performs full validation before constructing the transaction.
   */
  build(): Transaction {
    this.validateBeforeBuild();

    const builder = new StellarTransactionBuilder(
      this.sourceAccount as Account,
      {
        fee: this.feeValue as string,
        networkPassphrase: this.networkPassphrase as string,
        timebounds: {
          minTime: 0,
          maxTime: Math.floor(Date.now() / 1000) + (this.timeoutValue as number),
        },
      }
    );

    if (this.memoValue) {
      builder.addMemo(this.memoValue);
    }

    for (const operation of this.operations) {
      builder.addOperation(operation);
    }

    return builder.build();
  }

  /** Validate all required fields and constraints before building. */
  private validateBeforeBuild(): void {
    if (!this.sourceAccount) {
      throw new Error("TransactionBuilder: source account is required before build()");
    }
    if (!this.networkPassphrase) {
      throw new Error("TransactionBuilder: network passphrase is required before build()");
    }
    if (!this.feeValue) {
      throw new Error("TransactionBuilder: fee is required before build()");
    }
    if (this.timeoutValue === undefined) {
      throw new Error("TransactionBuilder: timeout is required before build()");
    }
    if (this.operations.length === 0) {
      throw new Error("TransactionBuilder: at least one operation is required before build()");
    }
  }

  private validateDestination(destination: string, field = "destination"): void {
    if (!destination || destination.trim().length === 0) {
      throw new Error(`TransactionBuilder: ${field} cannot be empty`);
    }
    try {
      Keypair.fromPublicKey(destination);
    } catch {
      throw new Error(`TransactionBuilder: invalid ${field} public key "${destination}"`);
    }
  }

  private validateAsset(asset: Asset): void {
    if (!asset || typeof asset !== "object" || !("isNative" in asset)) {
      throw new Error("TransactionBuilder: asset must be a valid Asset instance");
    }
  }

  private validateAmount(amount: string, field = "amount"): void {
    if (typeof amount !== "string" || amount.trim().length === 0) {
      throw new Error(`TransactionBuilder: ${field} cannot be empty`);
    }
    const numeric = Number(amount);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      throw new Error(`TransactionBuilder: ${field} must be a positive number, received "${amount}"`);
    }
  }
}

export default TransactionBuilder;