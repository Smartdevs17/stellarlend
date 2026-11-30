import { describe, expect, it, vi } from 'vitest';
import type { Clock } from '../clock';
import {
  QueryBudgetExceededError,
  QueryBudgetManager,
  classifyQuery,
  createQueryBudgetManager,
  detectSqlOperation,
  normalizeSqlFingerprint,
  type QueryBudgetLogger,
  type QueryBudgetMetrics,
} from '../queryBudget';

function createFakeClock(initialMs = 1_700_000_000_000): Clock & {
  advance(deltaMs: number): void;
  set(nowMs: number): void;
} {
  let now = initialMs;
  return {
    nowMilliseconds: () => now,
    nowSeconds: () => Math.floor(now / 1000),
    nowDate: () => new Date(now),
    advance(deltaMs: number) {
      now += deltaMs;
    },
    set(nowMs: number) {
      now = nowMs;
    },
  };
}

function createObservabilityCapture() {
  const logs: Array<{ level: 'info' | 'warn' | 'error'; event: string; fields?: Record<string, unknown> }> = [];
  const increments: Array<{ name: string; labels?: Record<string, string | number>; value?: number }> = [];
  const observations: Array<{ name: string; value: number; labels?: Record<string, string | number> }> = [];
  const gauges: Array<{ name: string; value: number; labels?: Record<string, string | number> }> = [];

  const logger: QueryBudgetLogger = {
    info: (event, fields) => logs.push({ level: 'info', event, fields }),
    warn: (event, fields) => logs.push({ level: 'warn', event, fields }),
    error: (event, fields) => logs.push({ level: 'error', event, fields }),
  };

  const metrics: QueryBudgetMetrics = {
    increment: (name, labels, value) => increments.push({ name, labels, value }),
    observe: (name, value, labels) => observations.push({ name, value, labels }),
    gauge: (name, value, labels) => gauges.push({ name, value, labels }),
  };

  return { logs, increments, observations, gauges, logger, metrics };
}

describe('normalizeSqlFingerprint', () => {
  it('strips comments, scrubs literals/params, collapses IN lists, and preserves identifiers', () => {
    const sql = `
      /* fetch active loans */
      SELECT id, pool_v2_id, amount
      FROM loans_v2 -- tenant scoped
      WHERE borrower = 'GABC1234567890'
        AND status IN ('active', 'grace', 'default')
        AND principal > 12500.50
        AND pool_id = $1
      LIMIT 50
    `;

    const fp = normalizeSqlFingerprint(sql);
    expect(fp).toBe(
      'SELECT id, pool_v2_id, amount FROM loans_v2 WHERE borrower = ? AND status IN (?) AND principal > ? AND pool_id = ? LIMIT ?',
    );
    expect(fp).not.toContain('GABC1234567890');
    expect(fp).not.toContain('12500.50');
  });

  it('truncates long SQL fingerprints to the requested maximum length', () => {
    const longSql = `SELECT ${Array.from({ length: 60 }, (_, i) => `col_${i}`).join(', ')} FROM positions`;
    const fp = normalizeSqlFingerprint(longSql, 64);
    expect(fp.length).toBe(64);
    expect(fp.endsWith('...')).toBe(true);
  });
});

describe('detectSqlOperation', () => {
  it('detects standard SQL operations including CTEs and leading comments', () => {
    expect(detectSqlOperation('SELECT * FROM pools')).toBe('SELECT');
    expect(detectSqlOperation('-- comment\nINSERT INTO loans VALUES ($1)')).toBe('INSERT');
    expect(detectSqlOperation('UPDATE positions SET hf = $1 WHERE id = $2')).toBe('UPDATE');
    expect(detectSqlOperation('DELETE FROM sessions WHERE expired_at < $1')).toBe('DELETE');
    expect(detectSqlOperation('CREATE INDEX idx_loans ON loans(borrower)')).toBe('DDL');
    expect(detectSqlOperation('BEGIN')).toBe('TRANSACTION');
    expect(
      detectSqlOperation('WITH stale AS (SELECT id FROM loans) DELETE FROM loans WHERE id IN (SELECT id FROM stale)'),
    ).toBe('DELETE');
    expect(detectSqlOperation('WITH cte AS (SELECT 1) SELECT * FROM cte')).toBe('SELECT');
    expect(detectSqlOperation('   ')).toBe('OTHER');
  });
});

