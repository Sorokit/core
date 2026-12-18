/**
 * Soroban Storage Key Builder (#1115)
 *
 * Fluent, type-validated builder for Soroban contract storage keys with XDR encoding.
 * Supports contract, instance, and account scopes, all Soroban ScVal key types,
 * and arbitrarily nested Vec/Map keys.
 */

import { StrKey, xdr } from "@stellar/stellar-sdk";

// ─── Types ────────────────────────────────────────────────────────────────────

export type StorageKeyScope = "contract" | "instance" | "account";

export type StorageDurability = "persistent" | "temporary";

export type StorageKeySegmentType =
  | "symbol"
  | "string"
  | "u32"
  | "i32"
  | "u64"
  | "i64"
  | "u128"
  | "i128"
  | "bool"
  | "bytes"
  | "address"
  | "vec"
  | "map"
  | "instance"
  | "scVal";

export interface StorageKeySegment {
  type: StorageKeySegmentType;
  value: unknown;
  scVal: xdr.ScVal;
}

export type NestedKeySpec =
  | { type: "symbol"; value: string }
  | { type: "string"; value: string }
  | { type: "u32"; value: number }
  | { type: "i32"; value: number }
  | { type: "u64"; value: number | bigint | string }
  | { type: "i64"; value: number | bigint | string }
  | { type: "u128"; value: number | bigint | string }
  | { type: "i128"; value: number | bigint | string }
  | { type: "bool"; value: boolean }
  | { type: "bytes"; value: Uint8Array | Buffer | string }
  | { type: "address"; value: string }
  | { type: "vec"; value: NestedKeySpec[] }
  | { type: "map"; value: Array<[NestedKeySpec, NestedKeySpec]> }
  | { type: "instance" }
  | { type: "scVal"; value: xdr.ScVal };

export interface BuiltStorageKey {
  scope: StorageKeyScope;
  durability?: StorageDurability;
  contractId?: string;
  accountId?: string;
  keyScVal: xdr.ScVal;
  ledgerKey: xdr.LedgerKey;
  xdrBase64: string;
  segments: readonly StorageKeySegment[];
}

export interface StorageKeySpec {
  scope: StorageKeyScope;
  contractId?: string;
  accountId?: string;
  durability?: StorageDurability;
  keys?: NestedKeySpec[];
}

// ─── Validation Error ─────────────────────────────────────────────────────────

export class StorageKeyValidationError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(`Invalid storage key (${field}): ${message}`);
    this.name = "StorageKeyValidationError";
    this.field = field;
  }
}

// ─── Constants & Range Bounds ─────────────────────────────────────────────────

const MAX_SYMBOL_LENGTH = 32;
const SYMBOL_PATTERN = /^[A-Za-z0-9_]+$/;
const U32_MIN = 0;
const U32_MAX = 0xffffffff;
const I32_MIN = -0x80000000;
const I32_MAX = 0x7fffffff;
const U64_MIN = 0n;
const U64_MAX = (1n << 64n) - 1n;
const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;
const U128_MIN = 0n;
const U128_MAX = (1n << 128n) - 1n;
const I128_MIN = -(1n << 127n);
const I128_MAX = (1n << 127n) - 1n;
const LOW_64_MASK = (1n << 64n) - 1n;

// ─── Validation Helpers ───────────────────────────────────────────────────────

function assertValidContractId(contractId: string, field = "contractId"): Buffer {
  if (typeof contractId !== "string" || contractId.trim().length === 0) {
    throw new StorageKeyValidationError(field, "must be a non-empty Soroban contract ID (C...)");
  }
  try {
    return StrKey.decodeContract(contractId);
  } catch {
    throw new StorageKeyValidationError(
      field,
      `"${contractId}" is not a valid Soroban contract ID (expected C... strkey)`,
    );
  }
}

