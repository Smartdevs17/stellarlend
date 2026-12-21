# Backend Core Libraries (`backend/src/lib`)

Shared runtime primitives for the StellarLend backend:

- `clock.ts` — injectable wall-clock abstraction (`Clock`, `systemClock`).
- `tamperChain.ts` — canonical SHA-256 hash chaining, checkpointed bounded retention, and integrity verification (issue #1778).
- `queryBudget.ts` — per-tenant SQL query budget enforcement and slow-query classification (issue #1773).
- `db.ts` — budget-enforced, observable SQL database wrapper (`BudgetedDatabase`, `adaptPgPool`).
- `volatility_replay.ts` — nonce-bound replay guard for auction volatility feed updates (issue #1985).
- `position_NFT.ts` — tokenized lending position NFT metadata, risk-tiering, and transfer/burn guards (issue #1987).
- `liquidation_threshold.ts` — liquidation threshold update guardrails and abuse-report intake with logs/metrics (issue #1973; rules in `contracts/accrual/liquidation_threshold/README.md`).

---

## Per-Tenant SQL Query Budget & Slow-Query Classification (Issue #1773)

Multi-tenant workloads can introduce tail-latency spikes when a single noisy tenant saturates database connections, runs unbounded scans, or accumulates expensive query time. `queryBudget.ts` and `db.ts` bound every tenant's SQL hot path in concurrency, query count, cumulative execution time, optional row volume, and per-query deadline.

### Budget Dimensions

| Field | Default | Description |
| --- | --- | --- |
| `windowMs` | `60_000` (1 min) | Accounting window length in milliseconds |
| `maxQueriesPerWindow` | `100` | Maximum SQL statements per tenant per window |
| `maxTotalDurationMsPerWindow` | `10_000` (10 s) | Maximum cumulative SQL execution time per tenant per window |
| `maxConcurrentQueries` | `10` | Maximum simultaneous in-flight queries per tenant |
| `maxQueryDurationMs` | `5_000` (5 s) | Hard per-query timeout (also capped to remaining window duration budget) |
| `maxRowsPerWindow` | `undefined` (off) | Optional cap on cumulative rows returned/affected per window |

Per-tenant overrides can be configured at startup (`tenantOverrides`) or updated dynamically via `setTenantBudget()` / `removeTenantBudget()`. Memory is strictly bounded via LRU eviction of idle tenants (`maxTrackedTenants`, default `10_000`) and a fixed-capacity ring buffer of recent slow queries (`maxSlowQuerySamples`, default `200`).

### Slow-Query Classification

Every completed or failed query is normalized via `normalizeSqlFingerprint()` (comments stripped, literals and `$N` parameters replaced with `?`, `IN (...)` lists collapsed, truncated to 256 chars) so no PII or secret values leak into logs, metrics, or traces.

| Severity | Trigger |
| --- | --- |
| `normal` | Duration `< warnMs` (default `200 ms`) and no timeout/lock error |
| `slow` | Duration `>= warnMs` and `< criticalMs` (default `1_000 ms`) |
| `critical` | Duration `>= criticalMs`, timeout (`QueryTimeoutError` / PG `57014`), or lock contention (PG `55P03` / `40P01` / `40001`) |

Non-normal queries are assigned a primary root-cause category:

| Category | Detection Heuristic |
| --- | --- |
| `timeout` | Client deadline exceeded, `AbortError`, or PG `57014` statement timeout |
| `lock_contention` | PG `55P03` lock timeout, `40P01` deadlock, or `40001` serialization failure |
| `unbounded_scan` | Slow `SELECT` missing `LIMIT` (with no `WHERE` or `SELECT *`) or high row count (`>= 1_000`) |
| `heavy_aggregation` | Slow `SELECT` containing `JOIN`, `GROUP BY`, `HAVING`, `DISTINCT`, `UNION`, window `OVER (...)`, or subqueries |
| `bulk_mutation` | Slow `INSERT`/`UPDATE`/`DELETE` without `WHERE` or affecting high row count |
| `high_latency` | Slow query not matching structural heuristics (e.g., I/O or host load spike) |

### Observability Hooks

`BudgetedDatabase` and `QueryBudgetManager` accept injectable `logger`, `metrics`, and `tracer` adapters:

- **Logs**: structured JSON events `db.query.budget_exceeded` (`warn`), `db.query.slow` (`warn`), `db.query.critical_slow` (`error`), and `db.transaction.rollback_failed` (`error`).
- **Metrics**:
  - `db_query_total` (counter: `tenant_id`, `operation`, `severity`, `category`)
  - `db_query_duration_ms` (histogram: `tenant_id`, `operation`, `severity`)
  - `db_query_budget_in_flight` (gauge: `tenant_id`)
  - `db_query_budget_rejected_total` (counter: `tenant_id`, `reason`)
  - `db_query_error_total` (counter: `tenant_id`, `operation`, `error_code`, `category`)
  - `db_transaction_total` / `db_transaction_duration_ms` (`tenant_id`, `outcome`)
- **Traces**: `db.query` and `db.transaction` spans annotated with `db.tenant_id`, `db.operation`, `db.statement_fingerprint`, `db.target`, `db.duration_ms`, `db.row_count`, `db.slow_severity`, and `db.slow_category`.
- **Runtime Introspection**: `db.getTenantBudgetSnapshot(tenantId)`, `db.getSlowQueries(filter)`, and `db.getStats()`.

### Usage Example

```ts
import { Pool } from 'pg';
import { adaptPgPool, createBudgetedDatabase } from './db';

const primaryPool = adaptPgPool(new Pool({ connectionString: process.env.DATABASE_URL }));
const replicaPool = adaptPgPool(new Pool({ connectionString: process.env.READ_REPLICA_URL }));

export const db = createBudgetedDatabase({
  primary: primaryPool.executor,
  replica: replicaPool.executor,
  connectionFactory: primaryPool.connectionFactory,
  budgetOptions: {
    defaultBudget: {
      windowMs: 60_000,
      maxQueriesPerWindow: 120,
      maxTotalDurationMsPerWindow: 15_000,
      maxConcurrentQueries: 10,
      maxQueryDurationMs: 5_000,
    },
    tenantOverrides: {
      'institutional-desk-1': { maxQueriesPerWindow: 500, maxConcurrentQueries: 25 },
    },
    slowQueryThresholds: { warnMs: 200, criticalMs: 1_000 },
  },
});

// Read query routed to replica with per-tenant budget + slow-query classification
const positions = await db.query(
  { tenantId: 'desk-a', requestId: 'req-42', role: 'read', operationName: 'listPositions' },
  'SELECT id, health_factor FROM positions WHERE borrower = $1 LIMIT 50',
  ['G...'],
);

// Primary-pinned transaction where every statement is budgeted
await db.transaction({ tenantId: 'desk-a', requestId: 'req-43' }, async (tx) => {
  await tx.query('UPDATE accounts SET balance = balance - $1 WHERE id = $2', [100, 'a']);
  await tx.query('UPDATE accounts SET balance = balance + $1 WHERE id = $2', [100, 'b']);
});
```

### Validation

Run strict type-checking and the Vitest suite covering `clock.ts`, `queryBudget.ts`, and `db.ts`:

```bash
npx tsc --noEmit --strict backend/src/lib/clock.ts backend/src/lib/queryBudget.ts backend/src/lib/db.ts
npx vitest run backend/src/lib/
```
