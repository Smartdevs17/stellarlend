# contracts/pool/signed_intent_dispatcher

`no_std` signed intent dispatcher with short-lived scoped tokens (issue #1970).

A pool action runs only when every check passes, in this order:

| Check | Error |
|---|---|
| Intent signature verifies (host supplies `IntentVerifier`) | `BadSignature` |
| Token lifetime is positive and at most `max_token_ttl` | `TokenTtlTooLong` |
| `issued_at <= now < expires_at` | `TokenNotYetValid`, `TokenExpired` |
| Token holder and pool match the intent | `HolderMismatch`, `PoolMismatch` |
| Token scopes include the action | `ScopeMissing` |
| `now <= deadline` | `IntentExpired` |
| `amount > 0` | `InvalidAmount` |
| `(holder, nonce)` not used before | `NonceReplayed` |

A nonce is consumed only on success, so a forged or out-of-scope attempt cannot
burn a holder's nonce. Every attempt is appended to `audit_trail()` with its
outcome.

The TypeScript mirror for off-chain services is `contracts/accrual/signed_intent_dispatcher.ts`.

```bash
cargo test --manifest-path contracts/pool/signed_intent_dispatcher/Cargo.toml
npx vitest run contracts/accrual/signed_intent_dispatcher.test.ts
```