function assertValidAccountId(accountId: string, field = "accountId"): Buffer {
  if (typeof accountId !== "string" || accountId.trim().length === 0) {
    throw new StorageKeyValidationError(field, "must be a non-empty Stellar account ID (G...)");
  }
  try {
    return StrKey.decodeEd25519PublicKey(accountId);
  } catch {
    throw new StorageKeyValidationError(
      field,
      `"${accountId}" is not a valid Stellar account ID (expected G... strkey)`,
    );
  }
}

function encodeScAddress(address: string, field = "address"): xdr.ScAddress {
  if (typeof address !== "string" || address.trim().length === 0) {
    throw new StorageKeyValidationError(field, "address must be a non-empty G... or C... strkey");
  }
  try {
    const contractHash = StrKey.decodeContract(address);
    return xdr.ScAddress.scAddressTypeContract(contractHash);
  } catch {
    // Try Ed25519 account address
  }
  try {
    const ed25519 = StrKey.decodeEd25519PublicKey(address);
    return xdr.ScAddress.scAddressTypeAccount(
      xdr.PublicKey.publicKeyTypeEd25519(ed25519),
    );
  } catch {
    throw new StorageKeyValidationError(
      field,
      `"${address}" is not a valid Stellar account (G...) or contract (C...) address`,
    );
  }
}

function parseBigIntInRange(
  value: number | bigint | string,
  min: bigint,
  max: bigint,
  field: string,
): bigint {
  let parsed: bigint;
  if (typeof value === "bigint") {
    parsed = value;
  } else if (typeof value === "number") {
    if (!Number.isInteger(value)) {
      throw new StorageKeyValidationError(field, `expected an integer, received ${value}`);
    }
    parsed = BigInt(value);
  } else if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    parsed = BigInt(value.trim());
  } else {
    throw new StorageKeyValidationError(field, `expected an integer value, received ${String(value)}`);
  }

  if (parsed < min || parsed > max) {
    throw new StorageKeyValidationError(
      field,
      `value ${parsed.toString()} is out of range [${min.toString()}, ${max.toString()}]`,
    );
  }
  return parsed;
}

function normalizeBytes(value: Uint8Array | Buffer | string, field = "bytes"): Buffer {
  if (Buffer.isBuffer(value)) {
    return value;
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^[0-9a-fA-F]*$/.test(trimmed) && trimmed.length % 2 === 0) {
      return Buffer.from(trimmed, "hex");
    }
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) && trimmed.length % 4 === 0) {
      return Buffer.from(trimmed, "base64");
    }
    throw new StorageKeyValidationError(
      field,
      "string bytes must be valid hex or base64",
    );
  }
  throw new StorageKeyValidationError(
    field,
    "expected Uint8Array, Buffer, hex string, or base64 string",
  );
}

function encodeU128ScVal(value: bigint): xdr.ScVal {
  const hi = value >> 64n;
  const lo = value & LOW_64_MASK;
  return xdr.ScVal.scvU128(
    new xdr.UInt128Parts({
      hi: xdr.Uint64.fromString(hi.toString()),
      lo: xdr.Uint64.fromString(lo.toString()),
    }),
  );
}

function encodeI128ScVal(value: bigint): xdr.ScVal {
  const unsigned = value < 0n ? value + (1n << 128n) : value;
  const lo = unsigned & LOW_64_MASK;
  const hiUnsigned = unsigned >> 64n;
  const hiSigned = hiUnsigned >= (1n << 63n) ? hiUnsigned - (1n << 64n) : hiUnsigned;
  return xdr.ScVal.scvI128(
    new xdr.Int128Parts({
      hi: xdr.Int64.fromString(hiSigned.toString()),
      lo: xdr.Uint64.fromString(lo.toString()),
    }),
  );
}

function isScValInstance(value: unknown): value is xdr.ScVal {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { switch?: unknown }).switch === "function" &&
    typeof (value as { toXDR?: unknown }).toXDR === "function"
  );
}

/**
 * Encode a declarative NestedKeySpec into a validated xdr.ScVal.
 */
