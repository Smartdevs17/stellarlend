# contracts/auction/health_factor

`no_std` rate-limited health factor with abuse-report intake (issue #1977).

The health factor decides when a position can be liquidated, and auctions read
it constantly. Unmetered, it is a free oracle for probing and sniping
positions. This crate meters every query per caller and lets users report
abusive callers.

## Rules

- **Rate limit.** Each caller may make `max_calls_per_window` queries per fixed
  window of `window_secs`. Over the limit, the call is refused with
  `RateLimited { retry_after_secs }`. Windows are fixed, so a caller can burst up
  to twice the limit across a window boundary.
- **Counted before validated.** A call uses up allowance even if its inputs
  turn out to be invalid (negative amounts, a threshold outside `1..=10_000`
  bps, overflow), so malformed requests cannot be used to dodge the limit.
- **Health factor.** `collateral * threshold_bps / debt`, in bps (10_000 = 1.0),
  rounded down, with checked integer math. No debt returns `NoDebt`. Below
  10_000 the position is liquidatable.
- **Abuse-report intake.** Anyone may report another caller with reason code 1,
  2 or 3 (excessive polling, liquidation sniping, oracle probing). A caller
  cannot report itself. Each reporter may hold one open report and must wait
  `report_cooldown_secs` between reports. At most `MAX_OPEN_REPORTS` (32) are
  open at once; beyond that, intake is refused instead of storage growing.
- **Throttle, never block.** Once `report_quorum` distinct reporters have open
  reports against a caller, that caller is limited to `throttled_max_calls`
  (at least 1) per window. Other callers are unaffected. An admin lifts the
  throttle by resolving reports with `resolve_report`. `report_quorum = 0`
  turns throttling off.
- **Admin only.** `resolve_report` and `update_limits` refuse non-admin callers.
  Even the admin is held to hard bounds: `1..=1_000` calls, a window of
  `1..=86_400` seconds, and a throttled allowance between 1 and the normal
  allowance, so the limiter cannot be disabled or made to lock everyone out.
- **Bounded memory.** At most `MAX_TRACKED_CALLERS` (64) callers are tracked;
  when full, the caller with the oldest window is evicted. Eviction only resets
  that caller's counter, and an attacker would need many distinct identities
  to cause it.

Every successful call returns a `LimiterEvent` (`Allowed`, `ReportFiled`,
`ReportResolved`, `LimitsUpdated`) and every refusal returns an error, for the
host contract to publish as events. The off-chain mirror in
`contracts/pool/health_factor.ts` validates addresses and descriptions, and
emits logs and metrics for each decision:

| Metric | Meaning |
| --- | --- |
| `health_factor_calls_total` | Calls allowed |
| `health_factor_rate_limited_total` | Calls refused by the limit |
| `health_factor_rejections_total{code}` | Every refusal, by reason |
| `health_factor_abuse_reports_total{reason}` | Reports filed |
| `health_factor_abuse_reports_open` (gauge) | Reports currently open |
| `health_factor_throttles_total` | Callers that reached the report quorum |
| `health_factor_limit_updates_total` | Admin limit changes |

Report descriptions are never written to logs.

## Rollback

The crate is standalone and nothing depends on it yet. To roll back, set
`report_quorum = 0` to stop throttling, or raise `max_calls_per_window` to its
ceiling (`1_000`); to stop calling the limiter, call `compute_health_factor`
directly.

## Validation

```bash
cargo test --manifest-path contracts/auction/health_factor/Cargo.toml
npx vitest run contracts/pool/health_factor.test.ts
```