describe('classifyQuery', () => {
  it('classifies fast queries as normal with category none', () => {
    const result = classifyQuery({
      sql: 'SELECT id, balance FROM positions WHERE id = $1 LIMIT 1',
      durationMs: 25,
      rowCount: 1,
    });

    expect(result.severity).toBe('normal');
    expect(result.category).toBe('none');
    expect(result.operation).toBe('SELECT');
    expect(result.reasons).toEqual([]);
  });

  it('classifies slow unbounded SELECT without WHERE/LIMIT as unbounded_scan', () => {
    const result = classifyQuery({
      sql: 'SELECT * FROM positions',
      durationMs: 350,
      rowCount: 5_000,
    });

    expect(result.severity).toBe('slow');
    expect(result.category).toBe('unbounded_scan');
    expect(result.reasons).toContain('duration_exceeded_warn_threshold');
    expect(result.reasons).toContain('missing_where_clause');
    expect(result.reasons).toContain('missing_limit_clause');
    expect(result.reasons).toContain('high_row_count');
  });

  it('classifies slow JOIN/GROUP BY queries with LIMIT as heavy_aggregation', () => {
    const result = classifyQuery({
      sql: `
        SELECT p.asset, SUM(p.collateral)
        FROM positions p
        JOIN pools pl ON pl.id = p.pool_id
        WHERE pl.active = true
        GROUP BY p.asset
        LIMIT 20
      `,
      durationMs: 450,
      rowCount: 20,
    });

    expect(result.severity).toBe('slow');
    expect(result.category).toBe('heavy_aggregation');
    expect(result.reasons).toContain('aggregation_join_or_subquery');
  });

  it('classifies slow unfiltered UPDATE/DELETE as bulk_mutation', () => {
    const result = classifyQuery({
      sql: 'UPDATE positions SET synced = true',
      durationMs: 1_250,
      rowCount: 8_000,
    });

    expect(result.severity).toBe('critical');
    expect(result.category).toBe('bulk_mutation');
    expect(result.reasons).toContain('duration_exceeded_critical_threshold');
    expect(result.reasons).toContain('unfiltered_mutation_without_where');
    expect(result.reasons).toContain('high_row_count');
  });

  it('classifies timed-out or PG 57014 queries as critical timeout', () => {
    const result = classifyQuery({
      sql: 'SELECT id FROM positions WHERE borrower = $1 LIMIT 10',
      durationMs: 50,
      errorCode: '57014',
      errorMessage: 'canceling statement due to statement timeout',
    });

    expect(result.severity).toBe('critical');
    expect(result.category).toBe('timeout');
    expect(result.reasons).toContain('query_timeout_or_deadline_exceeded');
  });

  it('classifies lock timeout (55P03) and deadlocks (40P01) as critical lock_contention', () => {
    const result = classifyQuery({
      sql: 'UPDATE loans SET debt = debt + $1 WHERE id = $2',
      durationMs: 80,
      errorCode: '40P01',
      errorMessage: 'deadlock detected',
    });

    expect(result.severity).toBe('critical');
    expect(result.category).toBe('lock_contention');
    expect(result.reasons).toContain('lock_wait_or_deadlock_detected');
  });

  it('falls back to high_latency for slow indexed point lookups', () => {
    const result = classifyQuery({
      sql: 'SELECT id, balance FROM positions WHERE id = $1 LIMIT 1',
      durationMs: 280,
      rowCount: 1,
    });

    expect(result.severity).toBe('slow');
    expect(result.category).toBe('high_latency');
  });
});

