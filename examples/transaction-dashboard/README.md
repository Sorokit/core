# Transaction dashboard example

Reference snippets for a live transaction status dashboard built on
`TransactionStatusAggregator` and `streamTransactionStatus` from
`sorokit-core`'s `transaction/transactionDashboard` module: success rate,
average fee, average confirmation time, status distribution, and the most
recent transactions — all updating as new transaction results arrive.

These are copy-paste starting points, not a runnable standalone app (there's
no `package.json`/build step here): drop the relevant file into your own
React or Vue project and wire it up to your transaction source.

## Files

| File | Purpose |
| --- | --- |
| `react-dashboard.example.tsx` | React component + a `startLiveUpdates` helper that polls a transaction source on an interval and fans results out to the aggregator. |
| `vue-dashboard.example.vue` | Vue 3 `<script setup>` component that subscribes to an aggregator passed in as a prop and unsubscribes on unmount. |

## Usage

1. Create (or reuse) a `TransactionStatusAggregator` from
   `sorokit-core`'s `transaction/transactionDashboard` module.
2. Feed it transaction results — either via `streamTransactionStatus` polling
   a fetch function (see `startLiveUpdates` in the React example), or by
   calling the aggregator's own ingestion method directly from wherever your
   app already learns about new transactions.
3. Render the component, passing the aggregator in if your framework example
   expects it as a prop (Vue) or import the shared instance (React).

## Verifying this example compiles

This example isn't a separate package, so it's checked as part of the main
project's type check rather than its own `tsconfig.json`:

```bash
npm run typecheck
```
