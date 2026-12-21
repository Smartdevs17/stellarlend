# contracts/oracle/wage_attested_limit

`no_std` wage-attested borrow limit with attestation-key rotation (issue #1974).
`contracts/admin/wage_attested_limit.ts` is the attester and verifier side: it
signs with HMAC-SHA256 and enforces the same key lifecycle.

## Rules

- Limit = `min(monthly_wage * multiplier_bps / 10_000, cap)`, using checked math.
- Attestations must not be dated in the future, must not be expired or older
  than `max_attestation_age_secs`, and must carry a nonce strictly greater than
  the borrower's last accepted one. A captured attestation cannot be replayed.
- Key lifecycle:

| Key state | Accepted? |
|---|---|
| active | yes |
| previous, inside its grace window | yes |
| previous, after the grace window | no (`KeyRetired`) |
| revoked | no, immediately (`KeyRevoked`) |
| any older or unknown id | no |

- Key ids only increase, so a retired key can never be re-added. The grace
  window is capped at `MAX_ROTATION_GRACE_SECS` (7 days). Secrets must be at
  least 32 bytes.
- The TS side reports `onAccepted` (including whether the grace key was used),
  `onRejected(code)`, `onRotated` and `onRevoked`. Wire these to logs and
  metrics. Only key ids are reported, never secrets.

## Secret rotation runbook

Scheduled rotation (for example every 90 days):

1. Generate a new secret of at least 32 random bytes, for example
   `openssl rand -hex 32`. Store it in the secret manager under the next key id
   (current id + 1). Never commit it or paste it in chat.
2. Rotate the keyring: `rotate(newKeyId, newSecret, graceSecs, now)` in the
   attester service, and `Keyring::rotate` in the contract (admin). Use a grace
   window at least as long as the longest attestation lifetime, typically 24 hours.
3. Watch the metrics. `onAccepted(..., viaGraceKey = true)` should fall to zero
   by the end of the window, and `onRejected('key_retired')` should stay flat.
4. After the grace window, delete the old secret from the secret manager.

Emergency rotation (suspected leak):

1. `revoke(leakedKeyId)` on both sides. Attestations under that key fail at once
   with `key_revoked`. If it was the active key, nothing verifies until step 2,
   which is the intended safe failure.
2. Rotate to a new key id with `graceSecs = 0`. A revoked key never gets grace.
3. Ask affected borrowers to re-attest. Their nonces keep increasing, so the old
   attestations stay unusable.

Rollback: if a rotation goes wrong within its grace window, the previous key
still verifies. Fix the new secret and rotate again to a higher id; ids are
never reused.

## Validation

```bash
cargo test --manifest-path contracts/oracle/wage_attested_limit/Cargo.toml
npx vitest run contracts/admin/wage_attested_limit.test.ts
```