export function encodeKeySpec(spec: NestedKeySpec, field = "key"): xdr.ScVal {
  if (!spec || typeof spec !== "object") {
    throw new StorageKeyValidationError(field, "key specification must be an object");
  }

  switch (spec.type) {
    case "symbol": {
      if (
        typeof spec.value !== "string" ||
        spec.value.length === 0 ||
        spec.value.length > MAX_SYMBOL_LENGTH ||
        !SYMBOL_PATTERN.test(spec.value)
      ) {
        throw new StorageKeyValidationError(
          field,
          `symbol must be 1-${MAX_SYMBOL_LENGTH} alphanumeric/underscore characters`,
        );
      }
      return xdr.ScVal.scvSymbol(spec.value);
    }

    case "string": {
      if (typeof spec.value !== "string") {
        throw new StorageKeyValidationError(field, "expected a string value");
      }
      return xdr.ScVal.scvString(spec.value);
    }

    case "u32": {
      if (
        typeof spec.value !== "number" ||
        !Number.isInteger(spec.value) ||
        spec.value < U32_MIN ||
        spec.value > U32_MAX
      ) {
        throw new StorageKeyValidationError(
          field,
          `u32 must be an integer in [${U32_MIN}, ${U32_MAX}]`,
        );
      }
      return xdr.ScVal.scvU32(spec.value);
    }

    case "i32": {
      if (
        typeof spec.value !== "number" ||
        !Number.isInteger(spec.value) ||
        spec.value < I32_MIN ||
        spec.value > I32_MAX
      ) {
        throw new StorageKeyValidationError(
          field,
          `i32 must be an integer in [${I32_MIN}, ${I32_MAX}]`,
        );
      }
      return xdr.ScVal.scvI32(spec.value);
    }

    case "u64": {
      const parsed = parseBigIntInRange(spec.value, U64_MIN, U64_MAX, field);
      return xdr.ScVal.scvU64(xdr.Uint64.fromString(parsed.toString()));
    }

    case "i64": {
      const parsed = parseBigIntInRange(spec.value, I64_MIN, I64_MAX, field);
      return xdr.ScVal.scvI64(xdr.Int64.fromString(parsed.toString()));
    }

    case "u128": {
      const parsed = parseBigIntInRange(spec.value, U128_MIN, U128_MAX, field);
      return encodeU128ScVal(parsed);
    }

    case "i128": {
      const parsed = parseBigIntInRange(spec.value, I128_MIN, I128_MAX, field);
      return encodeI128ScVal(parsed);
    }

    case "bool": {
      if (typeof spec.value !== "boolean") {
        throw new StorageKeyValidationError(field, "expected a boolean value");
      }
      return xdr.ScVal.scvBool(spec.value);
    }

    case "bytes": {
      const buf = normalizeBytes(spec.value, field);
      return xdr.ScVal.scvBytes(buf);
    }

    case "address": {
      const scAddress = encodeScAddress(spec.value, field);
      return xdr.ScVal.scvAddress(scAddress);
    }

    case "vec": {
      if (!Array.isArray(spec.value)) {
        throw new StorageKeyValidationError(field, "vec must be an array of key specs");
      }
      const items = spec.value.map((item, idx) =>
        encodeKeySpec(item, `${field}[${idx}]`),
      );
      return xdr.ScVal.scvVec(items);
    }

    case "map": {
      if (!Array.isArray(spec.value)) {
        throw new StorageKeyValidationError(field, "map must be an array of [key, value] tuples");
      }
      const entries = spec.value.map((entry, idx) => {
        if (!Array.isArray(entry) || entry.length !== 2) {
          throw new StorageKeyValidationError(
            `${field}[${idx}]`,
            "map entry must be a [key, value] tuple",
          );
        }
        return new xdr.ScMapEntry({
          key: encodeKeySpec(entry[0], `${field}[${idx}].key`),
          val: encodeKeySpec(entry[1], `${field}[${idx}].val`),
        });
      });
      return xdr.ScVal.scvMap(entries);
    }

    case "instance":
      return xdr.ScVal.scvLedgerKeyContractInstance();

    case "scVal": {
      if (!isScValInstance(spec.value)) {
        throw new StorageKeyValidationError(field, "expected a valid xdr.ScVal instance");
      }
      if (spec.value.switch().name === "scvVoid") {
        throw new StorageKeyValidationError(field, "storage key cannot be scvVoid");
      }
      return spec.value;
    }

    default:
      throw new StorageKeyValidationError(
        field,
        `unsupported storage key type "${String((spec as { type?: unknown }).type)}"`,
      );
  }
}

