# Worker jobs

| Job | Issue | Docs |
| --- | --- | --- |
| `gracePeriodScan.ts` | #1758 | below |
| `liquidationSweep.ts` | #1770 | below |
| `position_NFT.ts` | #1993 | [`ops/runbooks/position_NFT`](../../../ops/runbooks/position_NFT/README.md) — zero-config dev loop: `npm run dev:position-nft` |

# Grace-period scan job (issue #1758)

`gracePeriodScan.ts` is the worker-side scheduler for the grace-period alert
service. It has no runtime imports, so it can run in the worker process, in the
API process, or in tests.

```ts
const scheduler = startGracePeriodScan(positionSource, alertService, {
  intervalMs: 60_000,
  logger,
  metrics,
});
// scheduler.stop() on shutdown
```

Concurrent ticks share one in-flight scan. Invalid positions are skipped and
counted; a failing position or an unavailable source never aborts the rest of
the batch. The report exposes `scanned`, `eligible`, `skipped`, `alertsSent`,
`delivered`, `failed`, and per-position errors.

## Validation

```bash
node --test workers/src/jobs/__tests__/gracePeriodScan.test.mjs
```

# Liquidation sweep with cursor pagination (issue #1770)

`backend/src/services/liquidationScan.ts` reads open positions one page at a
time through an opaque, source-issued cursor (keyset pagination) instead of
loading the whole position set at once, so memory per scan is bounded by
`pageSize` (default 200, max 1000). `liquidationSweep.ts` schedules it.

```ts
const sweeper = startLiquidationSweep(cursorPositionSource, liquidationQueue, {
  pageSize: 200,
  maxPagesPerRun: 50, // larger books finish over several runs
  logger,
  metrics,
});
// sweeper.stop() on shutdown
```

- A position source implements `listPositions({ cursor, limit })` and returns
  `{ positions, nextCursor }`, with `nextCursor: null` on the last page.
- Each liquidatable position (health factor below `threshold`, default 1) goes
  to the handler as soon as it is found; handler errors are counted, not fatal.
- A run that stops early (page budget, a page that fails after retries, or a
  cursor that does not advance) records its cursor, and the next run resumes
  there instead of re-reading pages. A finished pass starts over from the
  first page.
- Metrics: `liquidation.scan.page_ms`, `liquidation.scan.pages`,
  `liquidation.scan.duration_ms`, `liquidation.scan.page_error`,
  `liquidation.scan.completed{stop_reason}`, `liquidation.sweep.handler_error`.

```bash
cd workers && npx jest src/jobs/__tests__/liquidationSweep.test.ts
```
