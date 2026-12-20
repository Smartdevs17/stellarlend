# Per-Asset Accrual Checkpoint Runbook (#1878)

`contracts/positions/per_asset_accrual_checkpoint/index.ts` wraps the
timelocked multisig governor from
`contracts/migration/per_asset_accrual_checkpoint.ts` with defensive input
validation and structured telemetry. `ops/runbooks/per_asset_accrual_checkpoint.ts`
re-exports the same service for operator tooling.

## Procedure

1. **Configure.** Construct `PerAssetAccrualCheckpointService` with the
   authorized `signers`, integer `quorum`, positive integer `minDelaySeconds`,
   and optional telemetry hooks. Use
   `createStructuredTelemetryHooks({ writeLog, recordMetric, recordTrace })`
   to emit one JSON log line per operation.
2. **Propose.** Call `propose(proposer, { asset, accrualIndex, checkpointTimestamp }, nowSeconds)`
   from an authorized signer. The asset id must be non-empty, canonical (no
   surrounding whitespace) and at most 128 characters; `accrualIndex` must be a
   positive bigint; `checkpointTimestamp` must be a positive safe integer.
   The proposal opens with the proposer's approval and an `eta` of
   `nowSeconds + minDelaySeconds`.
3. **Approve.** Collect `quorum` distinct signer approvals with
   `approve(proposalId, signer)`. Outsiders, unknown ids, executed proposals
   and cancelled proposals are rejected.
4. **Execute.** After `eta`, call `execute(proposalId, nowSeconds)`. The
   committed checkpoint is stored per asset; `accrualIndex` must not decrease
   and `checkpointTimestamp` must strictly increase for that asset only.
   Cancelling a pending proposal with `cancel(proposalId, signer)` prevents
   execution.
5. **Read.** Use `getCommitted(asset)` to inspect the latest committed
   checkpoint for an asset.

## Per-asset isolation

Each asset has an independent committed checkpoint. Advancing `USDC` does not
block a lower initial index or timestamp for `XLM`, and stale proposals for one
asset cannot affect another.

## Structured telemetry

Every operation emits, on success and on rejection:

- **Log**: `onLog` receives `{ level, event, operation, outcome, timestampSeconds, asset?, proposalId?, actor?, error?, details? }`.
  Success events are `checkpoint_proposed`, `checkpoint_approved`,
  `checkpoint_cancelled`, `checkpoint_executed`; rejections emit
  `checkpoint_rejected` with `level: 'warn'`.
- **Metric**: `onMetric` receives `accrual_checkpoint_operations_total`
  (value `1`) labelled by `operation`, `outcome` and `asset`.
- **Trace**: `onTrace` receives span `accrual_checkpoint.<operation>` with
  `startedAtSeconds`, `durationMs`, `status: 'ok' | 'error'` and operation
  attributes.

Telemetry sinks are isolated: a throwing hook never blocks a checkpoint
operation or hides the original error.

## Failure modes

| Error | Cause | Response |
| --- | --- | --- |
| `Invalid accrual checkpoint payload` | Malformed asset, index or timestamp | Fix payload before retrying |
| `Invalid timestamp: nowSeconds must be a non-negative safe integer` | Invalid clock input | Pass a safe integer Unix timestamp |
| `Unauthorized signer: ...` | Signer not in configured set | Use an authorized signer |
| `Invalid multisig quorum configuration` | Empty signers or quorum outside `1..N` | Fix governance config |
| `Insufficient approvals: X < Y` | Quorum not reached at execution | Collect more approvals |
| `Timelock not expired: now X < eta Y` | Executed before `eta` | Wait until `eta` |
| `Non-monotonic accrualIndex for <asset>` | Index moved backwards | Submit a non-decreasing index |
| `Non-monotonic checkpointTimestamp for <asset>` | Timestamp did not advance | Submit a timestamp greater than the committed one |
| `Proposal not found / already executed / cancelled` | Stale or replayed proposal | Open a new proposal |

## Tests

```bash
npx vitest run contracts/positions/per_asset_accrual_checkpoint/index.test.ts
```