// ─── Fluent Builder ───────────────────────────────────────────────────────────

/**
 * Fluent builder for Soroban contract, instance, and account storage keys.
 *
 * @example
 * const key = SorobanStorageKeyBuilder.contract(contractId)
 *   .symbol("Balance")
 *   .address(accountId)
 *   .build();
 */
export class SorobanStorageKeyBuilder {
  private readonly scope: StorageKeyScope;
  private _contractId?: string;
  private _accountId?: string;
  private _durability: StorageDurability;
  private readonly _segments: StorageKeySegment[] = [];

  private constructor(
    scope: StorageKeyScope,
    options: {
      contractId?: string;
      accountId?: string;
      durability?: StorageDurability;
    },
  ) {
    this.scope = scope;
    this._durability = options.durability ?? "persistent";

    if (options.contractId !== undefined) {
      assertValidContractId(options.contractId);
      this._contractId = options.contractId;
    }

    if (options.accountId !== undefined) {
      assertValidAccountId(options.accountId);
      this._accountId = options.accountId;
    }

    if ((scope === "contract" || scope === "instance") && this._contractId === undefined) {
      throw new StorageKeyValidationError(
        "contractId",
        `scope "${scope}" requires a valid Soroban contractId`,
      );
    }

    if (scope === "account" && this._accountId === undefined) {
      throw new StorageKeyValidationError(
        "accountId",
        'scope "account" requires a valid Stellar accountId',
      );
    }
  }

  /** Create a builder scoped to contract storage (persistent or temporary). */
  static contract(
    contractId: string,
    durability: StorageDurability = "persistent",
  ): SorobanStorageKeyBuilder {
    if (durability !== "persistent" && durability !== "temporary") {
      throw new StorageKeyValidationError(
        "durability",
        'durability must be "persistent" or "temporary"',
      );
    }
    return new SorobanStorageKeyBuilder("contract", { contractId, durability });
  }

  /** Create a builder scoped to contract instance storage. */
  static instance(contractId: string): SorobanStorageKeyBuilder {
    return new SorobanStorageKeyBuilder("instance", {
      contractId,
      durability: "persistent",
    });
  }

  /** Create a builder scoped to a Stellar account (ledger account key or account-scoped contract key). */
  static account(accountId: string): SorobanStorageKeyBuilder {
    return new SorobanStorageKeyBuilder("account", { accountId });
  }

  /**
   * Bind an account-scoped builder to a specific contract so that the resulting
   * LedgerKey targets contract data keyed with the account address.
   */
  forContract(
    contractId: string,
    durability: StorageDurability = "persistent",
  ): this {
    assertValidContractId(contractId);
    if (durability !== "persistent" && durability !== "temporary") {
      throw new StorageKeyValidationError(
        "durability",
        'durability must be "persistent" or "temporary"',
      );
    }
    this._contractId = contractId;
    this._durability = durability;
    return this;
  }

  /** Set storage durability ("persistent" or "temporary"). */
  durability(durability: StorageDurability): this {
    if (durability !== "persistent" && durability !== "temporary") {
      throw new StorageKeyValidationError(
        "durability",
        'durability must be "persistent" or "temporary"',
      );
    }
    if (this.scope === "instance" && durability !== "persistent") {
      throw new StorageKeyValidationError(
        "durability",
        'instance storage always uses "persistent" durability',
      );
    }
    this._durability = durability;
    return this;
  }

  /** Append a Soroban symbol key segment. */
  symbol(name: string): this {
    const scVal = encodeKeySpec({ type: "symbol", value: name }, "symbol");
    this._segments.push({ type: "symbol", value: name, scVal });
    return this;
  }

