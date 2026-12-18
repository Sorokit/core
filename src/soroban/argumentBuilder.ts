/**
 * Fluent Soroban Argument Builder with build-time type validation and
 * automatic XDR generation (#1113).
 *
 * Supports all SorobanDataType variants including I256, U256, Vec, Map, and Struct.
 */

import { StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { err, ok, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";

export type SorobanDataType =
  | "bool"
  | "void"
  | "u32"
  | "i32"
  | "u64"
  | "i64"
  | "u128"
  | "i128"
  | "u256"
  | "i256"
  | "string"
  | "symbol"
  | "bytes"
  | "address"
  | "vec"
  | "map"
  | "struct";

export interface SorobanTypedArg {
  type: SorobanDataType;
  value: unknown;
}

export interface SorobanMapEntryInput {
  key: xdr.ScVal | SorobanTypedArg;
  value: xdr.ScVal | SorobanTypedArg;
}

export type SorobanStructInput = Record<string, xdr.ScVal | SorobanTypedArg>;

export interface BuiltSorobanArguments {
  /** Encoded ScVal arguments ready to pass to contract invocation. */
  args: xdr.ScVal[];
  /** Base64-encoded XDR representations of each argument. */
  xdrBase64: string[];
  /** Number of built arguments. */
  count: number;
}

export class SorobanArgumentError extends Error {
  readonly code = SorokitErrorCode.VALIDATION;
  readonly expectedType: SorobanDataType | string;
  readonly actualValue: unknown;
  readonly argIndex?: number;

  constructor(
    message: string,
    expectedType: SorobanDataType | string,
    actualValue: unknown,
    argIndex?: number,
  ) {
    super(message);
    this.name = "SorobanArgumentError";
    this.expectedType = expectedType;
    this.actualValue = actualValue;
    if (argIndex !== undefined) {
      this.argIndex = argIndex;
    }
  }
}

// ─── Integer bounds ──────────────────────────────────────────────────────────

const U32_MAX = 0xffff_ffff;
const I32_MIN = -0x8000_0000;
const I32_MAX = 0x7fff_ffff;

const U64_MAX = (1n << 64n) - 1n;
const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;

const U128_MAX = (1n << 128n) - 1n;
const I128_MIN = -(1n << 127n);
const I128_MAX = (1n << 127n) - 1n;

const U256_MAX = (1n << 256n) - 1n;
const I256_MIN = -(1n << 255n);
const I256_MAX = (1n << 255n) - 1n;

const SYMBOL_MAX_LENGTH = 32;
const SYMBOL_PATTERN = /^[a-zA-Z0-9_]*$/;

function isScVal(value: unknown): value is xdr.ScVal {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as xdr.ScVal).toXDR === "function" &&
    typeof (value as xdr.ScVal).switch === "function"
  );
}

function isTypedArg(value: unknown): value is SorobanTypedArg {
  return (
    value !== null &&
    typeof value === "object" &&
    "type" in value &&
    "value" in value &&
    typeof (value as SorobanTypedArg).type === "string"
  );
}

function parseBigIntValue(
  value: unknown,
  typeName: SorobanDataType,
  min: bigint,
  max: bigint,
): bigint {
  let big: bigint;
  if (typeof value === "bigint") {
    big = value;
  } else if (typeof value === "number") {
    if (!Number.isInteger(value) || !Number.isFinite(value)) {
      throw new SorobanArgumentError(
        `Invalid ${typeName}: expected an integer, received ${String(value)}`,
        typeName,
        value,
      );
    }
    big = BigInt(value);
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^-?\d+$/.test(trimmed)) {
      throw new SorobanArgumentError(
        `Invalid ${typeName}: string "${value}" is not a valid base-10 integer`,
        typeName,
        value,
      );
    }
    big = BigInt(trimmed);
  } else {
    throw new SorobanArgumentError(
      `Invalid ${typeName}: expected bigint, integer number, or numeric string, received ${typeof value}`,
      typeName,
      value,
    );
  }

  if (big < min || big > max) {
    throw new SorobanArgumentError(
      `Invalid ${typeName}: value ${big.toString()} is out of range [${min.toString()}, ${max.toString()}]`,
      typeName,
      value,
    );
  }

  return big;
}

