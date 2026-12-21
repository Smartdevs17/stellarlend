# close_factor

Close factor quotes scoped by audience and origin claims (issue #1969).

A liquidation quote says how much of a borrower's debt one liquidation may repay.
`signCloseFactorClaims` signs it with HMAC-SHA256. `verifyCloseFactorClaims`
accepts it only when all of these hold:

| Check | Error code |
|---|---|
| Token is `<claims>.<signature>` with the required fields | `MALFORMED_TOKEN` |
| Signature matches (constant-time compare) | `BAD_SIGNATURE` |
| `aud` equals the verifying service | `WRONG_AUDIENCE` |
| `origin` is in the allow-list | `ORIGIN_NOT_ALLOWED` |
| Lifetime `exp - iat` is positive and at most `maxTtlSecs` (default 120) | `TTL_TOO_LONG` |
| Not issued in the future, not expired (5 s skew by default) | `NOT_YET_VALID`, `EXPIRED` |
| `closeFactorBps` is an integer in 1..=10000 | `INVALID_CLOSE_FACTOR` |

`scopedMaxRepay` also checks that the quote names the market and borrower being
liquidated (`SUBJECT_MISMATCH`), then bounds the repayment with `maxRepayable`
from `src/index.ts`, so the close factor math lives in one place.

The developer portal handler that uses this is `developer-portal/app/close_factor.ts`.

```bash
npx vitest run packages/stellarlend-math/close_factor
```
