/**
 * Soroban Result Parsing with Type Conversion and Schema Validation (#1114)
 *
 * Parses Soroban contract results from XDR (base64, Buffer, Uint8Array, or xdr.ScVal),
 * converts them into native JavaScript types, and validates them against expected
 * primitive or nested (Vec, Map, Struct, Option, Tuple, Union) schemas.
 */

import { StrKey, xdr } from "@stellar/stellar-sdk";
import { err, ok, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";

// ─── Types ────────────────────────────────────────────────────────────────────

export type SorobanXdrInput = xdr.ScVal | string | Uint8Array | Buffer;

export type SorobanPrimitiveSchemaType =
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
  | "timepoint"
  | "duration"
  | "string"
  | "symbol"
  | "bytes"
  | "address"
  | "any";

export type SorobanResultSchema =
  | SorobanPrimitiveSchemaType
  | { kind: "vec"; element: SorobanResultSchema }
  | { kind: "map"; key: SorobanResultSchema; value: SorobanResultSchema }
  | {
      kind: "struct";
      fields: Record<string, SorobanResultSchema>;
      optionalFields?: string[];
      allowExtraFields?: boolean;
    }
  | { kind: "option"; inner: SorobanResultSchema }
  | { kind: "tuple"; elements: SorobanResultSchema[] }
  | { kind: "union"; variants: SorobanResultSchema[] };

export interface ResultValidationIssue {
  path: string;
  expected: string;
  actual: string;
  message: string;
}

export interface SorobanResultParseOptions {
  /** Convert bigint values (u64/i64/u128/i128/u256/i256) to decimal strings. Default: false. */
  bigintAsString?: boolean;
  /** Return ScMap values as JS Map instances instead of plain objects. Default: false. */
  mapsAsJsMap?: boolean;
}

export interface ParsedSorobanResult<T = unknown> {
  value: T;
  scValType: string;
  rawScVal: xdr.ScVal;
}

// ─── Error ────────────────────────────────────────────────────────────────────

export class SorobanResultParseError extends Error {
  readonly issues: readonly ResultValidationIssue[];

  constructor(message: string, issues: ResultValidationIssue[] = []) {
    super(message);
    this.name = "SorobanResultParseError";
    this.issues = issues;
  }
}

// ─── XDR Input Normalization ──────────────────────────────────────────────────

function isScVal(value: unknown): value is xdr.ScVal {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { switch?: unknown }).switch === "function" &&
    typeof (value as { toXDR?: unknown }).toXDR === "function"
  );
}

/**
 * Decode an XDR input (xdr.ScVal, base64 string, Buffer, or Uint8Array) into an xdr.ScVal.
 */