function encodeAddress(value: unknown): xdr.ScVal {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new SorobanArgumentError(
      `Invalid address: expected a Stellar account (G...) or contract (C...) strkey, received ${typeof value}`,
      "address",
      value,
    );
  }
  const trimmed = value.trim();
  if (StrKey.isValidEd25519PublicKey(trimmed)) {
    return xdr.ScVal.scvAddress(
      xdr.ScAddress.scAddressTypeAccount(
        xdr.PublicKey.publicKeyTypeEd25519(
          StrKey.decodeEd25519PublicKey(trimmed),
        ),
      ),
    );
  }
  if (StrKey.isValidContract(trimmed)) {
    return xdr.ScVal.scvAddress(
      xdr.ScAddress.scAddressTypeContract(StrKey.decodeContract(trimmed)),
    );
  }
  throw new SorobanArgumentError(
    `Invalid address: "${trimmed}" is not a valid Stellar public key (G...) or contract ID (C...)`,
    "address",
    value,
  );
}

function encodeBytes(value: unknown): xdr.ScVal {
  if (value instanceof Uint8Array) {
    return xdr.ScVal.scvBytes(Buffer.from(value));
  }
  if (typeof value === "string") {
    const hex = value.startsWith("0x") ? value.slice(2) : value;
    if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
      throw new SorobanArgumentError(
        `Invalid bytes: string "${value}" must be valid even-length hex`,
        "bytes",
        value,
      );
    }
    return xdr.ScVal.scvBytes(Buffer.from(hex, "hex"));
  }
  throw new SorobanArgumentError(
    `Invalid bytes: expected Uint8Array, Buffer, or hex string, received ${typeof value}`,
    "bytes",
    value,
  );
}

function resolveNestedScVal(item: xdr.ScVal | SorobanTypedArg): xdr.ScVal {
  if (isScVal(item)) return item;
  if (isTypedArg(item)) return encodeSorobanArg(item.type, item.value);
  throw new SorobanArgumentError(
    "Nested argument must be an xdr.ScVal or a { type, value } descriptor",
    "scval",
    item,
  );
}

/**
 * Validate and encode a single Soroban argument into an `xdr.ScVal`.
 */
