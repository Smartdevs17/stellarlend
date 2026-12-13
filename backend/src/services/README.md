# Pool admin audit trail (issue #1778)

See [ADMIN_AUDIT.md](./ADMIN_AUDIT.md) for recording privileged pool actions, verifying the hash chain, retention behavior, observability hooks, and production deployment limits.

---

# Grace-period alerts (issue #1758)

`gracePeriodAlerts.ts` turns position health-factor readings into a small,
deduplicated set of notifications sent before liquidation.

## Stages

| Health factor | Stage | Action |
| --- | --- | --- |
| `>= 1.5` | `safe` | clear previous alert state |
| `1.2 .. 1.5` | `warning` | notify once, then 15-minute cooldown |
| `1.0 .. 1.2` | `grace` | escalate immediately (bypasses cooldown) |
| `< 1.0` | `critical` | escalate immediately, critical severity |

Thresholds, cooldown, maximum alerts per position, clock, logger, metrics, and
delivery are all injectable. Escalation bypasses the cooldown; repeated alerts
at the same stage stop after `maxAlertsPerPosition` (3 by default). A failed
delivery does not update state, so the next scan retries it.

Backend services share the `Clock` abstraction from `src/lib/clock.ts`.
`systemClock` is used by default; tests and time-sensitive services can inject
a clock implementing millisecond, second, and `Date` accessors.

## Integration

```ts
const alerts = new GracePeriodAlertService(notifier, {
  logger,
  metrics,
  thresholds: { warningHf: 1.5, graceHf: 1.2, liquidationHf: 1.0 },
});
const decision = await alerts.process(position);
```

`workers/src/jobs/gracePeriodScan.ts` is the recommended scheduler. Every
alert carries the address, asset, health factor, required price drop, and a
timestamps; every decision increments a counter and an HF gauge.

## Validation

```bash
node --test backend/src/services/__tests__/gracePeriodAlerts.test.mjs
```

---

# Bounded Event Streaming (`eventStream.ts`)

`eventStream.ts` provides a push-based contract and domain event streaming
service (`EventStreamService`) designed to eliminate polling tail-latency and
unbounded WebSocket broadcast memory/CPU growth.

## Bounded Hot-Path Architecture

- **CPU bounds**: Topic-indexed subscriber buckets (`byType` + wildcards) avoid
  scanning unrelated consumers, pre-compiled `Set` filters evaluate in O(1),
  and lazy `FrameSerializationCache` serializes each event's JSON and SSE frame
  at most once across matching subscribers.
- **Memory bounds**: Fixed-capacity `ReplayRingBuffer` (`replayBufferSize`),
  `DedupeRing` (`dedupeWindowSize`), `LatencyRing` (`latencyWindowSize`), and
  per-subscriber `CoalescingRingQueue` (`defaultMaxQueueSize`) with O(1)
  in-place `coalesceKey` updates and explicit `backpressurePolicy`
  (`drop_oldest` | `drop_newest` | `disconnect`).
- **Round-trip & tail-latency bounds**: Micro-batching (`coalesceWindowMs`,
  `maxBatchSize`) reduces frame churn while critical/priority events bypass the
  window immediately. Reconnects pass `afterSeq` / `Last-Event-ID` for delta
  replay or receive a structured `resync_required` frame if evicted. Idle-only
  heartbeats and `staleBackpressureTimeoutMs` evict hung consumers.

## Integration

```ts
import { createEventStreamService } from './eventStream';

const stream = createEventStreamService({
  replayBufferSize: 1024,
  defaultMaxQueueSize: 256,
  coalesceWindowMs: 5,
});

// Bridge existing DomainEventBus (e.g. ObservableDomainEventBus)
const detach = stream.attachBus(bus);

// Serve Server-Sent Events (SSE) on an HTTP/Express route
// Supports ?types=...&assets=...&accounts=...&afterSeq=... and Last-Event-ID
app.get('/v1/events/stream', (req, res) => {
  stream.handleHttpStream(req, res);
});

// Expose Prometheus metrics
app.get('/metrics/event-stream', (_req, res) => {
  res.type('text/plain; version=0.0.4').send(stream.formatPrometheusMetrics());
});
```

Helpers `domainEventToStreamEvent` and `compactEventToStreamEvent` adapt
`api/src/events/types.ts` domain events and `eventDecoder.ts` compact contract
events without coupling to downstream transports. Pair with
`@stellarlend/keeper-sdk` (`packages/keeper-sdk`) for client cursor resumption.

## Validation

```bash
./packages/keeper-sdk/node_modules/.bin/tsc \
  --strict --noUncheckedIndexedAccess --target ES2022 \
  --module commonjs --moduleResolution node --esModuleInterop \
  --skipLibCheck --lib ES2022,DOM \
  --typeRoots ./packages/keeper-sdk/node_modules/@types \
  --outDir ./backend/dist/.test-build \
  backend/src/services/__tests__/eventStream.test.ts
node --test backend/dist/.test-build/backend/src/services/__tests__/eventStream.test.js
```

