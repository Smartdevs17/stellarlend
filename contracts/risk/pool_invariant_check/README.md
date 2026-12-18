# Pool invariant check (issue #1995)

`contracts/oracle/pool_invariant_check.ts` checks lending-pool snapshots
(accounting totals, interest indices, risk parameters and oracle prices)
against the invariants the pool contracts must preserve. The snapshots in
`snapshots/` are checked automatically on every `git push`, so a broken
fixture, a hand-edited total or a price that would make a position insolvent
is caught before review rather than during a devnet run.

## Usage

```bash
# committed snapshots (what pre-push runs)
node --experimental-strip-types contracts/oracle/pool_invariant_check.ts

# any files or directories, e.g. a devnet export; --json for a machine report
node --experimental-strip-types contracts/oracle/pool_invariant_check.ts path/to/export.json --json

# tests
node --experimental-strip-types --test contracts/risk/pool_invariant_check/pool_invariant_check.test.ts
```

Exit code `1` when any error is found; warnings never fail the run. Requires
Node >= 22.18 (it runs TypeScript without a build step).

## Snapshot format

One JSON file per pool and point in time. Amounts and indices are decimal
integer strings so i128 values survive JSON. Name files
`<pool>.<timestamp>.json`.

```jsonc
{
  "pool": "xlm-usdc-devnet",
  "timestamp": 1700000000,            // unix seconds the snapshot was taken
  "maxPriceAgeSeconds": 300,          // optional, default 300 (contracts/oracle default)
  "assets": [{
    "asset": "XLM", "decimals": 7,
    "totalSupplied": "1000000000000", "totalBorrowed": "500000000000",
    "cash": "501000000000", "reserves": "1000000000",
    "supplyIndex": "1010000000000000000000000000",   // RAY = 1e27
    "borrowIndex": "1030000000000000000000000000",
    "utilizationBps": 5000, "collateralFactorBps": 7500, "liquidationThresholdBps": 8300,
    "price": { "value": "1200000", "decimals": 7, "timestamp": 1699999970 }
  }],
  "positions": [
    { "id": "1", "owner": "G...", "supplied": { "XLM": "1000000000000" }, "borrowed": { "USDC": "50000000000" } }
  ]
}
```

## Invariants

| Code | Severity | Invariant |
| --- | --- | --- |
| `schema` | error | Snapshot has the fields above with valid types and bounds |
| `amounts.non_negative` | error | Every amount, index and price is a non-negative integer string |
| `liquidity.borrow_le_supply` | error | `totalBorrowed <= totalSupplied` |
| `liquidity.cash_balance` | error | `cash == totalSupplied - totalBorrowed + reserves` |
| `accounting.supplied_sum` | error | `totalSupplied` equals the sum of position `supplied` for that asset |
| `accounting.borrowed_sum` | error | `totalBorrowed` equals the sum of position `borrowed` for that asset |
| `utilization.matches` | error | `utilizationBps == floor(totalBorrowed × 10000 / totalSupplied)`, or 0 for an empty pool |
| `index.floor` | error | `supplyIndex` and `borrowIndex` are at least 1 RAY |
| `index.borrow_ge_supply` | error | `borrowIndex >= supplyIndex` |
| `index.monotonic` | error | Across snapshots of the same pool, indices never decrease and timestamps are distinct |
| `risk.params` | error | `collateralFactorBps <= liquidationThresholdBps` |
| `oracle.price_positive` | error | Price is above zero |
| `oracle.price_stale` | error | `snapshot.timestamp - price.timestamp <= maxPriceAgeSeconds` (the boundary passes) |
| `oracle.price_future` | error | Price is at most 30s newer than the snapshot |
| `oracle.unknown_asset` | error | Every asset a position holds has an asset entry and price |
| `solvency.bad_debt` | error | A position's debt value exceeds its unweighted collateral value |
| `solvency.liquidatable` | warning | Debt exceeds liquidation-threshold-weighted collateral (healthy protocol state, but worth seeing) |

USD values are normalised to 18 decimals:
`amount × price × 10^18 / 10^(assetDecimals + priceDecimals)`.
Staleness is measured against the snapshot's own timestamp, not the wall clock,
so results are reproducible.

## Observability

Structured JSON lines go to stderr:

- `pool_invariant.snapshot`: one per file, with `file`, `errors`, `warnings`
  and `byCode`. Logged at `error` level when the snapshot fails.
- `pool_invariant.check`: the run summary, with `snapshots`, `errors`,
  `warnings` and `byCode`.

`byCode` (also in the `--json` report) gives the violation count per invariant.
Export it as a labelled counter when running the check against live exports.

## Pre-push

`.husky/pre-push` runs the check after the price feed validation (#1994). To
fix a failure, read the `[code]` and subject in the output, correct the
snapshot (or the code that produced it), and re-run the command above. Bypass
only in an emergency with `git push --no-verify`, and say why in the PR.

## Adding a snapshot

1. Export or write the snapshot as `snapshots/<pool>.<timestamp>.json`.
2. Run the check. Every total must reconcile with the positions, so
   hand-edited fixtures that drift are rejected.
3. If the pool already has snapshots, indices must not go backwards relative
   to the earlier timestamps.
