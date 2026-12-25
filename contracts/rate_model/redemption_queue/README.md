# Idempotent Redemption Queue (#1904)

`contracts/rate_model/redemption_queue/index.ts` provides an asynchronous
redemption queue with cooldown enforcement, stable idempotency keys, retryable
delivery, and structured observability. The admin controller adds an explicit
operator allow-list and admin action events.

## Behaviour

- Replaying the same idempotency key and payload returns the original record.
- Reusing a key with a different user, asset, amount, or cooldown is rejected.
- Amounts must be positive; identifiers and timestamps are validated.
- Delivery is blocked until the cooldown expires.
- Successful delivery is persisted and subsequent calls return that result.
- Concurrent delivery calls in one process share one in-flight operation.
- Store-level delivery leases prevent separate queue instances/workers from claiming the same redemption concurrently while the lease is valid. The default lease is 60 seconds and can be configured with `deliveryLeaseMs`.
- Failed delivery remains retryable and reuses the same stable key.
- Events and counters expose queue activity; observer failures are isolated.

## Storage and durability

The queue accepts an asynchronous `RedemptionQueueStore`. The in-memory store
is intended only for tests and local use. `RedisRedemptionQueueStore` provides
persistent record storage and uses a Redis Lua script to atomically create a
record and reserve its idempotency key across processes. It accepts an
ioredis-compatible client, so the application must inject its configured Redis
client when constructing the queue. Its keys share a Redis Cluster hash tag so
the multi-key Lua create operation remains in one hash slot.

Redis persistence, replication, backup, and failover settings must be chosen
for the deployment's durability requirements. Redis delivery claims use an
atomic `SET NX PX` operation and token-checked release; the in-memory store
implements the same lease contract for tests and local use. Choose a lease
longer than the provider's normal maximum call duration. If a worker crashes,
the lease expires and another worker can retry. If a worker stalls beyond the
lease, overlapping attempts remain possible, so the downstream adapter must
also durably deduplicate the supplied stable idempotency key. A lease is not a
distributed exactly-once guarantee.

If a downstream side effect succeeds but persisting the completed record fails,
retrying must use the same idempotency key so the provider can return the
original result rather than repeat the side effect.

## Validation

Existing TypeScript contract tests use Vitest. The intended focused command is:

```bash
npx vitest run contracts/rate_model/redemption_queue contracts/admin/redemption_queue.test.ts
```

The command has not yet been executed in this environment.
