# contracts/flashloan/cross_pool_migration

`no_std` flashloan-backed cross-pool collateral migration validator (issue #1991).

## Rules

- `source_pool != destination_pool` and `amount` within `[min_amount, max_amount]`.
- `fee_bps <= MAX_FEE_BPS (1_000)` and `flashloan_premium_bps <= MAX_FLASHLOAN_PREMIUM_BPS (500)`.
- Cooldown window (`cooldown_secs`) must elapse between migrations per user.
- If `source_debt > 0`, post-migration `source_health_factor_bps` must remain `>= 10_000` (1.0x).
- `paused = true` fails closed with `MigrationError::Paused`.

## Off-Chain Orchestration & Pre-Push Validation

- TypeScript orchestrator & observability hooks: [`backend/src/services/cross_pool_migration.ts`](../../../backend/src/services/cross_pool_migration.ts)
- Unit tests: [`backend/src/services/__tests__/cross_pool_migration.test.ts`](../../../backend/src/services/__tests__/cross_pool_migration.test.ts)
- Pre-push hook: [`.husky/pre-push`](../../../.husky/pre-push) automatically runs `cargo clippy`, `cargo test`, and `node --test` when cross-pool migration files are staged.

## Validation

```bash
cargo clippy --manifest-path contracts/flashloan/cross_pool_migration/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path contracts/flashloan/cross_pool_migration/Cargo.toml
node --test backend/src/services/__tests__/cross_pool_migration.test.ts
```
