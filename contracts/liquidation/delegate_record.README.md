# Reviewable Delegate Records (#1935)

`contracts/liquidation/delegate_record.ts` implements a delegate-record
workflow with explicit human review.

## Lifecycle

| State | Meaning | Allowed next states |
| --- | --- | --- |
| `pending` | A delegator requested an allowance; no action is allowed yet | `approved`, `rejected`, `revoked` |
| `approved` | A distinct reviewer approved the request | `revoked`, `expired`, or one consume |
| `rejected` | A distinct reviewer refused the request | none |
| `revoked` | The delegator withdrew the request or record | none |
| `expired` | The record reached `expiresAt` | none |

## Rules

- Delegator and delegatee must be distinct valid identifiers.
- Scopes must come from `read`, `borrow`, `repay`, `liquidate`; duplicates are
  collapsed.
- `maxAmount`, when present, is an unsigned integer string.
- `expiresAt` must be after `createdAt`, and the lifetime must not exceed the
  policy `maxTtlSeconds` (default 7 days).
- The reviewer must be a valid third account, distinct from both delegator and
  delegatee. An optional `allowedReviewers` list restricts the set further.
- Every transition appends to `history`, bumps `version`, and is passed to the
  observability hooks (`onSubmitted`, `onReviewed`, `onRevoked`, `onExpired`,
  `onRejected`). Rejected attempts are also audited with their error code.
- `consume` is one-shot per record and checks delegatee, scope and expiry.
- `maxActivePerDelegator` caps pending/approved records (default 32).

## Errors

`DelegateRecordError.code` is one of `INVALID_RECORD`, `INVALID_SCOPE`,
`INVALID_TTL`, `DUPLICATE_RECORD`, `NOT_FOUND`, `INVALID_TRANSITION`,
`REVIEWER_NOT_ALLOWED`, `SELF_REVIEW`, `EXPIRED`, `MAX_ACTIVE_RECORDS`.

## Validation

```bash
npx vitest run fuzz/delegate_record
```