  /** Append a Soroban string key segment. */
  string(value: string): this {
    const scVal = encodeKeySpec({ type: "string", value }, "string");
    this._segments.push({ type: "string", value, scVal });
    return this;
  }

  /** Append a u32 key segment. */
  u32(value: number): this {
    const scVal = encodeKeySpec({ type: "u32", value }, "u32");
    this._segments.push({ type: "u32", value, scVal });
    return this;
  }

  /** Append an i32 key segment. */
  i32(value: number): this {
    const scVal = encodeKeySpec({ type: "i32", value }, "i32");
    this._segments.push({ type: "i32", value, scVal });
    return this;
  }

  /** Append a u64 key segment. */
  u64(value: number | bigint | string): this {
    const scVal = encodeKeySpec({ type: "u64", value }, "u64");
    this._segments.push({ type: "u64", value, scVal });
    return this;
  }

  /** Append an i64 key segment. */
  i64(value: number | bigint | string): this {
    const scVal = encodeKeySpec({ type: "i64", value }, "i64");
    this._segments.push({ type: "i64", value, scVal });
    return this;
  }

  /** Append a u128 key segment. */
  u128(value: number | bigint | string): this {
    const scVal = encodeKeySpec({ type: "u128", value }, "u128");
    this._segments.push({ type: "u128", value, scVal });
    return this;
  }

  /** Append an i128 key segment. */
  i128(value: number | bigint | string): this {
    const scVal = encodeKeySpec({ type: "i128", value }, "i128");
    this._segments.push({ type: "i128", value, scVal });
    return this;
  }

  /** Append a bool key segment. */
  bool(value: boolean): this {
    const scVal = encodeKeySpec({ type: "bool", value }, "bool");
    this._segments.push({ type: "bool", value, scVal });
    return this;
  }

  /** Append a bytes key segment. */
  bytes(value: Uint8Array | Buffer | string): this {
    const scVal = encodeKeySpec({ type: "bytes", value }, "bytes");
    this._segments.push({ type: "bytes", value, scVal });
    return this;
  }

  /** Append a Stellar account (G...) or contract (C...) address key segment. */
  address(address: string): this {
    const scVal = encodeKeySpec({ type: "address", value: address }, "address");
    this._segments.push({ type: "address", value: address, scVal });
    return this;
  }

  /** Append a raw xdr.ScVal key segment. */
  scVal(value: xdr.ScVal): this {
    const validated = encodeKeySpec({ type: "scVal", value }, "scVal");
    this._segments.push({ type: "scVal", value: validated, scVal: validated });
    return this;
  }

  /** Append a nested Vec key segment built via specs or a sub-builder callback. */
  vec(items: NestedKeySpec[] | ((sub: NestedVecKeyBuilder) => void)): this {
    let scVal: xdr.ScVal;
    let rawValue: unknown;
    if (typeof items === "function") {
      const sub = new NestedVecKeyBuilder();
      items(sub);
      const encoded = sub.toScVals();
      scVal = xdr.ScVal.scvVec(encoded);
      rawValue = encoded;
    } else {
      scVal = encodeKeySpec({ type: "vec", value: items }, "vec");
      rawValue = items;
    }
    this._segments.push({ type: "vec", value: rawValue, scVal });
    return this;
  }

  /** Append a nested Map key segment. */
  map(entries: Array<[NestedKeySpec, NestedKeySpec]>): this {
    const scVal = encodeKeySpec({ type: "map", value: entries }, "map");
    this._segments.push({ type: "map", value: entries, scVal });
    return this;
  }

  /** Append any declarative NestedKeySpec segment. */
  nested(spec: NestedKeySpec): this {
    const scVal = encodeKeySpec(spec, "nested");
    this._segments.push({
      type: spec.type,
      value: "value" in spec ? spec.value : undefined,
      scVal,
    });
    return this;
  }

