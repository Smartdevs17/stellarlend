# Per-Tenant Borrow Cap Policy (`packages/keeper-sdk/borrow_cap`)

Deterministic `bigint` stroop-level per-tenant and global pool borrow cap
evaluation and headroom monitoring for StellarLend keepers (#1871), paired with
`backend/src/lib/borrow_cap.ts`.

## Capabilities

- **Effective Tenant Cap Derivation**: Resolves per-tenant ceilings from
  `hardCapStroops`, `shareBps` (or pool `defaultTenantShareBps`), and
  `globalMaxBorrowed` using exact integer arithmetic (`BPS_SCALE = 10_000n`).
- **Policy Guardrails**: Enforces pool emergency freeze, tenant suspension,
  policy expiry (`expiresAtSecs`), draw cooldowns (`cooldownSecs`), per-draw
  ceilings (`maxSingleDrawStroops`), per-tenant borrow caps, and global pool
  borrow caps, plus soft-warning alerts (`softWarningBps`).
- **Keeper Headroom Sweep**: `scanPoolTenantHeadroom` produces utilization and
  exhaustion snapshots across active tenants for proactive keeper alerting.
- **Observability**: Structured `logger`, `metrics`, and `tracer` hooks record
  every decision, rejection reason, soft warning, and utilization gauge.
