# Migrating from stellar-sdk to sorokit-core

This guide shows the most common patterns side by side. The main differences are:
- **No try/catch** — every function returns `SorokitResult<T>`, errors are values
- **One client** — wallet, account, transaction, and contract APIs are all on the same object
- **Typed wallet adapters** — Freighter, xBull, LOBSTR, and Hana are first-class, no manual XDR wrangling

---

## API Mapping

| `stellar-sdk`                                                          | `sorokit-core`                                                |
|---------------------------------------------------------------------- |----------------------------------------------------------------|
| `new Server(horizonUrl)`                                               | `createSorokitClient({ network })`                              |
| `server.loadAccount(publicKey)`                                        | `client.account.get(publicKey)`                                 |
| `account.balances` (manual filtering)                                  | `client.account.getBalances(publicKey)` / `getAssetBalances(...)` |
| `new TransactionBuilder(...).addOperation(Operation.payment(...))`     | `client.transaction.buildPayment(sourceKey, params)`             |
| `new TransactionBuilder(...).addOperation(Operation.createAccount(...))` | `client.transaction.buildCreateAccount(sourceKey, params)`     |
| `new TransactionBuilder(...).addOperation(Operation.changeTrust(...))` | `client.transaction.buildTrustline(sourceKey, params)`           |
| `server.submitTransaction(tx)`                                          | `client.transaction.submit(signedXdr)`                          |
| `server.getTransaction(hash)`                                          | `client.transaction.getStatus(hash)`                             |
| `server.fetchBaseFee()`                                                | `client.transaction.estimateFee({ kind: "payment", ... })`       |
| `server.accounts().accountId(publicKey).stream(...)`                   | `for await (const r of client.account.stream(publicKey))`        |
| `server.transactions().forAccount(publicKey).stream(...)`              | `for await (const r of client.transaction.stream(publicKey))`    |
| `new SorobanRpc.Server(rpcUrl)` + `simulateTransaction`                | `client.soroban.simulate(transactionXdr)`                        |
| `rpc.prepareTransaction(tx)`                                           | `client.soroban.prepare(params)`                                 |
| `rpc.sendTransaction(prepared)` + poll `getTransaction`                | `client.soroban.invoke(...)` or `client.soroban.execute(signedXdr)` |
| wallet-extension-specific signing code per wallet                      | `client.wallet.connect(adapter)` / `client.wallet.signTransaction(adapter, input)` |
| `try { ... } catch (e) { ... }`                                        | `if (result.status === "error") { /* handle result.error */ }`  |

---

## Setup

**stellar-sdk**
```ts
import { Server, Networks } from "@stellar/stellar-sdk";

const server = new Server("https://horizon-testnet.stellar.org");
```

**sorokit-core**
```ts
import { createSorokitClient } from "sorokit-core";

const result = createSorokitClient({ network: "testnet" });
if (result.status === "error") throw new Error(result.error.message);

const client = result.data;
```

`createSorokitClient` returns a result too — config errors (bad network name, invalid URL) surface here before any network call is made.

---

## Fetch account

**stellar-sdk**
```ts
try {
  const account = await server.loadAccount(publicKey);
  console.log(account.balances);
} catch (e) {
  console.error("Failed:", e);
}
```

**sorokit-core**
```ts
const account = await client.account.get(publicKey);

if (account.status === "ok") {
  console.log(account.data.balances);
} else {
  console.error(account.error.code, account.error.message);
}
```

Errors have stable codes (`ACCOUNT_NOT_FOUND`, `ACCOUNT_FETCH_FAILED`) you can branch on. No more fishing through the `response` property of a caught exception.

---

## Fetch balances only

**stellar-sdk**
```ts
const account = await server.loadAccount(publicKey);
const xlm = account.balances.find((b) => b.asset_type === "native");
console.log(xlm?.balance);
```

**sorokit-core**
```ts
const balances = await client.account.getBalances(publicKey);

if (balances.status === "ok") {
  const xlm = balances.data.find((b) => b.assetCode === "XLM");
  console.log(xlm?.balance);
}
```

Each balance has `assetCode`, `assetIssuer`, `balance` (string, seven decimals), and `balanceFloat` (number). `getAssetBalances` adds filtering by code, issuer, or type.

---

## Send a payment

