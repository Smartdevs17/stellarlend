# Reward Accrual Contract (Issue #1879)

Deterministic reward accrual for lending positions. Computes rewards as
`balance * rate_bps * elapsed / SECONDS_PER_YEAR` using exact integer
arithmetic with sub-basis-point precision. Designed for deterministic replay
and off-chain audit verification.

## Public API

| Method | Purpose |
| --- | --- |
| `accrue_reward(account, balance, rate_bps, elapsed_seconds, last_accrued_at)` | Accrue rewards for a single account. Returns the accrued amount. |
| `batch_accrue_rewards(entries)` | Batch accrue for multiple accounts with partial-failure semantics. |

## Events

- `REWARD_ACCRUED(account, amount, timestamp)` — emitted for every successful accrual.

## Determinism

Given the same `(account, balance, rate_bps, elapsed_seconds, last_accrued_at)` inputs,
the accrued amount is always identical. This enables off-chain indexers and
auditors to replay accrual history and verify on-chain state.

## Testing

```
cargo test --manifest-path contracts/oracle/reward_accrual/Cargo.toml
```
