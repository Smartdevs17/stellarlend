# Redemption queue with idempotent delivery (#1904)

The shared queue state machine lives in `contracts/rate_model/redemption_queue/index.ts`.
The admin-facing controller in `contracts/admin/redemption_queue.ts` adds
authorization and audit events without reimplementing queue transitions.

## Enqueue and idempotency

Call `RedemptionQueueService.enqueue({ userAddress, assetAddress, amount,
cooldownSeconds, idempotencyKey })`. Amounts are positive `bigint` values in
the asset's smallest unit. Addresses and keys are validated before state is
changed. Idempotency keys are scoped to the user.

- Repeating the same key with the same user, asset, amount and cooldown returns
  the original queue item. It does not create another redemption.
- Reusing that key for a different payload throws
  `RedemptionQueueError('IDEMPOTENCY_CONFLICT')`.
- The item ID and downstream delivery key are deterministic for the accepted
  request. The delivery key remains unchanged across retries.

## Delivery lifecycle

`queued -> processing -> delivered` or
`queued -> processing -> failed -> processing -> delivered`.
Queued and failed items can be cancelled. Delivered and cancelled items are
terminal. Delivery is rejected until `unlockAtMs`.

Configure the service with a delivery binding:

```ts
const queue = new RedemptionQueueService(
  { maxDeliveryAttempts: 3 },
  {
    deliver: async (item, deliveryKey) => {
      // Forward deliveryKey to the downstream transfer/settlement endpoint
      // as its idempotency key. Return its stable receipt.
      return settlement.send(item, { idempotencyKey: deliveryKey });
    },
    onEvent: (event) => metrics.record(event),
  },
);
```

The delivery binding MUST make the side effect and the idempotency receipt
atomic at the receiver. A retry always uses the same `deliveryKey`, so a
receiver can return the original receipt rather than executing a second
transfer. Concurrent calls for one item within this service share one in-flight
promise. A successful item returns its stored receipt on all later calls.

Failures are recorded as `failed` and can be retried explicitly with
`retry(id)`. Attempts are bounded by `maxDeliveryAttempts` (default 3).
Invalid receipts and downstream exceptions are surfaced as typed queue errors.
Metrics and structured events expose enqueues, deduplication, delivery
attempts, failures, completion, cancellation and rejected requests.

## Administrative operations

`RedemptionQueueAdminController` wraps a shared service and requires an
explicit allow-list or an authoritative `isAdmin(actor)` predicate. It
provides `deliver`, `retry`, `cancel`, `get`, `list` and `getMetrics`.
With no configured administrator, every operation is denied. Admin audit
events are emitted through the optional `onEvent` binding.

## Operational boundary

The queue's default state store is in-memory. It provides process-local
idempotency and concurrent-request coalescing, not cross-process durability.
A production deployment must persist queue records and idempotency indexes in
a transactional store, enforce a single atomic claim/lease per item, and keep
the downstream receiver's idempotency records durable for at least the
redemption retry/reconciliation window. Do not run multiple independent
in-memory instances against the same funds. The stable delivery key is the
boundary that lets a durable adapter and receiver preserve at-most-once
settlement when retries occur.
