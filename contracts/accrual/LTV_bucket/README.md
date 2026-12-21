# Hardening issues 1965–1968

These standalone TypeScript modules have no live callers yet. They do not change
deployed contracts. Adoption requires the trusted adapters described below.

- **1965:** `workers/src/jobs/interest_rate_model/index.ts` and the operator entry
  point `ops/runbooks/interest_rate_model.ts` verify audience, exact request origin,
  subject, pool, and `rate:update` scope before applying the signed rate.
- **1966:** `workers/src/jobs/LTV_bucket.ts` requires `ltv:update`. HMAC-SHA256
  tokens bind the exact basis-point value (0–10000), expire exclusively at
  `expiresAt`, and live at most 300 seconds. Times are integer Unix seconds.
  The issuer must authenticate and authorize operators before issuing tokens.
  Use a random key of at least 32 bytes, separate per environment and audience;
  never distribute it to clients. Workers should receive an authorizer from
  trusted server composition. Pass the actual transport origin and a configured
  allowlist, never origin or audience values chosen from token claims.
- **1967:** `contracts/positions/borrow_cap` checks authoritative debt plus the
  requested positive integer amount against the cap, including the exact cap
  boundary. Zero means no additional borrowing. Liquidation shares this check.
  Evidence must name a discrepant keeper submission in the same pool, no more
  than one hour old. `EvidenceStore.verify` must authenticate the submission and
  resolve canonical debt from finalized history. Intake alone never slashes or
  authorizes borrowing.
- **1968:** `packages/keeper-sdk/pool_stat_materialization` and its oracle entry
  point rebuild stats from finalized history. Reports cannot supply balances.
  Snapshot pool and ledger must match the report; balances must be nonnegative
  integers. Borrowed may exceed supplied: insolvency must remain observable.

## Integration contracts

`BucketStore.applyOnce` must atomically persist a unique `(subject, nonce)` and
the exact signed value, across all worker replicas and both scopes. Use a database
transaction/unique constraint; failed writes must not consume a nonce. Keep replay
records until token expiry. Do not implement replay protection with process memory.

`EvidenceStore.recordOnce` must use the canonical submission identity, not a
reporter-selected ID, as its uniqueness key and atomically enqueue adjudication.
Slashing requires the existing privileged adjudication flow. Borrow execution must
check the cap and write debt in one ledger transaction to prevent concurrent races.

`MaterializationStore.commitIfNewer` must atomically reject an equal/older ledger,
deduplicate report IDs and persist the report with the snapshot. Bound report
intake with authentication, rate limits and retention at the service boundary.

Inject audit sinks into the authorizer, liquidation check and materializer to
record outcomes. Sinks are isolated from execution failures. Do not log tokens,
keys or report reasons. Storage adapters must record commit, replay and failure
metrics; authorization success alone is not evidence of a committed write.

## Validation and rollout

Adjacent Vitest tests cover boundaries, tampering, scope mismatches, inactive
tokens, replay adapter behavior, evidence rejection and invalid snapshots.
They were added without execution at the user's request. These tests are not
wired into keeper-sdk's existing Node test runner; a Vitest workspace must include
them before CI can enforce them. Live adapter implementation and integration
tests remain necessary before enabling any caller. Disable the adopting caller
to roll back; preserve replay and evidence records.
