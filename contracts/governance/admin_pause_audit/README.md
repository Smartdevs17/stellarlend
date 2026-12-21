# Admin Pause Audit (#1940)

`contracts/governance/admin_pause_audit/index.ts` writes an audit record
inline for every admin pause and unpause action.

## Inline audit

Each write stores a frozen `StoredPauseAuditRecord` with a generated id,
tenant, actor, action (`pause` or `unpause`), optional reason, action time and
service `recordedAt`. `list(tenant, limit)` returns records newest first.
Persistence goes through the injectable `AdminPauseAuditStore` interface
(`write` and `list`); store failures surface as `STORE_FAILED` and do not
consume budget.

`InMemoryAdminPauseAuditStore` is the bounded default. It keeps at most
`maxRecords` records overall and `maxRecordsPerTenant` per tenant, evicting the
oldest matching record before writing.

## Per-tenant SQL budget

Each audit write costs one query and one row against the tenant's fixed
`windowSeconds` window (`windowStart = floor(now / windowSeconds) * windowSeconds`).
Budgets default to 100 queries and 100 rows per 60 seconds
(`DEFAULT_ADMIN_PAUSE_AUDIT_BUDGET`). A write over either cap is refused before
the store is called with:

- `BUDGET_EXCEEDED_QUERIES`
- `BUDGET_EXCEEDED_ROWS`

Refusals increment `budgetExceeded`, `budgetExceededQueries` or
`budgetExceededRows` in `getMetrics()` and emit a
`pause_audit_budget_exceeded` metric. Successful writes emit
`pause_audit_written`; validation and store failures emit
`pause_audit_rejected`. `getBudget(tenant)` reports used, remaining and window
details. Metric hook failures are isolated.

## Liquidation binding

`contracts/liquidation/admin_pause_audit.ts` is a thin binding: it calls the
governance auditor with the liquidation tenant (default `liquidation`) through
`recordPause`, `recordUnpause`, `list`, `getBudget` and `getMetrics`. It owns
no audit or budget logic.

## Validation

```bash
npx vitest run contracts/governance/admin_pause_audit contracts/liquidation/admin_pause_audit.test.ts
```
