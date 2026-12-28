# Worker jobs

| Job | Issue | Docs |
| --- | --- | --- |
| `gracePeriodScan.ts` | #1758 | below |
| `poolStatsRefresh.ts` | #1771 | below |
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

# Pool stats materialization (issue #1771)

`backend/src/services/poolStats.ts` aggregates every pool into per-asset totals
(supplied, borrowed, utilization, supply- and borrow-weighted APY) once, and
`PoolStatsService.get()` serves that snapshot in O(1) instead of aggregating on
each request. `poolStatsRefresh.ts` recomputes it on every minute boundary.

```ts
const stats = new PoolStatsService(poolSource, { logger, metrics });
const refresher = startPoolStatsRefresh(stats, { logger }); // refreshes now, then each minute
const { stats: snapshot, stale, ageMs } = stats.get();       // hot path, no source call
// refresher.stop() on shutdown
```

- Concurrent refreshes share one computation.
- A failed refresh keeps serving the last good snapshot; `stale` turns true once
  it is older than `maxAgeMs` (default two minutes), so callers can tell
  fallback data from fresh data.
- Malformed and duplicate pools are skipped and counted in `skippedPools`.
- Metrics: `pool_stats.refresh.success`, `pool_stats.refresh.failure`,
  `pool_stats.refresh.duration_ms`, `pool_stats.pools`, `pool_stats.read.stale`.

```bash
cd workers && npx jest src/jobs/__tests__/poolStatsRefresh.test.ts
```
