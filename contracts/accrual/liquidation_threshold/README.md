# contracts/accrual/liquidation_threshold

`no_std` liquidation threshold guardrails with abuse-report intake (issue #1973).

## Rules

- **Admin only.** Non-admin updates are refused with `UnauthorizedAdmin`.
- **Bounds.** The threshold must stay within
  `collateral_factor + MIN_SAFETY_MARGIN_BPS (200) ..= MAX_THRESHOLD_BPS (9_500)`.
  A position opened at the maximum borrow is therefore never liquidatable the
  moment it opens.
- **Step and cooldown.** Each update moves at most `max_step_bps`, at least
  `min_update_interval_secs` after the previous one.
- **Abuse-report intake.** Anyone may file a report with reason code 1, 2 or 3
  (unexpected liquidation, suspicious threshold change, oracle manipulation).
  Each reporter may hold one open report and must wait `report_cooldown_secs`
  between reports. At most `MAX_OPEN_REPORTS` (32) are open at once; beyond
  that, intake is refused instead of storage growing.
- **Freeze.** Once `freeze_quorum` distinct reporters have open reports,
  *lowering* the threshold is refused with `FrozenByReports`. Lowering is the
  direction that liquidates borrowers. Raising the threshold stays allowed. An
  admin lifts the freeze by resolving reports with `resolve_report`.
  `freeze_quorum = 0` turns freezing off.

Every call returns a `ThresholdEvent` (`Updated`, `ReportFiled`,
`ReportResolved`) for the host contract to publish as an event. The backend
intake in `backend/src/lib/liquidation_threshold.ts` validates the off-chain
side and emits logs and metrics for each of these.

## Rollback

The crate is standalone and nothing depends on it yet. To roll back, set
`freeze_quorum = 0`, or stop calling `file_report`.

## Validation

```bash
cargo test --manifest-path contracts/accrual/liquidation_threshold/Cargo.toml
npx vitest run backend/src/lib/__tests__/liquidation_threshold.test.ts
```
