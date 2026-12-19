# contracts/liquidation/pool_invariant_check

`no_std` liquidation-time pool accounting & solvency invariant verifier (issue #1992).

## Invariants

1. **Non-negative accounting**: `total_deposits`, `total_borrows`, `total_reserves`, `available_liquidity`, and `collateral_value` must all be `>= 0`.
2. **Solvency**: `total_borrows + total_reserves <= total_deposits`.
3. **Cash conservation**: `available_liquidity + total_borrows == total_deposits`.
4. **Transition conservation**: `repay_amount <= pre.total_borrows`, `seize_amount <= pre.collateral_value`, and `post.total_reserves >= pre.total_reserves + protocol_fee_to_reserves`.
5. **Collateral ratio floor**: If `post.total_borrows > 0`, `post_collateral_ratio_bps >= max(pre_collateral_ratio_bps, min_post_cr_bps)`.

## Off-Chain Parity & Turbo Cache

- TypeScript parity module with observability hooks: [`contracts/positions/pool_invariant_check.ts`](../../positions/pool_invariant_check.ts)
- Unit tests: [`contracts/positions/pool_invariant_check.test.ts`](../../positions/pool_invariant_check.test.ts)
- `turbo.json` defines the cached `pool-invariant-check` pipeline task over both Rust and TypeScript inputs.

## Validation

```bash
cargo clippy --manifest-path contracts/liquidation/pool_invariant_check/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path contracts/liquidation/pool_invariant_check/Cargo.toml
node --test contracts/positions/pool_invariant_check.test.ts
```