export function encodeSorobanArg(
  type: SorobanDataType,
  value: unknown,
): xdr.ScVal {
  switch (type) {
    case "bool":
      if (typeof value !== "boolean") {
        throw new SorobanArgumentError(
          `Invalid bool: expected boolean, received ${typeof value}`,
          "bool",
          value,
        );
      }
      return xdr.ScVal.scvBool(value);

    case "void":
      if (value !== undefined && value !== null) {
        throw new SorobanArgumentError(
          `Invalid void: expected undefined or null, received ${typeof value}`,
          "void",
          value,
        );
      }
      return xdr.ScVal.scvVoid();

    case "u32":
      if (
        typeof value !== "number" ||
        !Number.isInteger(value) ||
        value < 0 ||
        value > U32_MAX
      ) {
        throw new SorobanArgumentError(
          `Invalid u32: expected integer in [0, ${U32_MAX}], received ${String(value)}`,
          "u32",
          value,
        );
      }
      return xdr.ScVal.scvU32(value);

    case "i32":
      if (
        typeof value !== "number" ||
        !Number.isInteger(value) ||
        value < I32_MIN ||
        value > I32_MAX
      ) {
        throw new SorobanArgumentError(
          `Invalid i32: expected integer in [${I32_MIN}, ${I32_MAX}], received ${String(value)}`,
          "i32",
          value,
        );
      }
      return xdr.ScVal.scvI32(value);

    case "u64": {
      const big = parseBigIntValue(value, "u64", 0n, U64_MAX);
      return xdr.ScVal.scvU64(xdr.Uint64.fromString(big.toString()));
    }

    case "i64": {
      const big = parseBigIntValue(value, "i64", I64_MIN, I64_MAX);
      return xdr.ScVal.scvI64(xdr.Int64.fromString(big.toString()));
    }

    case "u128": {
      const big = parseBigIntValue(value, "u128", 0n, U128_MAX);
      return nativeToScVal(big, { type: "u128" });
    }

    case "i128": {
      const big = parseBigIntValue(value, "i128", I128_MIN, I128_MAX);
      return nativeToScVal(big, { type: "i128" });
    }

    case "u256": {
      const big = parseBigIntValue(value, "u256", 0n, U256_MAX);
      return nativeToScVal(big, { type: "u256" });
    }

    case "i256": {
      const big = parseBigIntValue(value, "i256", I256_MIN, I256_MAX);
      return nativeToScVal(big, { type: "i256" });
    }

    case "string":
      if (typeof value !== "string") {
        throw new SorobanArgumentError(
          `Invalid string: expected string, received ${typeof value}`,
          "string",
          value,
        );
      }
      return xdr.ScVal.scvString(value);

    case "symbol":
      if (typeof value !== "string") {
        throw new SorobanArgumentError(
          `Invalid symbol: expected string, received ${typeof value}`,
          "symbol",
          value,
        );
      }
      if (value.length > SYMBOL_MAX_LENGTH || !SYMBOL_PATTERN.test(value)) {
        throw new SorobanArgumentError(
          `Invalid symbol: "${value}" must match [a-zA-Z0-9_] and be at most ${SYMBOL_MAX_LENGTH} characters`,
          "symbol",
          value,
        );
      }
      return xdr.ScVal.scvSymbol(value);

    case "bytes":
      return encodeBytes(value);

    case "address":
      return encodeAddress(value);

    case "vec": {
      if (!Array.isArray(value)) {
        throw new SorobanArgumentError(
          `Invalid vec: expected an array of ScVal or typed arguments, received ${typeof value}`,
          "vec",
          value,
        );
      }
      const items = value.map((item) =>
        resolveNestedScVal(item as xdr.ScVal | SorobanTypedArg),
      );
      return xdr.ScVal.scvVec(items);
    }

    case "map": {
      if (!Array.isArray(value)) {
        throw new SorobanArgumentError(
          `Invalid map: expected an array of { key, value } entries, received ${typeof value}`,
          "map",
          value,
        );
      }
      const entries = value.map((entry) => {
        if (
          !entry ||
          typeof entry !== "object" ||
          !("key" in entry) ||
          !("value" in entry)
        ) {
          throw new SorobanArgumentError(
            "Invalid map entry: each entry must have { key, value }",
            "map",
            entry,
          );
        }
        const typed = entry as SorobanMapEntryInput;
        return new xdr.ScMapEntry({
          key: resolveNestedScVal(typed.key),
          val: resolveNestedScVal(typed.value),
        });
      });
      return xdr.ScVal.scvMap(entries);
    }

    case "struct": {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new SorobanArgumentError(
          `Invalid struct: expected a plain object of field entries, received ${typeof value}`,
          "struct",
          value,
        );
      }
      // Soroban structs are encoded as ScMap with lexicographically sorted Symbol keys.
      const keys = Object.keys(value as SorobanStructInput).sort();
      const entries = keys.map((fieldName) => {
        const fieldValue = (value as SorobanStructInput)[fieldName]!;
        return new xdr.ScMapEntry({
          key: encodeSorobanArg("symbol", fieldName),
          val: resolveNestedScVal(fieldValue),
        });
      });
      return xdr.ScVal.scvMap(entries);
    }

    default:
      throw new SorobanArgumentError(
        `Unsupported SorobanDataType: "${String(type)}"`,
        String(type),
        value,
      );
  }
}

/**
 * Fluent, type-validated builder for Soroban contract invocation arguments.
 *
 * @example
 * ```ts
 * const args = createArgumentBuilder()
 *   .address("G...")
 *   .u256(1000n)
 *   .symbol("transfer")
 *   .struct({ memo: { type: "string", value: "invoice-42" } })
 *   .build();
 * ```
 */
