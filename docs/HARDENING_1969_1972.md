# Hardening 1969 to 1972

| Issue | What changed | Where |
|---|---|---|
| #1969 | Close factor quotes are HMAC-signed and bound to an audience, origin, market and borrower, with a short lifetime. The portal checks the request Origin against the quote and logs and counts each outcome. | `packages/stellarlend-math/close_factor`, `developer-portal/app/close_factor.ts` |
| #1970 | Signed intents run only with a live, short-lived token scoped to the holder, pool and action. Nonces are single use and every attempt is audited. | `contracts/pool/signed_intent_dispatcher`, `contracts/accrual/signed_intent_dispatcher.ts` |
| #1971 | Supply cap changes need an Ed25519-signed governance intent that names the cap it replaces, with replay, step and below-supplied guards. The portal shows headroom only from a signed, fresh cap attestation. | `contracts/governance/supply_cap.ts`, `developer-portal/app/supply_cap` |
| #1972 | Protocol share split across recipients with strict input parsing, exact conservation and a seeded fuzz harness. | `contracts/rate_model/protocol_share.ts`, `fuzz/protocol_share` |

None of these modules is wired into a live flow yet, so rolling out changes
nothing a user can see until a caller adopts them. To roll back, remove the caller.
