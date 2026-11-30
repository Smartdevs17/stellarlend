import { describe, expect, it, vi } from 'vitest';
import type { Clock } from '../clock';
import {
  BudgetedDatabase,
  InvalidQueryError,
  QueryAbortedError,
  QueryBudgetExceededError,
  QueryTimeoutError,
  adaptPgPool,
  createBudgetedDatabase,
  type DbLogger,
  type DbMetrics,
  type DbSpan,
  type DbTracer,
  type PgPoolLike,
  type SqlExecutionOptions,
  type SqlExecutor,
  type SqlQueryResult,
} from '../db';

function createMockExecutor(
  impl: (
    sql: string,
    params?: readonly unknown[],
    options?: SqlExecutionOptions,
  ) => Promise<SqlQueryResult<unknown>>,
) {
  const spy = vi.fn(impl);
  const executor: SqlExecutor = {
    query<TRow = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
      options?: SqlExecutionOptions,
    ): Promise<SqlQueryResult<TRow>> {
      return spy(sql, params, options) as Promise<SqlQueryResult<TRow>>;
    },
  };
  return { executor, spy };
}

function createFakeClock(initialMs = 1_700_000_000_000): Clock & {
  advance(deltaMs: number): void;
} {
  let now = initialMs;
  return {
    nowMilliseconds: () => now,
    nowSeconds: () => Math.floor(now / 1000),
    nowDate: () => new Date(now),
    advance(deltaMs: number) {
      now += deltaMs;
    },
  };
}

interface RecordedSpan {
  name: string;
  attributes: Record<string, string | number | boolean>;
  status?: { code: 'ok' | 'error'; message?: string };
  exceptions: unknown[];
  ended: boolean;
}

function createObservabilityHarness() {
  const logs: Array<{ level: 'info' | 'warn' | 'error'; event: string; fields?: Record<string, unknown> }> = [];
  const increments: Array<{ name: string; labels?: Record<string, string | number>; value?: number }> = [];
  const observations: Array<{ name: string; value: number; labels?: Record<string, string | number> }> = [];
  const gauges: Array<{ name: string; value: number; labels?: Record<string, string | number> }> = [];
  const spans: RecordedSpan[] = [];

  const logger: DbLogger = {
    info: (event, fields) => logs.push({ level: 'info', event, fields }),
    warn: (event, fields) => logs.push({ level: 'warn', event, fields }),
    error: (event, fields) => logs.push({ level: 'error', event, fields }),
  };

  const metrics: DbMetrics = {
    increment: (name, labels, value) => increments.push({ name, labels, value }),
    observe: (name, value, labels) => observations.push({ name, value, labels }),
    gauge: (name, value, labels) => gauges.push({ name, value, labels }),
  };

  const tracer: DbTracer = {
    startSpan(name, attributes = {}): DbSpan {
      const record: RecordedSpan = {
        name,
        attributes: { ...attributes },
        exceptions: [],
        ended: false,
      };
      spans.push(record);
      return {
        setAttribute(key, value) {
          record.attributes[key] = value;
        },
        setStatus(status) {
          record.status = status;
        },
        recordException(error) {
          record.exceptions.push(error);
        },
        end() {
          record.ended = true;
        },
      };
    },
  };

  return { logs, increments, observations, gauges, spans, logger, metrics, tracer };
}

