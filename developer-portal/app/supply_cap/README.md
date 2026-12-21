# developer-portal/app/supply_cap

Supply cap headroom for the developer portal (issue #1971).

`checkDepositHeadroom` reports how much more can be supplied to an asset and
whether a deposit fits. It trusts only a cap attestation signed with the
governance Ed25519 key (`stellarlend:cap-attestation:v1`). It refuses:

- a cap or supplied total that does not match the signature (`BAD_SIGNATURE`)
- an attestation for another asset (`WRONG_ASSET`)
- one older than 60 seconds or issued in the future (`STALE`)
- non-integer amounts or a negative deposit (`MALFORMED`)

Pass `onResult` to count outcomes in portal metrics.

Cap changes themselves are applied by `contracts/governance/supply_cap.ts`, which
accepts only Ed25519-signed intents from registered governance signers. An intent
names the cap it replaces, so it cannot be replayed against another starting
point. Each nonce works once, increases are limited per step (`maxIncreaseBps`),
and a cap below the supplied total needs `allowBelowSupplied`. Every attempt goes
to the audit callback with its outcome. A rejected intent does not use up its nonce.

```bash
npx vitest run developer-portal/app/supply_cap contracts/governance/supply_cap.test.ts
```
