# contracts/positions/pool_invariant_check

`no_std` rate-limited pool invariant check gated behind step-up WebAuthn assertions (issue #1986).

## Enforcement

1. **WebAuthn Step-Up**: Requires `user_verified == true`, exact `challenge_hash` match, assertion freshness within `max_assertion_age_secs`, and strictly increasing `sign_count`.
2. **Per-Caller Rate Limiting**: Enforces `cooldown_secs` between consecutive checks and `max_checks_per_window` per `window_secs`.
3. **Pool Invariants**: Verifies non-negative accounting balances, `total_borrows + total_reserves <= total_deposits`, and `collateral_ratio_bps >= min_collateral_ratio_bps`.

## Validation

```bash
cargo test --manifest-path contracts/positions/pool_invariant_check/Cargo.toml
```