**stellar-sdk**
```ts
import {
  TransactionBuilder,
  Networks,
  BASE_FEE,
  Operation,
  Asset,
} from "@stellar/stellar-sdk";

try {
  const sourceAccount = await server.loadAccount(sourceKey);

  const tx = new TransactionBuilder(sourceAccount, {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.payment({
        destination: destinationKey,
        asset: Asset.native(),
        amount: "10",
      })
    )
    .setTimeout(30)
    .build();

  tx.sign(keypair);
  await server.submitTransaction(tx);
} catch (e) {
  console.error(e);
}
```

**sorokit-core**
```ts
// 1. build — returns unsigned XDR
const built = await client.transaction.buildPayment(sourceKey, {
  destination: destinationKey,
  amount: "10",
});
if (built.status === "error") return handleError(built.error);

// 2. sign with connected wallet
const signed = await client.wallet.signTransaction(adapter, {
  transactionXdr: built.data,
  networkPassphrase: client.networkConfig.networkPassphrase,
});
if (signed.status === "error") return handleError(signed.error);

// 3. submit
const submitted = await client.transaction.submit(signed.data);
if (submitted.status === "ok") {
  console.log("tx hash:", submitted.data.hash);
}
```

The sign step uses whichever adapter the user connected — Freighter, xBull, etc. The wallet never sees raw keypairs.

---

## Invoke a Soroban contract

**stellar-sdk**
```ts
import { Contract, TransactionBuilder, SorobanRpc } from "@stellar/stellar-sdk";

const rpc = new SorobanRpc.Server("https://soroban-testnet.stellar.org");

try {
  const account = await rpc.getAccount(sourceKey);
  const contract = new Contract(contractId);

  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(contract.call("transfer", ...args))
    .setTimeout(30)
    .build();

  const prepared = await rpc.prepareTransaction(tx);
  prepared.sign(keypair);

  const result = await rpc.sendTransaction(prepared);
  // poll getTransaction until not PENDING...
} catch (e) {
  console.error(e);
}
```

**sorokit-core**
```ts
// One call handles prepare → sign → execute → poll
const result = await client.soroban.invoke(
  {
    contractId,
    method: "transfer",
    args: [toScVal(destination), toScVal(amount)],
    sourcePublicKey: sourceKey,
  },
  (xdr) =>
    client.wallet.signTransaction(adapter, {
      transactionXdr: xdr,
      networkPassphrase: client.networkConfig.networkPassphrase,
    })
);

if (result.status === "ok") {
  console.log("tx hash:", result.data);
}
```

Or step through it manually if you need the prepared XDR for offline signing:

```ts
const prepared = await client.soroban.prepare({ contractId, method, args, sourcePublicKey });
// sign out-of-band...
const hash = await client.soroban.execute(signedXdr);
```

---

## Error handling patterns

**stellar-sdk** — you catch, then inspect the error type:
```ts
try {
  await server.submitTransaction(tx);
} catch (e) {
  if (e instanceof StellarSdk.BadResponseError) {
    console.error(e.data.extras?.result_codes);
  }
}
```

**sorokit-core** — errors are typed values with stable codes:
```ts
const result = await client.transaction.submit(signedXdr);

if (result.status === "error") {
  switch (result.error.code) {
    case "TX_SUBMIT_FAILED":
      // submission rejected by Horizon
      break;
    case "TX_SEQUENCE_CONFLICT":
      // stale sequence number — re-fetch account and rebuild
      break;
    case "WALLET_SIGN_REJECTED":
      // user clicked "Reject" in their wallet extension
      break;
    case "OPERATION_TIMEOUT":
      // request timed out — safe to retry
      break;
  }
}
```

The full list is in `SorokitErrorCode`. Helper predicates are also exported:
```ts
import { isTransientError, isUserRejection, isNotFoundError } from "sorokit-core";

if (isTransientError(result.error)) {
  // network hiccup — retry is safe
}
if (isUserRejection(result.error)) {
  // user said no — do not retry
}
```

---

## Wallet connection

**stellar-sdk** has no wallet layer — you manage keypairs directly.