describe('BudgetedDatabase', () => {
  it('executes queries, classifies normal/slow/critical queries, and emits traces, metrics, and logs', async () => {
    const clock = createFakeClock();
    const obs = createObservabilityHarness();

    let nextDelayMs = 15;
    const primary: SqlExecutor = {
      async query<TRow>(sql: string): Promise<SqlQueryResult<TRow>> {
        clock.advance(nextDelayMs);
        return {
          rows: [{ id: 1, sql }] as unknown as TRow[],
          rowCount: 1,
        };
      },
    };

    const db = createBudgetedDatabase({
      primary,
      clock,
      logger: obs.logger,
      metrics: obs.metrics,
      tracer: obs.tracer,
      budgetOptions: {
        slowQueryThresholds: { warnMs: 100, criticalMs: 500 },
      },
    });

    // 1. Fast normal query
    const fast = await db.query(
      { tenantId: 'desk-1', requestId: 'req-1', operationName: 'getPosition' },
      'SELECT id, debt FROM positions WHERE id = $1 LIMIT 1',
      ['pos-1'],
    );
    expect(fast.rows).toHaveLength(1);
    expect(fast.durationMs).toBe(15);
    expect(fast.classification.severity).toBe('normal');
    expect(fast.classification.category).toBe('none');
    expect(fast.target).toBe('primary');

    // 2. Slow unbounded scan
    nextDelayMs = 250;
    const slow = await db.query(
      { tenantId: 'desk-1', requestId: 'req-2' },
      'SELECT * FROM positions',
    );
    expect(slow.classification.severity).toBe('slow');
    expect(slow.classification.category).toBe('unbounded_scan');

    // 3. Critical heavy aggregation
    nextDelayMs = 600;
    const critical = await db.query(
      { tenantId: 'desk-1', requestId: 'req-3' },
      'SELECT p.asset, SUM(p.debt) FROM positions p JOIN pools pl ON pl.id = p.pool_id WHERE pl.active = true GROUP BY p.asset LIMIT 10',
    );
    expect(critical.classification.severity).toBe('critical');
    expect(critical.classification.category).toBe('heavy_aggregation');

    // Traces recorded and ended with sanitized attributes
    expect(obs.spans).toHaveLength(3);
    expect(obs.spans.every((s) => s.ended && s.status?.code === 'ok')).toBe(true);
    expect(obs.spans[2]?.attributes['db.slow_severity']).toBe('critical');
    expect(obs.spans[2]?.attributes['db.slow_category']).toBe('heavy_aggregation');
    expect(obs.spans[0]?.attributes['db.statement_fingerprint']).toBe(
      'SELECT id, debt FROM positions WHERE id = ? LIMIT ?',
    );

    // Slow query history and stats reflect classified queries
    expect(db.getSlowQueries({ tenantId: 'desk-1' })).toHaveLength(2);
    expect(db.getStats().totalQueries).toBe(3);
    expect(db.getStats().slowQueries).toBe(1);
    expect(db.getStats().criticalQueries).toBe(1);
    expect(obs.logs.some((l) => l.event === 'db.query.slow' && l.level === 'warn')).toBe(true);
    expect(obs.logs.some((l) => l.event === 'db.query.critical_slow' && l.level === 'error')).toBe(true);
    expect(obs.observations.filter((m) => m.name === 'db_query_duration_ms')).toHaveLength(3);
  });

  it('isolates tenants under concurrency and count pressure without touching DB on rejection', async () => {
    const { executor: primary, spy: querySpy } = createMockExecutor(async () => ({
      rows: [{ ok: true }],
      rowCount: 1,
    }));
    const obs = createObservabilityHarness();

    const db = new BudgetedDatabase({
      primary,
      logger: obs.logger,
      metrics: obs.metrics,
      tracer: obs.tracer,
      budgetOptions: {
        defaultBudget: {
          windowMs: 60_000,
          maxQueriesPerWindow: 2,
          maxConcurrentQueries: 2,
          maxTotalDurationMsPerWindow: 5_000,
          maxQueryDurationMs: 2_000,
        },
      },
    });

    await db.query({ tenantId: 'noisy' }, 'SELECT 1');
    await db.query({ tenantId: 'noisy' }, 'SELECT 1');

    // 3rd query for noisy tenant is rejected BEFORE hitting the underlying executor
    await expect(db.query({ tenantId: 'noisy' }, 'SELECT 1')).rejects.toThrowError(
      QueryBudgetExceededError,
    );
    expect(querySpy).toHaveBeenCalledTimes(2);

    // Rejected span is still closed and tagged
    const rejectedSpan = obs.spans[obs.spans.length - 1];
    expect(rejectedSpan?.ended).toBe(true);
    expect(rejectedSpan?.attributes['db.budget.rejected']).toBe(true);
    expect(rejectedSpan?.attributes['db.budget.error_code']).toBe('QUERY_BUDGET_COUNT_EXCEEDED');

    // Healthy tenant proceeds unaffected
    const okResult = await db.query({ tenantId: 'healthy' }, 'SELECT 1');
    expect(okResult.rowCount).toBe(1);
    expect(querySpy).toHaveBeenCalledTimes(3);
  });

  it('aborts runaway queries on timeout, classifies as critical timeout, and releases concurrency slot', async () => {
    let observedAbort = false;
    const primary: SqlExecutor = {
      query<TRow>(
        _sql: string,
        _params?: readonly unknown[],
        options?: SqlExecutionOptions,
      ): Promise<SqlQueryResult<TRow>> {
        return new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => {
            observedAbort = true;
            reject(new Error('driver aborted'));
          });
        });
      },
    };

    const obs = createObservabilityHarness();
    const db = createBudgetedDatabase({
      primary,
      logger: obs.logger,
      metrics: obs.metrics,
      tracer: obs.tracer,
      budgetOptions: {
        defaultBudget: {
          maxConcurrentQueries: 1,
          maxQueryDurationMs: 40,
        },
      },
    });

    await expect(
      db.query({ tenantId: 'tenant-timeout' }, 'SELECT pg_sleep(10)'),
    ).rejects.toThrowError(QueryTimeoutError);

    expect(observedAbort).toBe(true);
    // Concurrency slot must be released so tenant isn't deadlocked
    expect(db.getTenantBudgetSnapshot('tenant-timeout').inFlight).toBe(0);
    expect(db.getStats().activeQueries).toBe(0);

    const [slowSample] = db.getSlowQueries({ tenantId: 'tenant-timeout' });
    expect(slowSample?.classification.severity).toBe('critical');
    expect(slowSample?.classification.category).toBe('timeout');
    expect(obs.increments.some((m) => m.name === 'db_query_error_total')).toBe(true);
  });

  it('respects external AbortSignal both pre-aborted and mid-flight', async () => {
    const { executor: primary, spy: primarySpy } = createMockExecutor(
      (_sql, _params, options) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new Error('canceled')));
        }),
    );

    const db = createBudgetedDatabase({
      primary,
    });

    // Pre-aborted signal never hits DB or budget
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      db.query({ tenantId: 't1', signal: preAborted.signal }, 'SELECT 1'),
    ).rejects.toThrowError(QueryAbortedError);
    expect(primarySpy).not.toHaveBeenCalled();
    expect(db.getTenantBudgetSnapshot('t1').queriesInWindow).toBe(0);

    // Mid-flight abort rejects cleanly, releases concurrency slot, and is not misclassified as DB timeout
    const controller = new AbortController();
    const pending = db.query({ tenantId: 't1', signal: controller.signal }, 'SELECT 1');
    controller.abort();
    await expect(pending).rejects.toThrowError(QueryAbortedError);
    expect(db.getTenantBudgetSnapshot('t1').inFlight).toBe(0);
    expect(db.getSlowQueries({ tenantId: 't1' })).toHaveLength(0);
  });

  it('classifies PostgreSQL lock contention errors (55P03) and releases budget lease', async () => {
    const lockErr = Object.assign(new Error('could not obtain lock on row in relation "loans"'), {
      code: '55P03',
    });
    const obs = createObservabilityHarness();

    const db = createBudgetedDatabase({
      primary: {
        async query() {
          throw lockErr;
        },
      },
      logger: obs.logger,
      metrics: obs.metrics,
      tracer: obs.tracer,
    });

    await expect(
      db.query({ tenantId: 't-lock' }, 'UPDATE loans SET debt = $1 WHERE id = $2', [100, 'loan-1']),
    ).rejects.toThrow('could not obtain lock');

    expect(db.getTenantBudgetSnapshot('t-lock').inFlight).toBe(0);
    const [sample] = db.getSlowQueries({ tenantId: 't-lock' });
    expect(sample?.classification.severity).toBe('critical');
    expect(sample?.classification.category).toBe('lock_contention');
    expect(obs.logs.some((l) => l.event === 'db.query.critical_slow' && l.level === 'error')).toBe(
      true,
    );
    expect(obs.spans[0]?.attributes['db.error_code']).toBe('55P03');
  });

  it('routes read queries to replica when configured and write queries to primary', async () => {
    const { executor: primary, spy: primarySpy } = createMockExecutor(async () => ({
      rows: [{ source: 'primary' }],
      rowCount: 1,
    }));
    const { executor: replica, spy: replicaSpy } = createMockExecutor(async () => ({
      rows: [{ source: 'replica' }],
      rowCount: 1,
    }));

    const db = createBudgetedDatabase({
      primary,
      replica,
    });

    const readRes = await db.query(
      { tenantId: 't1', role: 'read' },
      'SELECT * FROM pools WHERE id = $1 LIMIT 1',
      ['xlm'],
    );
    expect(readRes.target).toBe('replica');
    expect(replicaSpy).toHaveBeenCalledTimes(1);
    expect(primarySpy).toHaveBeenCalledTimes(0);

    const writeRes = await db.query(
      { tenantId: 't1', role: 'write' },
      'UPDATE pools SET liquidity = $1 WHERE id = $2',
      [500, 'xlm'],
    );
    expect(writeRes.target).toBe('primary');
    expect(primarySpy).toHaveBeenCalledTimes(1);

    // Default role omits replica routing to preserve read-after-write consistency
    const defaultRes = await db.query({ tenantId: 't1' }, 'SELECT 1');
    expect(defaultRes.target).toBe('primary');
    expect(primarySpy).toHaveBeenCalledTimes(2);
  });

  it('executes transactions with BEGIN/COMMIT, ROLLBACK on failure, and per-statement budgeting', async () => {
    const executedSql: string[] = [];
    const releaseSpy = vi.fn();

    const mockPool: PgPoolLike = {
      async query<TRow>(text: string) {
        executedSql.push(text);
        return { rows: [] as TRow[], rowCount: 0 };
      },
      async connect() {
        return {
          async query<TRow>(text: string) {
            executedSql.push(text);
            return { rows: [{ ok: true }] as unknown as TRow[], rowCount: 1 };
          },
          release: releaseSpy,
        };
      },
    };

    const pgAdapter = adaptPgPool(mockPool);
    const obs = createObservabilityHarness();
    const db = createBudgetedDatabase({
      primary: pgAdapter.executor,
      connectionFactory: pgAdapter.connectionFactory,
      logger: obs.logger,
      metrics: obs.metrics,
      tracer: obs.tracer,
      budgetOptions: {
        defaultBudget: { maxQueriesPerWindow: 3 },
      },
    });

    // Successful transaction commits and releases client
    const txResult = await db.transaction({ tenantId: 'tx-tenant', requestId: 'req-tx' }, async (tx) => {
      await tx.query('UPDATE accounts SET balance = balance - $1 WHERE id = $2', [100, 'a']);
      await tx.query('UPDATE accounts SET balance = balance + $1 WHERE id = $2', [100, 'b']);
      return 'transferred';
    });

    expect(txResult).toBe('transferred');
    expect(executedSql).toEqual([
      'BEGIN',
      'UPDATE accounts SET balance = balance - $1 WHERE id = $2',
      'UPDATE accounts SET balance = balance + $1 WHERE id = $2',
      'COMMIT',
    ]);
    expect(releaseSpy).toHaveBeenCalledTimes(1);
    expect(db.getTenantBudgetSnapshot('tx-tenant').queriesInWindow).toBe(2);

    // Next transaction exceeds tenant query budget on 2nd statement -> rolls back and releases client
    executedSql.length = 0;
    await expect(
      db.transaction({ tenantId: 'tx-tenant' }, async (tx) => {
        await tx.query('SELECT 1'); // 3rd query (allowed)
        await tx.query('SELECT 2'); // 4th query (rejected!)
      }),
    ).rejects.toThrowError(QueryBudgetExceededError);

    expect(executedSql).toEqual(['BEGIN', 'SELECT 1', 'ROLLBACK']);
    expect(releaseSpy).toHaveBeenCalledTimes(2);
    expect(
      obs.increments.some(
        (m) => m.name === 'db_transaction_total' && m.labels?.outcome === 'committed',
      ),
    ).toBe(true);
    expect(
      obs.increments.some(
        (m) => m.name === 'db_transaction_total' && m.labels?.outcome === 'rolled_back',
      ),
    ).toBe(true);
  });

  it('preserves original error if rollback also throws inside a transaction', async () => {
    const obs = createObservabilityHarness();
    const releaseSpy = vi.fn();

    const db = createBudgetedDatabase({
      primary: {
        query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
      },
      connectionFactory: {
        async connect() {
          return {
            query: vi.fn(async () => {
              throw new Error('constraint violation');
            }),
            begin: vi.fn(async () => undefined),
            commit: vi.fn(async () => undefined),
            rollback: vi.fn(async () => {
              throw new Error('connection dropped during rollback');
            }),
            release: releaseSpy,
          };
        },
      },
      logger: obs.logger,
    });

    await expect(
      db.transaction({ tenantId: 't-rb' }, async (tx) => {
        await tx.query('INSERT INTO loans VALUES ($1)', ['bad']);
      }),
    ).rejects.toThrow('constraint violation');

    expect(releaseSpy).toHaveBeenCalledTimes(1);
    expect(obs.logs.some((l) => l.event === 'db.transaction.rollback_failed')).toBe(true);
  });

  it('validates invalid SQL, invalid timeoutMs, and missing primary executor', async () => {
    expect(
      () => new BudgetedDatabase({ primary: null as unknown as SqlExecutor }),
    ).toThrowError(InvalidQueryError);

    const db = createBudgetedDatabase({
      primary: { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) },
    });

    await expect(db.query({ tenantId: 't1' }, '   ')).rejects.toThrowError(InvalidQueryError);
    await expect(db.query({ tenantId: 't1', timeoutMs: -5 }, 'SELECT 1')).rejects.toThrowError(
      InvalidQueryError,
    );
  });
});
