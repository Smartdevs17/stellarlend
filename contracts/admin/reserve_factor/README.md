# contracts/admin/reserve_factor

`no_std` protocol reserve factor administration, interest splitting, and CI validation (issue #1988).

## Invariants

- **Exact conservation**: `protocol_reserve + supplier_yield == accrued_interest` for all non-negative interest amounts.
- **Supplier-safe rounding**: `protocol_reserve = floor(accrued_interest * factor_bps / 10_000)`.
- **Admin guardrails**: Updates require admin authorization, must not exceed `max_factor_bps`, must stay within `max_step_bps` per change, and must respect `min_update_interval_secs`.
- **CI Validation**: `ci_validate_config` (Rust) and `fuzz/reserve_factor.ts` (TypeScript deterministic property/fuzz suite) verify all bounds and invariants.

## Validation

```bash
cargo test --manifest-path contracts/admin/reserve_factor/Cargo.toml
npx vitest run fuzz/reserve_factor.test.ts
```