export class SorobanArgumentBuilder {
  private readonly items: xdr.ScVal[] = [];

  get length(): number {
    return this.items.length;
  }

  private pushEncoded(type: SorobanDataType, value: unknown): this {
    try {
      this.items.push(encodeSorobanArg(type, value));
    } catch (error) {
      if (error instanceof SorobanArgumentError) {
        throw new SorobanArgumentError(
          `Argument #${this.items.length}: ${error.message}`,
          error.expectedType,
          error.actualValue,
          this.items.length,
        );
      }
      throw error;
    }
    return this;
  }

  bool(value: boolean): this {
    return this.pushEncoded("bool", value);
  }

  void(): this {
    return this.pushEncoded("void", undefined);
  }

  u32(value: number): this {
    return this.pushEncoded("u32", value);
  }

  i32(value: number): this {
    return this.pushEncoded("i32", value);
  }

  u64(value: bigint | number | string): this {
    return this.pushEncoded("u64", value);
  }

  i64(value: bigint | number | string): this {
    return this.pushEncoded("i64", value);
  }

  u128(value: bigint | number | string): this {
    return this.pushEncoded("u128", value);
  }

  i128(value: bigint | number | string): this {
    return this.pushEncoded("i128", value);
  }

  u256(value: bigint | number | string): this {
    return this.pushEncoded("u256", value);
  }

  i256(value: bigint | number | string): this {
    return this.pushEncoded("i256", value);
  }

  string(value: string): this {
    return this.pushEncoded("string", value);
  }

  symbol(value: string): this {
    return this.pushEncoded("symbol", value);
  }

  bytes(value: Uint8Array | Buffer | string): this {
    return this.pushEncoded("bytes", value);
  }

  address(value: string): this {
    return this.pushEncoded("address", value);
  }

  vec(
    items:
      | Array<xdr.ScVal | SorobanTypedArg>
      | ((nested: SorobanArgumentBuilder) => void),
  ): this {
    if (typeof items === "function") {
      const nested = new SorobanArgumentBuilder();
      items(nested);
      return this.pushEncoded("vec", nested.build());
    }
    return this.pushEncoded("vec", items);
  }

  map(entries: SorobanMapEntryInput[]): this {
    return this.pushEncoded("map", entries);
  }

  struct(fields: SorobanStructInput): this {
    return this.pushEncoded("struct", fields);
  }

  arg(type: SorobanDataType, value: unknown): this {
    return this.pushEncoded(type, value);
  }

  raw(scVal: xdr.ScVal): this {
    if (!isScVal(scVal)) {
      throw new SorobanArgumentError(
        `Argument #${this.items.length}: expected a valid xdr.ScVal instance`,
        "scval",
        scVal,
        this.items.length,
      );
    }
    this.items.push(scVal);
    return this;
  }

  /**
   * Return the built `xdr.ScVal[]` array.
   */
  build(): xdr.ScVal[] {
    return [...this.items];
  }

  /**
   * Return Base64-encoded XDR strings for every built argument.
   */
  toXdr(): string[] {
    return this.items.map((item) => item.toXDR("base64"));
  }

  /**
   * Return a {@link SorokitResult} containing both `xdr.ScVal[]` and Base64 XDR strings.
   */
  buildResult(): SorokitResult<BuiltSorobanArguments> {
    try {
      const args = this.build();
      const xdrBase64 = this.toXdr();
      return ok({
        args,
        xdrBase64,
        count: args.length,
      });
    } catch (cause) {
      return err(
        SorokitErrorCode.VALIDATION,
        cause instanceof Error ? cause.message : String(cause),
        cause,
      );
    }
  }

  /**
   * Reset all accumulated arguments so the builder can be reused.
   */
  clear(): this {
    this.items.length = 0;
    return this;
  }
}

export function createArgumentBuilder(): SorobanArgumentBuilder {
  return new SorobanArgumentBuilder();
}