  /** Build the composite ScVal representing the storage key. */
  toScVal(): xdr.ScVal {
    if (this.scope === "instance") {
      if (this._segments.length === 0) {
        return xdr.ScVal.scvLedgerKeyContractInstance();
      }
      if (this._segments.length === 1) {
        return this._segments[0]!.scVal;
      }
      return xdr.ScVal.scvVec(this._segments.map((s) => s.scVal));
    }

    if (this.scope === "account") {
      const accountScVal = encodeKeySpec(
        { type: "address", value: this._accountId! },
        "accountId",
      );
      if (this._segments.length === 0) {
        return accountScVal;
      }
      return xdr.ScVal.scvVec([
        ...this._segments.map((s) => s.scVal),
        accountScVal,
      ]);
    }

    // contract scope
    if (this._segments.length === 0) {
      throw new StorageKeyValidationError(
        "key",
        'contract-scoped storage key requires at least one key segment (e.g. .symbol("Balance"))',
      );
    }

    if (this._segments.length === 1) {
      return this._segments[0]!.scVal;
    }

    return xdr.ScVal.scvVec(this._segments.map((s) => s.scVal));
  }

  /** Build the xdr.LedgerKey for RPC getLedgerEntries queries. */
  toLedgerKey(): xdr.LedgerKey {
    if (this.scope === "account" && this._contractId === undefined) {
      const ed25519 = assertValidAccountId(this._accountId!);
      return xdr.LedgerKey.account(
        new xdr.LedgerKeyAccount({
          accountId: xdr.PublicKey.publicKeyTypeEd25519(ed25519),
        }),
      );
    }

    const contractHash = assertValidContractId(this._contractId!);
    const contractAddress = xdr.ScAddress.scAddressTypeContract(contractHash);
    const durability =
      this._durability === "temporary"
        ? xdr.ContractDataDurability.temporary()
        : xdr.ContractDataDurability.persistent();

    const keyScVal =
      this.scope === "instance"
        ? xdr.ScVal.scvLedgerKeyContractInstance()
        : this.toScVal();

    return xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: contractAddress,
        key: keyScVal,
        durability,
      }),
    );
  }

  /** Encode the LedgerKey to base64 XDR (default) or raw Buffer. */
  toXdr(format: "base64"): string;
  toXdr(format: "raw"): Buffer;
  toXdr(format?: "base64" | "raw"): string | Buffer;
  toXdr(format: "base64" | "raw" = "base64"): string | Buffer {
    const ledgerKey = this.toLedgerKey();
    return format === "raw" ? ledgerKey.toXDR("raw") : ledgerKey.toXDR("base64");
  }

  /** Finalize and return the complete built storage key descriptor. */
  build(): BuiltStorageKey {
    const keyScVal = this.toScVal();
    const ledgerKey = this.toLedgerKey();
    const xdrBase64 = ledgerKey.toXDR("base64");

    return {
      scope: this.scope,
      ...(this.scope !== "account" || this._contractId !== undefined
        ? { durability: this._durability }
        : {}),
      ...(this._contractId !== undefined ? { contractId: this._contractId } : {}),
      ...(this._accountId !== undefined ? { accountId: this._accountId } : {}),
      keyScVal,
      ledgerKey,
      xdrBase64,
      segments: [...this._segments],
    };
  }
}

/**
 * Helper builder for composing nested Vec key elements fluently.
 */
export class NestedVecKeyBuilder {
  private readonly items: xdr.ScVal[] = [];

  symbol(name: string): this {
    this.items.push(encodeKeySpec({ type: "symbol", value: name }, "vec.symbol"));
    return this;
  }

  string(value: string): this {
    this.items.push(encodeKeySpec({ type: "string", value }, "vec.string"));
    return this;
  }

  u32(value: number): this {
    this.items.push(encodeKeySpec({ type: "u32", value }, "vec.u32"));
    return this;
  }

  i32(value: number): this {
    this.items.push(encodeKeySpec({ type: "i32", value }, "vec.i32"));
    return this;
  }

  u64(value: number | bigint | string): this {
    this.items.push(encodeKeySpec({ type: "u64", value }, "vec.u64"));
    return this;
  }

