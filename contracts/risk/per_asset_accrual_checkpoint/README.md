# Per-Asset Accrual Checkpoint Governance (#1983)

Per-asset accrual checkpoints are gated by `TimelockedAccrualCheckpointGovernor`
(`contracts/migration/per_asset_accrual_checkpoint.ts`):

- **Timelocked M-of-N multisig:** Every checkpoint update requires `quorum`
  distinct authorized signers and must wait at least `minDelaySeconds`.
- **Monotonicity:** Committed `accrualIndex` never decreases and
  `checkpointTimestamp` strictly advances per asset.
- **Replay & cancellation:** Executed or cancelled proposals cannot be executed
  again.

## Production module and telemetry (#1878)

`contracts/positions/per_asset_accrual_checkpoint/index.ts` exposes
`PerAssetAccrualCheckpointService`, a defensive wrapper around the governor
with canonical asset/input validation and structured log, metric and trace
hooks (`onLog`, `onMetric`, `onTrace`). Each propose/approve/cancel/execute
attempt emits exactly one structured log, one
`accrual_checkpoint_operations_total` metric sample and one trace span; thrown
telemetry sinks are isolated from checkpoint state changes.

Operators use the same service through
`ops/runbooks/per_asset_accrual_checkpoint.ts`; see
`ops/runbooks/per_asset_accrual_checkpoint.md` for the procedure, failure table
and telemetry schema.
