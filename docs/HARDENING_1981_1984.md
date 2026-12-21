# Hardening Controls (#1981–#1984)

- **#1984 Volatility replay egress allow-list (`backend/src/lib/volatility_replay.ts`, `fuzz/volatility_replay/README.md`):** Enforces HTTPS-only, host allow-list, credential rejection, and private/loopback IP denial with allow/deny observability hooks.
- **#1983 Per-asset accrual checkpoint timelocked multi-sig (`contracts/migration/per_asset_accrual_checkpoint.ts`, `contracts/risk/per_asset_accrual_checkpoint/README.md`):** Enforces M-of-N signer quorum, minimum timelock delay, monotonic index/timestamp checks, and non-replay.
- **#1982 Stress test input rate limiter & fuzz suite (`contracts/liquidation/stress_test_input.ts`, `backend/src/services/stress_test_input/`):** Enforces bounded scenario validation, per-caller sliding-window rate limits, and deterministic fuzz-tested input coverage.
- **#1981 Short-lived scoped delegate tokens (`contracts/risk/delegate_record.ts`, `backend/src/services/delegate_record/`):** Enforces HMAC-SHA256 signed tokens with max 300s TTL, strict delegatee + scope verification, timing-safe signature checks, and immediate nonce revocation.
