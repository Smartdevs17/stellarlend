# Rate Model Delegate Record (#1903)

Human-in-the-loop review workflow for rate-model delegation, built directly on
[`contracts/liquidation/delegate_record.ts`](../../liquidation/delegate_record.ts)
and bound to admin reviewers in
[`contracts/admin/delegate_record.ts`](../../admin/delegate_record.ts).

## Guarantees

- Every delegation enters as `pending` with a bounded rate-model change spec
  (`baseRateBps`, `slope1Bps`, `slope2Bps` in `0..=10000`, `kinkBps` in `1..=9999`).
- Approvals and rejections require a third-party human reviewer (never the
  delegator or delegatee) and a non-empty review rationale.
- Approved records are single-use within `[createdAt, expiresAt)` and preserve an
  append-only, versioned audit trail.

## Validation

```bash
npx vitest run contracts/rate_model/delegate_record contracts/admin/delegate_record.test.ts
```
