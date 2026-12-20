# Insolvency flag with webhook fan-out (#1885)

A position is **insolvent** when its debt is greater than its
haircut-adjusted collateral value. Liquidation can no longer make the pool
whole, so the gap (`shortfall`) is bad debt. This module flags such accounts
and tells subscribers about it.

- **Flags and webhooks:** `contracts/pool/insolvency_flag/index.ts`
- **One-off backfill:** `contracts/migration/insolvency_flag.ts`

## Flag rules (`InsolvencyFlagRegistry`)

| Situation | Effect |
| --- | --- |
| Debt goes above collateral | The flag is raised and `insolvency.flagged` is emitted. |
| Still insolvent | `shortfall` is updated. No event. |
| Solvent, but by less than `clearBufferBps` (default 5%) | The flag stays. This stops a position at the line from flapping. |
| Collateral is at least debt × (1 + buffer) | The flag clears and `insolvency.cleared` is emitted. |

Values are `bigint`s in `0..=i128::MAX`. Anything else fails with
`INVALID_POSITION`.

Event ids are `<account>:<type>:<at>`.

## Webhook fan-out (`WebhookFanout`)

```ts
const fanout = new WebhookFanout({ transport, metrics });
fanout.subscribe({ id: 'ops', url: 'https://hooks.example.com/x', secret, events: ['insolvency.flagged'] });
const event = registry.evaluate(position, nowSeconds);
if (event) await fanout.dispatch(event);
```

**Subscribing**

- Subscriber URLs go through the repo's single egress policy
  (`assertEgressAllowed`): https only, no embedded credentials, no private,
  loopback or link-local hosts.
- Secrets must be at least 16 characters.

**Request headers**

- `x-stellarlend-signature: sha256=<hex HMAC of the raw body>`
- `x-stellarlend-event-id: <event id>`, so receivers can deduplicate retries.

**Delivery**

- Subscribers are called in parallel. One failing subscriber never delays or
  fails the others, and `dispatch` never throws.
- 429, 5xx and network errors are retried up to `maxAttempts` (default 3),
  with backoff `baseDelayMs × 2^n` (default 200 ms).
- Any other non-2xx status fails at once.

`dispatch` returns one entry per subscriber: `delivered`, `failed` (with
`attempts`, `httpStatus` and `error`) or `skipped` (filtered out by event
type).

## Backfill

```ts
const report = backfillInsolvencyFlags(snapshot, registry, { now });
```

- Flags positions that are already insolvent **without** emitting events,
  unless `notify: true` is passed.
- Invalid rows and duplicate accounts are reported in `invalid` and skipped.
- Running it again leaves existing flags, and their `flaggedAt`, unchanged.

## Observability

- Counters: `insolvency_webhook.delivered`, `.retry` and `.failed`, labelled
  `{subscriber, type}`.
- Every raise and clear also goes to the registry's `onEvent` hook. A failing
  hook or metrics sink never changes flag state or delivery.

## Validation

```bash
npx vitest run contracts/pool/insolvency_flag contracts/migration/insolvency_flag.test.ts
```
