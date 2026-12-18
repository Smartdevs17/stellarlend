# Accrual index (issue #1996)

Supply and borrow accrual indices (RAY = 1e27) convert the scaled balances
stored on-chain into underlying amounts. Migrating a position between pools
(`contracts/migration`) needs the index at the migration time. This directory
publishes those indices from a reviewed rate schedule, so nobody recomputes
them by hand:

| File | Role |
| --- | --- |
| `rates.json` | Input: per-asset rate schedule. Edited by humans, reviewed in PRs |
| `index.json` | Output: published indices and checkpoints. Generated, never hand-edited |
| `accrual_index.test.ts` | Tests for `contracts/pool/accrual_index.ts` |

## Makefile targets

```bash
make accrual-index         # recompute from rates.json and write index.json
make accrual-index-check   # exit 1 if index.json is missing, stale or hand-edited
make accrual-index-test    # run the tests
```

All three run `contracts/pool/accrual_index.ts` with
`node --experimental-strip-types`, so they need Node >= 22.18 and no build
step. `make help` lists them.

Workflow for a rate change:

1. Append a segment to the asset in `rates.json` and move `asOf` forward.
2. `make accrual-index`, then commit both `rates.json` and `index.json`.
3. `make accrual-index-check` must pass in CI and before merging.

## `rates.json`

```jsonc
{
  "version": 1,
  "asOf": 1700000000,                  // publish the index as of this unix time
  "assets": [{
    "asset": "XLM",
    "reserveFactorBps": 1000,          // share of borrow interest kept as reserves
    "segments": [                      // strictly increasing "from", none after asOf
      { "from": 1690000000, "borrowRateBps": 400, "utilizationBps": 4000 },
      { "from": 1695000000, "borrowRateBps": 650, "utilizationBps": 5000 }
    ]
  }]
}
```

Each segment runs from its `from` until the next segment's `from` (the last
one runs until `asOf`). `borrowRateBps` is an annual rate in basis points.
Values above 100 000 (1000 % APR) are rejected because they are almost
certainly percent entered as basis points. Every problem is reported at once
(`ScheduleError.problems`).

## Model

Per segment, with `t` the segment length in seconds and a 365-day year:

```text
borrowRatePerSecond = borrowRateBps × RAY / (10000 × 31_536_000)
supplyRatePerSecond = borrowRatePerSecond × utilization × (1 − reserveFactor)
index' = index × (RAY + ratePerSecond × t) / RAY
```

Interest is linear within a segment and compounds at segment boundaries,
matching accrual on each pool interaction. Borrow indices round up and supply
indices round down, so rounding never favours lenders over the pool and
`borrowIndex >= supplyIndex` always holds (the same invariant
`contracts/oracle/pool_invariant_check.ts` enforces on pool snapshots).

## `index.json`

```jsonc
{
  "version": 1,
  "asOf": 1700000000,
  "ratesHash": "5921…",                // sha256 of the canonical rates.json
  "assets": [{                         // sorted by asset code
    "asset": "USDC",
    "supplyIndex": "1001284954289936673080242882",
    "borrowIndex": "1009846928098215602643936820",
    "checkpoints": [                   // every segment start, plus asOf
      { "timestamp": 1690000000, "supplyIndex": "1000…", "borrowIndex": "1000…" }
    ]
  }]
}
```

Output is deterministic: it depends only on the schedule (not the wall clock),
and `ratesHash` ignores whitespace and key order. `accrual-index-check` tells
you why a file is stale: it does not exist, `rates.json` changed since
publishing, or the file was edited by hand.

## Migration helpers

```ts
import { indexAt, toScaled, fromScaled } from '../../pool/accrual_index.ts';

const { borrowIndex } = indexAt(schedule.assets[0], migrationTimestamp);
const scaled = toScaled(debtAmount, BigInt(borrowIndex));   // rounds down
const amount = fromScaled(scaled, BigInt(borrowIndex));     // rounds down, never > debtAmount
```

Both helpers reject indices below 1 RAY.

## Observability

Every run writes one structured JSON line to stderr:

- `accrual_index.publish`: `rates`, `index`, `asOf`, `assets`, `ratesHash`,
  and `changed` (false when the file was already up to date, so a republish
  makes no change).
- `accrual_index.check`: the same fields plus `ok` and, on failure, `reason`.

Invalid schedules log at `error` level with the full problem list.