  i64(value: number | bigint | string): this {
    this.items.push(encodeKeySpec({ type: "i64", value }, "vec.i64"));
    return this;
  }

  u128(value: number | bigint | string): this {
    this.items.push(encodeKeySpec({ type: "u128", value }, "vec.u128"));
    return this;
  }

  i128(value: number | bigint | string): this {
    this.items.push(encodeKeySpec({ type: "i128", value }, "vec.i128"));
    return this;
  }

  bool(value: boolean): this {
    this.items.push(encodeKeySpec({ type: "bool", value }, "vec.bool"));
    return this;
  }

  bytes(value: Uint8Array | Buffer | string): this {
    this.items.push(encodeKeySpec({ type: "bytes", value }, "vec.bytes"));
    return this;
  }

  address(address: string): this {
    this.items.push(encodeKeySpec({ type: "address", value: address }, "vec.address"));
    return this;
  }

  vec(callback: (nested: NestedVecKeyBuilder) => void): this {
    const child = new NestedVecKeyBuilder();
    callback(child);
    this.items.push(xdr.ScVal.scvVec(child.toScVals()));
    return this;
  }

  map(entries: Array<[NestedKeySpec, NestedKeySpec]>): this {
    this.items.push(encodeKeySpec({ type: "map", value: entries }, "vec.map"));
    return this;
  }

  scVal(val: xdr.ScVal): this {
    this.items.push(encodeKeySpec({ type: "scVal", value: val }, "vec.scVal"));
    return this;
  }

  toScVals(): xdr.ScVal[] {
    return [...this.items];
  }
}

// ─── Convenience Functions ────────────────────────────────────────────────────

/** Create a fluent storage key builder from a scope and identifier. */
export function createStorageKeyBuilder(
  scope: "contract",
  contractId: string,
  durability?: StorageDurability,
): SorobanStorageKeyBuilder;
export function createStorageKeyBuilder(
  scope: "instance",
  contractId: string,
): SorobanStorageKeyBuilder;
export function createStorageKeyBuilder(
  scope: "account",
  accountId: string,
): SorobanStorageKeyBuilder;
export function createStorageKeyBuilder(
  scope: StorageKeyScope,
  id: string,
  durability?: StorageDurability,
): SorobanStorageKeyBuilder {
  switch (scope) {
    case "contract":
      return SorobanStorageKeyBuilder.contract(id, durability);
    case "instance":
      return SorobanStorageKeyBuilder.instance(id);
    case "account":
      return SorobanStorageKeyBuilder.account(id);
    default:
      throw new StorageKeyValidationError(
        "scope",
        `unsupported storage key scope "${String(scope)}"`,
      );
  }
}

/** Build a validated storage key from a declarative specification object. */
export function buildStorageKey(spec: StorageKeySpec): BuiltStorageKey {
  if (!spec || typeof spec !== "object") {
    throw new StorageKeyValidationError("spec", "storage key spec must be an object");
  }

  let builder: SorobanStorageKeyBuilder;
  switch (spec.scope) {
    case "contract":
      if (spec.contractId === undefined) {
        throw new StorageKeyValidationError("contractId", "contract scope requires contractId");
      }
      builder = SorobanStorageKeyBuilder.contract(spec.contractId, spec.durability);
      break;
    case "instance":
      if (spec.contractId === undefined) {
        throw new StorageKeyValidationError("contractId", "instance scope requires contractId");
      }
      builder = SorobanStorageKeyBuilder.instance(spec.contractId);
      break;
    case "account":
      if (spec.accountId === undefined) {
        throw new StorageKeyValidationError("accountId", "account scope requires accountId");
      }
      builder = SorobanStorageKeyBuilder.account(spec.accountId);
      if (spec.contractId !== undefined) {
        builder.forContract(spec.contractId, spec.durability);
      }
      break;
    default:
      throw new StorageKeyValidationError(
        "scope",
        `unsupported storage key scope "${String(spec.scope)}"`,
      );
  }

  if (spec.keys) {
    for (const keySpec of spec.keys) {
      builder.nested(keySpec);
    }
  }

  return builder.build();
}
