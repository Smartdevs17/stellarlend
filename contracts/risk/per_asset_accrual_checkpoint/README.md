# Per-Asset Accrual Checkpoint Governance (#1983)

Per-asset accrual checkpoints are gated by `TimelockedAccrualCheckpointGovernor`
(`contracts/migration/per_asset_accrual_checkpoint.ts`):

- **Timelocked M-of-N multisig:** Every checkpoint update requires `quorum`
  distinct authorized signers and must wait at least `minDelaySeconds`.
- **Monotonicity:** Committed `accrualIndex` never decreases and
  `checkpointTimestamp` strictly advances per asset.
- **Replay & cancellation:** Executed or cancelled proposals cannot be executed
  again.