export function decodeResultScVal(input: SorobanXdrInput): xdr.ScVal {
  if (isScVal(input)) {
    return input;
  }

  if (typeof input === "string") {
    const trimmed = input.trim();
    if (trimmed.length === 0) {
      throw new SorobanResultParseError("XDR input string must not be empty");
    }
    try {
      return xdr.ScVal.fromXDR(trimmed, "base64");
    } catch (cause) {
      throw new SorobanResultParseError(
        `Failed to decode base64 ScVal XDR: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  }

  if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
    if (input.byteLength === 0) {
      throw new SorobanResultParseError("XDR binary input must not be empty");
    }
    try {
      return xdr.ScVal.fromXDR(Buffer.from(input));
    } catch (cause) {
      throw new SorobanResultParseError(
        `Failed to decode binary ScVal XDR: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  }

  throw new SorobanResultParseError(
    "Unsupported XDR input: expected xdr.ScVal, base64 string, Buffer, or Uint8Array",
  );
}

// ─── ScVal -> JS Conversion ───────────────────────────────────────────────────

function decodeScAddress(scAddr: xdr.ScAddress): string {
  const sw = scAddr.switch().name;
  if (sw === "scAddressTypeAccount") {
    const pubKey = scAddr.accountId();
    return StrKey.encodeEd25519PublicKey(pubKey.ed25519());
  }
  if (sw === "scAddressTypeContract") {
    return StrKey.encodeContract(scAddr.contractId());
  }
  throw new SorobanResultParseError(`Unsupported ScAddress type: ${sw}`);
}

function decodeU256Parts(parts: xdr.UInt256Parts): bigint {
  return (
    (BigInt(parts.hiHi().toString()) << 192n) |
    (BigInt(parts.hiLo().toString()) << 128n) |
    (BigInt(parts.loHi().toString()) << 64n) |
    BigInt(parts.loLo().toString())
  );
}

function decodeI256Parts(parts: xdr.Int256Parts): bigint {
  const hiHi = BigInt(parts.hiHi().toString());
  const hiLo = BigInt(parts.hiLo().toString());
  const loHi = BigInt(parts.loHi().toString());
  const loLo = BigInt(parts.loLo().toString());
  // hiHi is signed i64; combine into signed 256-bit integer
  const unsignedHiHi = hiHi < 0n ? hiHi + (1n << 64n) : hiHi;
  const combined =
    (unsignedHiHi << 192n) | (hiLo << 128n) | (loHi << 64n) | loLo;
  return hiHi < 0n ? combined - (1n << 256n) : combined;
}

function formatBigInt(value: bigint, options?: SorobanResultParseOptions): bigint | string {
  return options?.bigintAsString ? value.toString() : value;
}

/**
 * Convert an xdr.ScVal (or XDR string/bytes) directly to a native JavaScript value.
 */
export function scValToJs(
  input: SorobanXdrInput,
  options?: SorobanResultParseOptions,
): unknown {
  const scVal = decodeResultScVal(input);
  const typeName = scVal.switch().name;

  switch (typeName) {
    case "scvBool":
      return scVal.b();

    case "scvVoid":
      return undefined;

    case "scvU32":
      return scVal.u32();

    case "scvI32":
      return scVal.i32();

    case "scvU64":
      return formatBigInt(BigInt(scVal.u64().toString()), options);

    case "scvI64":
      return formatBigInt(BigInt(scVal.i64().toString()), options);

    case "scvTimepoint":
      return formatBigInt(BigInt(scVal.timepoint().toString()), options);

    case "scvDuration":
      return formatBigInt(BigInt(scVal.duration().toString()), options);

    case "scvU128": {
      const parts = scVal.u128();
      const val =
        (BigInt(parts.hi().toString()) << 64n) | BigInt(parts.lo().toString());
      return formatBigInt(val, options);
    }

    case "scvI128": {
      const parts = scVal.i128();
      const hi = BigInt(parts.hi().toString());
      const lo = BigInt(parts.lo().toString());
      const unsignedHi = hi < 0n ? hi + (1n << 64n) : hi;
      const combined = (unsignedHi << 64n) | lo;
      const val = hi < 0n ? combined - (1n << 128n) : combined;
      return formatBigInt(val, options);
    }

    case "scvU256":
      return formatBigInt(decodeU256Parts(scVal.u256()), options);

    case "scvI256":
      return formatBigInt(decodeI256Parts(scVal.i256()), options);

    case "scvString":
      return Buffer.from(scVal.str()).toString("utf8");

    case "scvSymbol":
      return scVal.sym().toString();

    case "scvBytes":
      return new Uint8Array(scVal.bytes());

    case "scvAddress":
      return decodeScAddress(scVal.address());

    case "scvVec": {
      const vec = scVal.vec();
      if (!vec) return [];
      return vec.map((item) => scValToJs(item, options));
    }

    case "scvMap": {
      const entries = scVal.map() ?? [];
      if (options?.mapsAsJsMap) {
        const resultMap = new Map<unknown, unknown>();
        for (const entry of entries) {
          resultMap.set(
            scValToJs(entry.key(), options),
            scValToJs(entry.val(), options),
          );
        }
        return resultMap;
      }
      const resultObj: Record<string, unknown> = {};
      for (const entry of entries) {
        const key = scValToJs(entry.key(), options);
        resultObj[String(key)] = scValToJs(entry.val(), options);
      }
      return resultObj;
    }

    case "scvError": {
      const scErr = scVal.error();
      const errType = scErr.switch().name;
      return {
        errorType: errType,
        code:
          errType === "sceContract"
            ? scErr.contractCode()
            : scErr.code().name,
      };
    }

    case "scvLedgerKeyContractInstance":
      return { type: "ledgerKeyContractInstance" };

    case "scvLedgerKeyNonce":
      return {
        type: "ledgerKeyNonce",
        nonce: formatBigInt(BigInt(scVal.nonceKey().nonce().toString()), options),
      };

    default:
      throw new SorobanResultParseError(`Unsupported ScVal type: ${typeName}`);
  }
}

// ─── Schema Validation ────────────────────────────────────────────────────────

const PRIMITIVE_SCV_MAP: Record<Exclude<SorobanPrimitiveSchemaType, "any">, string> = {
  bool: "scvBool",
  void: "scvVoid",
  u32: "scvU32",
  i32: "scvI32",
  u64: "scvU64",
  i64: "scvI64",
  u128: "scvU128",
  i128: "scvI128",
  u256: "scvU256",
  i256: "scvI256",
  timepoint: "scvTimepoint",
  duration: "scvDuration",
  string: "scvString",
  symbol: "scvSymbol",
  bytes: "scvBytes",
  address: "scvAddress",
};

const SCV_TO_READABLE_TYPE: Record<string, string> = {
  scvBool: "bool",
  scvVoid: "void",
  scvU32: "u32",
  scvI32: "i32",
  scvU64: "u64",
  scvI64: "i64",
  scvU128: "u128",
  scvI128: "i128",
  scvU256: "u256",
  scvI256: "i256",
  scvTimepoint: "timepoint",
  scvDuration: "duration",
  scvString: "string",
  scvSymbol: "symbol",
  scvBytes: "bytes",
  scvAddress: "address",
  scvVec: "vec",
  scvMap: "map",
  scvError: "error",
  scvLedgerKeyContractInstance: "ledgerKeyContractInstance",
  scvLedgerKeyNonce: "ledgerKeyNonce",
};

function describeScValType(scVal: xdr.ScVal): string {
  const name = scVal.switch().name;
  return SCV_TO_READABLE_TYPE[name] ?? name;
}

function validateScValAgainstSchema(
  scVal: xdr.ScVal,
  schema: SorobanResultSchema,
  path: string,
  issues: ResultValidationIssue[],
): void {
  const actualScvName = scVal.switch().name;
  const actualReadable = describeScValType(scVal);

  if (typeof schema === "string") {
    if (schema === "any") return;
    const expectedScvName = PRIMITIVE_SCV_MAP[schema];
    if (expectedScvName === undefined) {
      issues.push({
        path,
        expected: schema,
        actual: actualReadable,
        message: `Unknown schema type "${schema}" at ${path}`,
      });
      return;
    }
    if (actualScvName !== expectedScvName) {
      issues.push({
        path,
        expected: schema,
        actual: actualReadable,
        message: `Type mismatch at ${path}: expected ${schema}, got ${actualReadable}`,
      });
    }
    return;
  }

  switch (schema.kind) {
    case "option": {
      if (actualScvName === "scvVoid") return;
      validateScValAgainstSchema(scVal, schema.inner, path, issues);
      return;
    }

    case "vec": {
      if (actualScvName !== "scvVec") {
        issues.push({
          path,
          expected: "vec",
          actual: actualReadable,
          message: `Type mismatch at ${path}: expected vec, got ${actualReadable}`,
        });
        return;
      }
      const items = scVal.vec() ?? [];
      for (let i = 0; i < items.length; i++) {
        validateScValAgainstSchema(items[i]!, schema.element, `${path}[${i}]`, issues);
      }
      return;
    }

    case "tuple": {
      if (actualScvName !== "scvVec") {
        issues.push({
          path,
          expected: `tuple(${schema.elements.length})`,
          actual: actualReadable,
          message: `Type mismatch at ${path}: expected tuple(vec), got ${actualReadable}`,
        });
        return;
      }
      const items = scVal.vec() ?? [];
      if (items.length !== schema.elements.length) {
        issues.push({
          path,
          expected: `tuple of length ${schema.elements.length}`,
          actual: `vec of length ${items.length}`,
          message: `Tuple length mismatch at ${path}: expected ${schema.elements.length}, got ${items.length}`,
        });
        return;
      }
      for (let i = 0; i < items.length; i++) {
        validateScValAgainstSchema(items[i]!, schema.elements[i]!, `${path}[${i}]`, issues);
      }
      return;
    }

    case "map": {
      if (actualScvName !== "scvMap") {
        issues.push({
          path,
          expected: "map",
          actual: actualReadable,
          message: `Type mismatch at ${path}: expected map, got ${actualReadable}`,
        });
        return;
      }
      const entries = scVal.map() ?? [];
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!;
        validateScValAgainstSchema(entry.key(), schema.key, `${path}.entry[${i}].key`, issues);
        validateScValAgainstSchema(entry.val(), schema.value, `${path}.entry[${i}].value`, issues);
      }
      return;
    }

    case "struct": {
      if (actualScvName !== "scvMap") {
        issues.push({
          path,
          expected: "struct (map)",
          actual: actualReadable,
          message: `Type mismatch at ${path}: expected struct (scvMap), got ${actualReadable}`,
        });
        return;
      }
      const entries = scVal.map() ?? [];
      const entryMap = new Map<string, xdr.ScVal>();
      for (const entry of entries) {
        const keyName = String(scValToJs(entry.key()));
        entryMap.set(keyName, entry.val());
      }

      const optionalSet = new Set(schema.optionalFields ?? []);
      for (const [fieldName, fieldSchema] of Object.entries(schema.fields)) {
        const fieldVal = entryMap.get(fieldName);
        if (fieldVal === undefined) {
          if (!optionalSet.has(fieldName)) {
            issues.push({
              path: `${path}.${fieldName}`,
              expected: typeof fieldSchema === "string" ? fieldSchema : fieldSchema.kind,
              actual: "missing",
              message: `Missing required struct field "${fieldName}" at ${path}`,
            });
          }
          continue;
        }
        validateScValAgainstSchema(fieldVal, fieldSchema, `${path}.${fieldName}`, issues);
      }

      if (schema.allowExtraFields === false) {
        for (const key of entryMap.keys()) {
          if (!(key in schema.fields)) {
            issues.push({
              path: `${path}.${key}`,
              expected: "no extra fields",
              actual: key,
              message: `Unexpected struct field "${key}" at ${path}`,
            });
          }
        }
      }
      return;
    }

    case "union": {
      for (const variant of schema.variants) {
        const branchIssues: ResultValidationIssue[] = [];
        validateScValAgainstSchema(scVal, variant, path, branchIssues);
        if (branchIssues.length === 0) {
          return;
        }
      }
      issues.push({
        path,
        expected: `union(${schema.variants.map((v) => (typeof v === "string" ? v : v.kind)).join(" | ")})`,
        actual: actualReadable,
        message: `Value at ${path} (${actualReadable}) did not match any union variant`,
      });
      return;
    }
  }
}

/**
 * Validate an xdr.ScVal (or XDR string/bytes) against a SorobanResultSchema.
 * Returns an object with `valid` and `issues`.
 */
export function validateSorobanResult(
  input: SorobanXdrInput,
  schema: SorobanResultSchema,
): { valid: boolean; issues: ResultValidationIssue[] } {
  const scVal = decodeResultScVal(input);
  const issues: ResultValidationIssue[] = [];
  validateScValAgainstSchema(scVal, schema, "$", issues);
  return {
    valid: issues.length === 0,
    issues,
  };
}

// ─── Main Parse APIs ──────────────────────────────────────────────────────────

/**
 * Parse a Soroban contract result from XDR (base64, Buffer, Uint8Array, or xdr.ScVal),
 * optionally validate against an expected schema, and convert to native JS types.
 *
 * @throws {SorobanResultParseError} if XDR decoding fails or schema validation catches mismatches.
 */
export function parseSorobanResult<T = unknown>(
  input: SorobanXdrInput,
  schema?: SorobanResultSchema,
  options?: SorobanResultParseOptions,
): ParsedSorobanResult<T> {
  const scVal = decodeResultScVal(input);

  if (schema !== undefined) {
    const issues: ResultValidationIssue[] = [];
    validateScValAgainstSchema(scVal, schema, "$", issues);
    if (issues.length > 0) {
      const summary = issues.map((i) => i.message).join("; ");
      throw new SorobanResultParseError(
        `Soroban result validation failed: ${summary}`,
        issues,
      );
    }
  }

  const value = scValToJs(scVal, options) as T;
  return {
    value,
    scValType: describeScValType(scVal),
    rawScVal: scVal,
  };
}

/**
 * Non-throwing variant of {@link parseSorobanResult} returning a `SorokitResult`.
 */
export function safeParseSorobanResult<T = unknown>(
  input: SorobanXdrInput,
  schema?: SorobanResultSchema,
  options?: SorobanResultParseOptions,
): SorokitResult<ParsedSorobanResult<T>> {
  try {
    return ok(parseSorobanResult<T>(input, schema, options));
  } catch (cause) {
    return err(
      SorokitErrorCode.CONTRACT_READ_FAILED,
      cause instanceof Error ? cause.message : "Failed to parse Soroban contract result",
      cause,
    );
  }
}
