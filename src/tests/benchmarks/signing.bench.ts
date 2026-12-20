/**
 * Performance benchmarks for offline transaction signing (#1137).
 *
 * Unlike index.bench.ts, this file does not mock @stellar/stellar-sdk: it
 * uses a real Keypair and a real built-then-serialized transaction XDR, so
 * the benchmark exercises the real signing cryptography rather than a
 * stubbed transaction object. signTransactionOffline() has no network I/O
 * (see its docstring), so it benchmarks cleanly without mocking a server.
 *
 * Run with: npm run bench
 */
import { bench, describe } from "vitest";
import {
  Account,
  BASE_FEE,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { signTransactionOffline } from "../../wallet/signTransactionOffline";

const source = Keypair.random();

function buildUnsignedXdr(): string {
  return new TransactionBuilder(new Account(source.publicKey(), "1"), {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.manageData({ name: "bench-sign", value: "ok" }))
    .setTimeout(30)
    .build()
    .toXDR();
}

const unsignedXdr = buildUnsignedXdr();

describe("transaction signing", () => {
  bench("signTransactionOffline — single-operation payment-sized tx", () => {
    signTransactionOffline(unsignedXdr, source.secret(), Networks.TESTNET);
  });

  bench("signTransactionOffline — rejects an invalid secret seed", () => {
    signTransactionOffline(unsignedXdr, "not-a-valid-seed", Networks.TESTNET);
  });
});

describe("transaction building", () => {
  bench("TransactionBuilder — build + serialize a single-operation tx", () => {
    buildUnsignedXdr();
  });
});
