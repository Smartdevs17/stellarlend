# lender_yield_history

Canonical lender yield history module (issue #1911).

## Layout

| Path | Role |
|---|---|
| `contracts/accrual/lender_yield_history/index.ts` | Contract module — encoding, validation, signature verification |
| `contracts/accrual/lender_yield_history/index.test.ts` | Unit tests (Vitest) |
| `packages/keeper-sdk/lender_yield_history.ts` | Keeper-SDK job manifest — fetch, verify, persist |
| `workers/src/jobs/lender_yield_history.ts` | Worker entry-point (re-exports the manifest) |

## Wire format

History is a flat array of 16-byte big-endian records:

```
bytes  0–7:  timestamp_secs (u64, big-endian)
bytes  8–15: yield_bps      (u64, big-endian, 0–100 000)
```

Constraints enforced before any record is decoded:

- `Content-Length` must be present and ≤ 2 048 bytes (128 × 16).
- Body bytes must equal the declared `Content-Length` exactly.
- Payload length must be a multiple of 16.
- Record count must be 2–128.
- Ed25519 signature (64 bytes) over the exact encoded bytes, delivered in `X-Yield-Signature` (hex or base64url).

Per-record constraints:

- Timestamps must strictly increase.
- No timestamp may exceed the keeper clock (`nowSecs`).
- The newest timestamp must be within `maxAgeSecs` of the keeper clock.
- `yield_bps` ≤ 100 000.

## Observability

`runLenderYieldHistoryJob` wires three injectable sinks:

| Sink | What it receives |
|---|---|
| `log` | `{ level, pool, code, ledger }` — outcome code only, never payload |
| `metric` | `yield_history_job` counter tagged `{ pool, code }` |
| `trace` | `lender_yield_history.run` span with `{ pool, code, ledger, nowSeconds }` |

Sinks are isolated: a throwing sink does not abort the job.

## Rollback

Stop scheduling `workers/src/jobs/lender_yield_history.ts`. No deployed contract changes.

## Validation

```bash
# Contract module unit tests
npx vitest run contracts/accrual/lender_yield_history/index.test.ts

# Keeper-SDK type check
npm run typecheck --workspace=packages/keeper-sdk
```

## Relationship to previous locations

The logic previously lived in two places:

- `contracts/rate_model/lender_yield_history/` — Rust crate (issue #1979, unchanged)
- `fuzz/lender_yield_history.ts` — TypeScript mirror used only for fuzz testing

This module is the single TypeScript canonical source. `fuzz/lender_yield_history.ts`
is superseded and may be removed in a follow-up cleanup once adopters migrate.
