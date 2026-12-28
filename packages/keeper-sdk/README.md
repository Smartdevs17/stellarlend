# @stellarlend/keeper-sdk

Low-latency, bounded, cursor-resumable event streaming SDK for StellarLend keepers, liquidation bots, and off-chain indexers.

## Why push streaming over polling?

Multi-second REST polling (`setInterval`) wastes RPC/HTTP round-trips while still adding seconds of tail latency before a liquidation bot reacts to health-factor or oracle updates. Blind WebSocket broadcasts solve latency only partially and fail silently under slow consumers, bursts, or reconnect gaps.

`KeeperEventStream` bounds CPU, memory, and round-trips end-to-end:

- **Pluggable transports**: Server-Sent Events (`createSseTransport`), WebSocket (`createWebSocketTransport`), and zero-overhead co-located `createInMemoryTransport` (`EventStreamService` bridge).
- **Bounded memory & O(1) key coalescing**: Fixed-capacity inbound ring buffer (`maxQueueSize`) with in-place replacement by `coalesceKey` (e.g. `position:<account>:<asset>`) and explicit overflow policies (`drop_oldest`, `drop_newest`, `error`).
- **Bounded deduplication**: Ring-window dedupe (`dedupeWindowSize`) prevents duplicate handling across reconnect replays and fallback polls.
- **Monotonic cursor resumption & gap backfill**: Persists/tracks `afterSeq` (and `Last-Event-ID` for SSE) via `CursorCheckpointStore`; invokes `onResync` on `resync_required` gap frames.
- **Heartbeat watchdog & jittered backoff**: Detects half-open sockets (`heartbeatTimeoutMs`) and reconnects with capped exponential backoff + jitter.
- **Dormant fallback polling**: `fallbackPoll` stays inactive while streaming and runs only when disconnected beyond `activateAfterMs`.
- **Observability**: Injectable `logger`, `metrics`, `tracer`, and `getStats()` (`p50`/`p95`/`p99`/`max` end-to-end and handler latency).

## Quick Start

```ts
import {
  createKeeperEventStream,
  createMemoryCheckpointStore,
  createSseTransport,
} from '@stellarlend/keeper-sdk';

const stream = createKeeperEventStream({
  transport: createSseTransport({
    url: 'https://api.stellarlend.org/v1/events/stream',
    headers: { Authorization: `Bearer ${process.env.KEEPER_TOKEN}` },
  }),
  filter: {
    types: ['liquidation.liquidate', 'risk.position_updated', 'oracle.price_updated'],
    severities: ['warning', 'critical'],
  },
  checkpoint: createMemoryCheckpointStore(),
  maxQueueSize: 512,
  overflowPolicy: 'drop_oldest',
  coalesceByKey: true,
  heartbeatTimeoutMs: 30_000,
  reconnect: {
    enabled: true,
    initialDelayMs: 150,
    maxDelayMs: 15_000,
    multiplier: 2,
    jitterFactor: 0.2,
  },
  onResync: async ({ oldestAvailableSeq, latestSeq }) => {
    // Reconcile state via REST snapshot, then resume from latestSeq
    return { resumeFromSeq: latestSeq };
  },
});

stream.subscribe(async (event, meta) => {
  // React in sub-milliseconds with monotonic sequence metadata
  console.log(meta.seq, event.type, event.asset, event.payload);
});

await stream.start();
```

### AsyncIterable consumption

```ts
for await (const { event, meta } of stream) {
  // Backpressure-friendly sequential pull loop
  await handleEvent(event, meta);
}
```

## Transports

- `createSseTransport({ url, headers?, fetch?, maxFrameBytes? })` — streams `text/event-stream`, sends `Last-Event-ID` + query filters, splits multi-chunk UTF-8 cleanly, treats 429/5xx as retryable and other 4xx as non-retryable, and enforces `maxFrameBytes`.
- `createWebSocketTransport({ url, createWebSocket?, maxFrameBytes? })` — works with Node `ws` (`on`/`off`) or browser `WebSocket` (`addEventListener`/`removeEventListener`).
- `createInMemoryTransport(eventStreamService)` — bridges directly to `EventStreamService.subscribe(...)` without HTTP/JSON overhead when co-located.

## Job manifests

The SDK ships self-contained job manifests for recurring keeper tasks. Each manifest exposes a single async function; workers import and schedule it.

### lender_yield_history

```ts
import {
  runLenderYieldHistoryJob,
  createMockYieldHistoryBinding,
  type YieldHistoryBinding,
} from '@stellarlend/keeper-sdk/lender_yield_history';
```

`runLenderYieldHistoryJob(pool, binding)` fetches a signed yield-history payload, verifies the Ed25519 signature and all structural constraints, then commits the snapshot to a `YieldHistoryStore`. The `binding` interface accepts injectable HTTP client, public key, store, clock, and observability sinks (log, metric, trace).

Observability sinks receive only outcome codes—never payload data—so they are safe to route to logs or metrics without redaction.

For tests and dry runs, `createMockYieldHistoryBinding(publicKey, options)` provides an in-memory store with helpers for injecting fetch or commit failures.

See `contracts/accrual/lender_yield_history/README.md` for wire format details and rollback instructions.

## Validation

```bash
npm run typecheck
npm run build
npm test
```