**sorokit-core** uses adapters backed by [Stellar Wallets Kit](https://github.com/Creit-Tech/Stellar-Wallets-Kit):

```ts
import {
  StellarWalletsKit,
  WalletNetwork,
  FREIGHTER_ID,
  FreighterModule,
} from "@creit.tech/stellar-wallets-kit";
import { FreighterAdapter } from "sorokit-core";

const kit = new StellarWalletsKit({
  network: WalletNetwork.TESTNET,
  selectedWalletId: FREIGHTER_ID,
  modules: [new FreighterModule()],
});

const adapter = new FreighterAdapter(kit);
const conn = await client.wallet.connect(adapter);

if (conn.status === "ok") {
  const { publicKey } = conn.data;
}
```

Available adapters: `FreighterAdapter`, `XBullAdapter`, `LobstrAdapter`, `HanaAdapter`.

Server-side or CI signing (no browser extension):
```ts
import { signTransactionOffline } from "sorokit-core";

const signed = signTransactionOffline(unsignedXdr, secretKey, networkPassphrase);
```

---

## Streaming account state

**stellar-sdk**
```ts
server.accounts().accountId(publicKey).stream({
  onmessage: (account) => console.log(account.balances),
  onerror: (e) => console.error(e),
});
```

**sorokit-core** — async generator, cancel with `AbortController`:
```ts
const ac = new AbortController();

for await (const update of client.account.stream(publicKey, { intervalMs: 3000 }, ac.signal)) {
  if (update.status === "ok") {
    console.log(update.data.balances);
  }
}

// stop from anywhere
ac.abort();
```

---

## Key differences summary

| Topic | stellar-sdk | sorokit-core |
|---|---|---|
| Errors | thrown exceptions | `SorokitResult<T>` — branch on `status` |
| Wallet | raw keypairs | typed adapters (Freighter, xBull, LOBSTR, Hana) |
| Contract invocation | manual prepare → sign → poll | `client.soroban.invoke()` handles the pipeline |
| Balances | `account.balances` array, untyped strings | `AssetBalance[]` with `assetCode`, `balanceFloat`, etc. |
| Streaming | EventSource / callback | async generator + `AbortController` |
| Testing | mock `Server` manually | `createMockClient()` from `sorokit-core/testing` |

---

## Phased Migration Strategy

You don't need to migrate a whole codebase in one pass:

1. **New code first.** Write any new Stellar integration against `sorokit-core`. It coexists fine with existing `stellar-sdk` code in the same project.
2. **Migrate by concern, lowest risk first.** Account reads (no signing involved) → transaction building/submission → Soroban calls → wallet connection last (usually touches the most UI code).
3. **Wrap before rewriting** a deeply embedded, risky-to-change function: translate its throw/catch into a `SorokitResult`-shaped return at the boundary first, so callers adopt the new error-handling pattern before the implementation underneath changes.
4. **Drop direct `stellar-sdk` imports last**, once every call site goes through `sorokit-core`. `stellar-sdk` stays a transitive dependency either way.

---

## Troubleshooting

**"My `try/catch` around a `sorokit-core` call never catches anything, even on a failure."**
That's expected — check `result.status === "error"` instead. A `sorokit-core` function only throws for a genuine bug (e.g. a malformed config object), never for an expected failure like a missing account or a down network.

**"`result.error.code` isn't one of the ones shown above."**
The full list lives in `SorokitErrorCode` (exported from `sorokit-core`). Not every operation can produce every code — check the specific function's return type or the error-codes section of the API reference for which ones apply.

**"TypeScript won't narrow `result.data`'s type after I check `result.status`."**
Check `result.status === "ok"` directly in an `if` (or `switch`). Narrowing only works on that exact comparison — storing it in a separate boolean (`const ok = result.status === "ok"`) and branching on that loses the type narrowing.

**"`client.transaction.submit` returned `status: "ok"` but I don't see the transaction's effects."**
Confirm you're querying the same network (`mainnet` vs `testnet` vs `futurenet`) the client was created with. This is the most common mistake when migrating code that previously hardcoded a Horizon URL for one network.

**"Where did `BASE_FEE` go?"**
You don't need it — `buildPayment`/`buildCreateAccount`/`buildTrustline` pick a network-appropriate fee automatically (see the fee table in the main [README](../README.md#transaction)). Use `client.transaction.estimateFee(...)` if you need the number ahead of building.

**"I'm migrating incrementally — can `stellar-sdk` and `sorokit-core` code coexist in the same project?"**
Yes. `sorokit-core` depends on `stellar-sdk` internally but doesn't require you to remove direct `stellar-sdk` usage elsewhere. Migrate call sites at your own pace (see the phased approach above: accounts and reads first, since they carry no signing risk; wallet connection last, since it usually touches the most UI code).