describe('QueryBudgetManager', () => {
  it('enforces per-tenant query count ceilings and resets cleanly on window rollover', () => {
    const clock = createFakeClock(10_000);
    const obs = createObservabilityCapture();
    const manager = createQueryBudgetManager({
      clock,
      logger: obs.logger,
      metrics: obs.metrics,
      defaultBudget: {
        windowMs: 60_000,
        maxQueriesPerWindow: 2,
        maxTotalDurationMsPerWindow: 5_000,
        maxConcurrentQueries: 2,
        maxQueryDurationMs: 2_000,
      },
    });

    const l1 = manager.acquire('tenant-a');
    clock.advance(20);
    l1.release({ sql: 'SELECT 1', rowCount: 1 });

    const l2 = manager.acquire('tenant-a');
    clock.advance(30);
    l2.release({ sql: 'SELECT 2', rowCount: 1 });

    // Third query within same window is rejected
    expect(() => manager.acquire('tenant-a')).toThrowError(QueryBudgetExceededError);
    try {
      manager.acquire('tenant-a');
    } catch (err) {
      expect(err).toBeInstanceOf(QueryBudgetExceededError);
      const budgetErr = err as QueryBudgetExceededError;
      expect(budgetErr.code).toBe('QUERY_BUDGET_COUNT_EXCEEDED');
      expect(budgetErr.tenantId).toBe('tenant-a');
      expect(budgetErr.limit).toBe(2);
      expect(budgetErr.current).toBe(2);
      expect(budgetErr.retryAfterMs).toBe(60_000 - 50);
    }

    // Tenant B is completely isolated from Tenant A's exhaustion
    const bLease = manager.acquire('tenant-b');
    bLease.release({ sql: 'SELECT 1', rowCount: 1 });

    // Advance past tenant-a's window -> budget resets
    clock.advance(60_000);
    const l3 = manager.acquire('tenant-a');
    l3.release({ sql: 'SELECT 3', rowCount: 1 });
    expect(manager.getTenantSnapshot('tenant-a').queriesInWindow).toBe(1);
    expect(manager.getTenantSnapshot('tenant-a').remainingQueries).toBe(1);
  });

  it('enforces maxConcurrentQueries and prevents double-release corruption', () => {
    const clock = createFakeClock();
    const manager = new QueryBudgetManager({
      clock,
      defaultBudget: { maxConcurrentQueries: 2 },
    });

    const l1 = manager.acquire('tenant-a');
    const l2 = manager.acquire('tenant-a');

    expect(() => manager.acquire('tenant-a')).toThrowError(QueryBudgetExceededError);
    expect(manager.getTenantSnapshot('tenant-a').inFlight).toBe(2);

    // Double release is idempotent and must not drop inFlight below 1
    const c1 = l1.release({ sql: 'SELECT 1', durationMs: 10 });
    const c1Again = l1.release({ sql: 'SELECT 1', durationMs: 999 });
    expect(c1Again).toBe(c1);
    expect(manager.getTenantSnapshot('tenant-a').inFlight).toBe(1);

    // Slot is now free for a new concurrent query
    const l3 = manager.acquire('tenant-a');
    expect(manager.getTenantSnapshot('tenant-a').inFlight).toBe(2);
    l2.release({ sql: 'SELECT 2', durationMs: 10 });
    l3.release({ sql: 'SELECT 3', durationMs: 10 });
    expect(manager.getTenantSnapshot('tenant-a').inFlight).toBe(0);
    expect(manager.getStats().activeQueries).toBe(0);
  });

  it('enforces cumulative duration budget and caps per-query timeout to remaining budget', () => {
    const clock = createFakeClock();
    const manager = new QueryBudgetManager({
      clock,
      defaultBudget: {
        windowMs: 60_000,
        maxQueriesPerWindow: 100,
        maxTotalDurationMsPerWindow: 1_000,
        maxQueryDurationMs: 800,
      },
    });

    const l1 = manager.acquire('tenant-a');
    expect(l1.timeoutMs).toBe(800);
    clock.advance(750);
    l1.release({ sql: 'SELECT id FROM positions WHERE id = $1 LIMIT 1' });

    // Only 250ms remaining in window, so next lease timeout is capped at 250ms
    const l2 = manager.acquire('tenant-a');
    expect(l2.timeoutMs).toBe(250);
    clock.advance(250);
    l2.release({ sql: 'SELECT id FROM positions WHERE id = $1 LIMIT 1' });

    // Cumulative duration reached 1000ms -> further queries rejected until window reset
    let caught: unknown;
    try {
      manager.acquire('tenant-a');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(QueryBudgetExceededError);
    expect((caught as QueryBudgetExceededError).code).toBe('QUERY_BUDGET_DURATION_EXCEEDED');
  });

  it('enforces optional maxRowsPerWindow budget when configured', () => {
    const clock = createFakeClock();
    const manager = new QueryBudgetManager({
      clock,
      defaultBudget: {
        maxRowsPerWindow: 500,
      },
    });

    const l1 = manager.acquire('tenant-rows');
    l1.release({ sql: 'SELECT id FROM positions LIMIT 500', durationMs: 20, rowCount: 500 });

    expect(manager.getTenantSnapshot('tenant-rows').remainingRows).toBe(0);

    let caught: unknown;
    try {
      manager.acquire('tenant-rows');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(QueryBudgetExceededError);
    expect((caught as QueryBudgetExceededError).code).toBe('QUERY_BUDGET_ROWS_EXCEEDED');
  });

  it('supports per-tenant custom budget overrides and removal', () => {
    const manager = new QueryBudgetManager({
      defaultBudget: { maxQueriesPerWindow: 5 },
      tenantOverrides: {
        'vip-desk': { maxQueriesPerWindow: 50, maxConcurrentQueries: 20 },
      },
    });

    expect(manager.getTenantBudget('vip-desk').maxQueriesPerWindow).toBe(50);
    expect(manager.getTenantBudget('standard').maxQueriesPerWindow).toBe(5);

    manager.setTenantBudget('standard', { maxQueriesPerWindow: 15 });
    expect(manager.getTenantBudget('standard').maxQueriesPerWindow).toBe(15);

    expect(manager.removeTenantBudget('standard')).toBe(true);
    expect(manager.getTenantBudget('standard').maxQueriesPerWindow).toBe(5);
  });

  it('bounds memory via LRU tenant eviction and slow-query ring buffer', () => {
    const clock = createFakeClock(1_000);
    const obs = createObservabilityCapture();
    const manager = new QueryBudgetManager({
      clock,
      logger: obs.logger,
      metrics: obs.metrics,
      maxTrackedTenants: 2,
      maxSlowQuerySamples: 2,
      slowQueryThresholds: { warnMs: 100, criticalMs: 500 },
    });

    // Track 3 tenants with cap of 2 -> oldest idle tenant evicted
    manager.acquire('t1').release({ sql: 'SELECT * FROM loans', durationMs: 150 });
    clock.advance(10);
    manager.acquire('t2').release({ sql: 'SELECT * FROM pools', durationMs: 250 });
    clock.advance(10);
    manager.acquire('t3').release({ sql: 'SELECT * FROM events', durationMs: 650 });

    const stats = manager.getStats();
    expect(stats.trackedTenants).toBe(2);
    expect(stats.evictedTenants).toBe(1);
    expect(stats.slowQueries).toBe(2);
    expect(stats.criticalQueries).toBe(1);

    // Ring buffer holds only the 2 newest slow queries in newest-first order
    const samples = manager.getSlowQueries();
    expect(samples).toHaveLength(2);
    expect(samples[0]?.tenantId).toBe('t3');
    expect(samples[0]?.classification.severity).toBe('critical');
    expect(samples[1]?.tenantId).toBe('t2');
    expect(samples[1]?.classification.severity).toBe('slow');

    // Filtered query works
    expect(manager.getSlowQueries({ severity: 'critical' })).toHaveLength(1);
    expect(manager.getSlowQueries({ tenantId: 't2' })).toHaveLength(1);

    // Logs emitted warn for slow and error for critical
    expect(obs.logs.filter((l) => l.level === 'warn' && l.event === 'db.query.slow')).toHaveLength(2);
    expect(obs.logs.filter((l) => l.level === 'error' && l.event === 'db.query.critical_slow')).toHaveLength(1);
  });

  it('rejects invalid configuration and blank tenant IDs explicitly', () => {
    expect(() => new QueryBudgetManager({ defaultBudget: { windowMs: 0 } })).toThrowError(
      QueryBudgetExceededError,
    );
    expect(
      () => new QueryBudgetManager({ slowQueryThresholds: { warnMs: 500, criticalMs: 200 } }),
    ).toThrowError(QueryBudgetExceededError);

    const manager = new QueryBudgetManager();
    expect(() => manager.acquire('   ')).toThrowError(QueryBudgetExceededError);
  });

  it('credits window-crossing query overlap cleanly into the new window', () => {
    const clock = createFakeClock(0);
    const manager = new QueryBudgetManager({
      clock,
      defaultBudget: {
        windowMs: 1_000,
        maxTotalDurationMsPerWindow: 2_000,
      },
    });

    // Open tenant window at t=0 -> window covers [0, 1000)
    const first = manager.acquire('tenant-cross');
    clock.set(10);
    first.release({ sql: 'SELECT 1' });

    // Start second query at t=900, finish at t=1300 (300ms past window boundary t=1000)
    clock.set(900);
    const lease = manager.acquire('tenant-cross');
    clock.set(1_300);
    lease.release({ sql: 'SELECT 1' });

    const snap = manager.getTenantSnapshot('tenant-cross');
    expect(snap.windowStartMs).toBe(1_000);
    expect(snap.durationMsInWindow).toBe(300);
    expect(snap.inFlight).toBe(0);
  });

  it('resets state per tenant or globally cleanly', () => {
    const manager = new QueryBudgetManager();
    manager.acquire('t1').release({ sql: 'SELECT * FROM a', durationMs: 300 });
    manager.acquire('t2').release({ sql: 'SELECT * FROM b', durationMs: 300 });

    manager.resetTenant('t1');
    expect(manager.getTenantSnapshot('t1').queriesInWindow).toBe(0);
    expect(manager.getTenantSnapshot('t2').queriesInWindow).toBe(1);

    manager.resetAll();
    expect(manager.getStats().trackedTenants).toBe(0);
    expect(manager.getSlowQueries()).toHaveLength(0);
  });

  it('handles console JSON default logger without throwing', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const manager = new QueryBudgetManager({
        slowQueryThresholds: { warnMs: 50, criticalMs: 500 },
        logger: {
          info: vi.fn(),
          warn: (e, f) => console.warn(JSON.stringify({ e, ...f })),
          error: vi.fn(),
        },
      });
      manager.acquire('t1').release({ sql: 'SELECT * FROM positions', durationMs: 100 });
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
});
