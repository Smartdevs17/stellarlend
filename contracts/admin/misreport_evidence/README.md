# Misreport Evidence (#1936)

Oracle misreport evidence is validated in
`contracts/admin/misreport_evidence/index.ts` and submitted by keepers through
`packages/keeper-sdk/misreport_evidence.ts`.

## Intake rules

- `id`, `reporter`, `oracle` and `feed` must be valid identifiers; the reporter
  cannot be the oracle itself.
- `reason` is one of `price_deviation`, `stale_price`, `wrong_feed`,
  `out_of_bounds`, `other`.
- `reportedPrice` and `observedPrice` are positive unsigned integer strings.
- `observedAt` must not be in the future and must be within
  `maxEvidenceAgeSeconds` (default 3600s).
- Deviation is `floor(|reported - observed| * 10_000 / reported)` and must be
  at least `minDeviationBps` (default 50 bps).
- Signed evidence carries a 64-char lowercase hex signature over
  `misreportEvidenceMessage(evidence)`. Signature checks go through the injected
  `verifySignature` binding; `requireSignature` defaults to `true`.
- Duplicate ids and more than `maxOpenPerOracle` open records for one oracle
  are refused.
- Only an account accepted by the injected `isAdmin` binding may adjudicate.
  Open evidence resolves once to `upheld` or `dismissed`.
- Every state change and rejection emits a `MisreportEvidenceEvent` through
  `onEvent`; sink errors are isolated.

## Mock-friendly bindings

`MisreportEvidenceBindings` injects `nowSeconds`, `verifySignature`, `isAdmin`
and `onEvent`. `MisreportEvidenceKeeperClient` takes its own
`MisreportEvidenceBinding` (`submit`, `nowSeconds`, `sign`, `verifySignature`,
`isAdmin`, `onEvent`). Tests and dry runs can use
`createMockMisreportEvidenceBinding`, which keeps records in memory, enforces
duplicate ids and can queue one failure with `failNext`.

## Validation

```bash
npx vitest run contracts/admin/misreport_evidence/index.test.ts
```
