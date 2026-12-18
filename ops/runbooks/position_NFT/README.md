# Position NFT Publisher Runbook

## Purpose

Every open lending position is represented by a position NFT. Its metadata
(collateral, debt, health factor, risk tier) must track the position on-chain.
`workers/src/jobs/position_NFT.ts` (issue #1993) keeps it in sync: it reads
positions from an injected source, renders deterministic metadata and writes
it to an injected store. This runbook covers the local dev loop, production
wiring, the signals the job emits and what to do when they fire.

## Zero-config dev loop

No `.env`, database, RPC endpoint or IPFS gateway is needed:

```bash
cd workers
npm install
npm run dev:position-nft        # node --experimental-strip-types (Node >= 22.18)
```

The loop seeds two positions in memory and drifts the XLM price on every tick,
so the first three ticks show `published`, `updated` (the risk tier changes)
and `retired` (position 2 closes). Stop it with `Ctrl+C`.

Optional overrides:

| Variable | Default | Effect |
| --- | --- | --- |
| `POSITION_NFT_INTERVAL_MS` | `5000` | Tick interval; integer `>= 1000`, otherwise the loop refuses to start |
| `POSITION_NFT_RUN_ONCE` | unset | `1` or `true` runs a single pass and exits (handy in CI or scripts) |

Tests (100 % lines, functions and statements):

```bash
cd workers && npm run test:position-nft
```

## Production wiring

```ts
import { startPositionNftJob } from 'workers/src/jobs/position_NFT';

const scheduler = startPositionNftJob(positionSource, metadataStore, {
  intervalMs: 30_000, // default
  logger,             // info / warn / error with structured fields
  metrics,            // increment(name, labels) / observe(name, value)
});
process.on('SIGTERM', () => scheduler.stop());
```

- `positionSource.listPositions()` returns every position the indexer knows,
  including `closed` and `liquidated` ones, so their NFTs can be retired.
- `metadataStore` implements `get`, `put` and `retire`. `put` must be
  idempotent: the job writes only when the content hash changes, but a retried
  run may write the same metadata twice.
- Ticks never overlap: a slow run is shared by the next tick rather than
  started twice. The timer is `unref`'d and never holds the process open.

## Behaviour

| Situation | Outcome | Store call |
| --- | --- | --- |
| Open position with no NFT, or a retired NFT that reopened | `published` | `put` |
| Open position whose metadata hash changed | `updated` | `put` |
| Open position whose metadata hash is unchanged | `unchanged` | none |
| Closed or liquidated position with a live NFT | `retired` | `retire` |
| Closed or liquidated position already retired or never minted | `unchanged` | none |
| Malformed record (empty ids, negative or non-integer amounts, bad threshold, unknown status) | `skipped` | none |
| `get`, `put` or `retire` throws | `failed`, the rest of the batch continues | — |
| `listPositions` throws | `sourceError` set, run ends early | none |

Token ids are `sha256(owner:positionId)` truncated to 32 hex characters, so they
are stable across restarts and hosts. Health factor is
`collateralUsd × thresholdBps / 10 000 / debtUsd`, rounded down to 4 decimals.
Risk tiers: `liquidatable` < 1.0 ≤ `at_risk` < 1.1 ≤ `watch` < 1.5 ≤ `healthy`;
`no_debt` when the debt is zero.

## Signals

Log messages (structured fields in brackets):

| Message | Level | When |
| --- | --- | --- |
| `position_nft.run` | `info`, or `warn` when anything failed | End of every run, with all counters and `durationMs` |
| `position_nft.published` / `position_nft.updated` | `info` | `tokenId`, `positionId`, `contentHash` |
| `position_nft.retired` | `info` | `tokenId`, `positionId`, `reason` |
| `position_nft.invalid_position` | `warn` | `positionId`, `reason` |
| `position_nft.publish_failed` | `error` | `tokenId`, `positionId`, `error` |
| `position_nft.source_error` | `error` | `error` |
| `position_nft.tick_failed` | `error` | A scheduled tick rejected (for example `onReport` threw) |

Metrics:

| Metric | Type | Labels |
| --- | --- | --- |
| `position_nft.published`, `.updated`, `.unchanged`, `.skipped`, `.failed` | counter | — |
| `position_nft.retired` | counter | `reason` (`closed`, `liquidated`) |
| `position_nft.source_error` | counter | — |
| `position_nft.run.duration_ms` | histogram | — |

Suggested alerts: `position_nft.failed` rising for 3 consecutive runs;
any `position_nft.source_error` for more than 5 minutes; `run.duration_ms`
p95 above the tick interval.

## Troubleshooting

1. **`source_error` on every run.** The indexer or RPC behind the source is
   down. Nothing is written while it is down and the next tick retries
   automatically. Check indexer health before restarting the worker.
2. **`publish_failed` for some positions.** The metadata store (IPFS pinning
   service, database) is rejecting writes. Failed positions are retried on the
   next tick because their hash was not stored. If one `positionId` fails
   repeatedly, inspect the `error` field for a payload-specific rejection.
3. **`invalid_position` warnings.** The indexer produced a record the job
   refuses to publish. Fix the record upstream; the job will publish it once it
   validates. Never bypass validation by writing metadata by hand.
4. **NFT shows a stale risk tier.** Confirm the job is running (`position_nft.run`
   is logged every interval) and that the source returns fresh USD values. A
   hash that never changes means the source is serving cached prices.
5. **Closed position still shows a live NFT.** The source must keep returning
   closed and liquidated positions until they are retired. If it drops them
   too early, the job never sees the transition.

## Escalation

Page the on-call backend engineer if the job has not logged a successful
`position_nft.run` (no `sourceError`, `failed = 0`) for 30 minutes, or if a
liquidated position still has a live NFT after two intervals.
