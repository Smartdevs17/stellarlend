# Pool Invariant Check (Issue #1877)

Pool accounting invariant verification for liquidation transitions. Mirrors
`contracts/liquidation/pool_invariant_check` in Rust with partial-failure
semantics — each invariant is checked independently and the first violation
is returned with a typed error code.

## Public API

| Method | Purpose |
| --- | --- |
| `verify_liquidation_invariants(pre, post, transition)` | Verify cash conservation, solvency, reserve monotonicity, CR regression. |

## Error Codes

| Code | Meaning |
| --- | --- |
| `INVALID_STATE` | Negative balance in snapshot |
| `INVALID_TRANSITION` | Bad transition params or mismatched deltas |
| `REPAY_EXCEEDS_BORROWS` | Repay amount > pre-liquidation borrows |
| `SEIZE_EXCEEDS_COLLATERAL` | Seize amount > pre-liquidation collateral |
| `RESERVE_SHRINKAGE` | Reserves fell below pre + protocol fee |
| `CASH_CONSERVATION_VIOLATION` | availableLiquidity + totalBorrows != totalDeposits |
| `SOLVENCY_VIOLATION` | Borrows + reserves > deposits |
| `COLLATERAL_RATIO_REGRESSION` | Post CR below floor or pre CR |
| `OVERFLOW` | i128 overflow in intermediate computation |

## Testing

```
cargo test --manifest-path contracts/flashloan/pool_invariant_check/Cargo.toml
```
