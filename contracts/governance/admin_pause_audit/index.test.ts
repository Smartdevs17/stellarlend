import { describe, expect, it, vi } from 'vitest';
import {
  AdminPauseAuditError,
  AdminPauseAuditor,
  InMemoryAdminPauseAuditStore,
  type AdminPauseAuditMetric,
  type AdminPauseAuditStore,
  type StoredPauseAuditRecord,
} from './index';

function setup(
  budget: { maxQueriesPerWindow?: number; maxRowsPerWindow?: number; windowSeconds?: number } = {},
  store?: AdminPauseAuditStore,
) {
  const metrics: AdminPauseAuditMetric[] = [];
  let now = 100;
  const auditor = new AdminPauseAuditor({
    ...(store ? { store } : {}),
    budget: { windowSeconds: 60, ...budget },
    nowSeconds: () => now,
    onMetric: (metric) => metrics.push(metric),
  });
  return {
    auditor,
    metrics,
    setNow: (value: number) => {
      now = value;
    },
  };
}

describe('admin pause audit (#1940)', () => {
  it('writes inline audit records and lists them newest first', () => {
    const { auditor, metrics } = setup();
    const first = auditor.recordPauseAction({
      tenant: 'tenant-a',
      actor: 'admin-1',
      action: 'pause',
      reason: 'incident',
    });
    expect(first).toMatchObject({
      id: 'audit-1',
      tenant: 'tenant-a',
      actor: 'admin-1',
      action: 'pause',
      reason: 'incident',
      at: 100,
      recordedAt: 100,
    });
    const second = auditor.recordPauseAction({
      tenant: 'tenant-a',
      actor: 'admin-2',
      action: 'unpause',
      at: 90,
    });
    expect(second.id).toBe('audit-2');
    expect(second.reason).toBeUndefined();
    expect(auditor.list('tenant-a').map((record) => record.id)).toEqual(['audit-2', 'audit-1']);
    expect(auditor.list('tenant-a', 1).map((record) => record.id)).toEqual(['audit-2']);
    expect(auditor.list('tenant-b')).toEqual([]);
    expect(metrics.map((metric) => metric.name)).toEqual([
      'pause_audit_written',
      'pause_audit_written',
    ]);
    expect(auditor.getMetrics().written).toBe(2);
  });

  it('refuses writes over the per-tenant query budget and increments metrics', () => {
    const { auditor, metrics } = setup({ maxQueriesPerWindow: 2, maxRowsPerWindow: 10 });
    auditor.recordPauseAction({ tenant: 'tenant-a', actor: 'admin', action: 'pause' });
    auditor.recordPauseAction({ tenant: 'tenant-a', actor: 'admin', action: 'unpause' });
    expect(() =>
      auditor.recordPauseAction({ tenant: 'tenant-a', actor: 'admin', action: 'pause' }),
    ).toThrow(AdminPauseAuditError);
    try {
      auditor.recordPauseAction({ tenant: 'tenant-a', actor: 'admin', action: 'pause' });
    } catch (error) {
      expect((error as AdminPauseAuditError).code).toBe('BUDGET_EXCEEDED_QUERIES');
    }
    expect(auditor.list('tenant-a')).toHaveLength(2);
    expect(auditor.getMetrics()).toMatchObject({
      written: 2,
      budgetExceeded: 2,
      budgetExceededQueries: 2,
      budgetExceededRows: 0,
    });
    expect(auditor.getBudget('tenant-a')).toMatchObject({
      queries: 2,
      rows: 2,
      remainingQueries: 0,
      remainingRows: 8,
      windowStart: 60,
    });
    expect(metrics.at(-1)).toMatchObject({
      name: 'pause_audit_budget_exceeded',
      code: 'BUDGET_EXCEEDED_QUERIES',
      windowStart: 60,
    });
  });

  it('refuses writes over the per-tenant row budget', () => {
    const { auditor, metrics } = setup({ maxQueriesPerWindow: 10, maxRowsPerWindow: 1 });
    auditor.recordPauseAction({ tenant: 'tenant-a', actor: 'admin', action: 'pause' });
    expect(() =>
      auditor.recordPauseAction({ tenant: 'tenant-a', actor: 'admin', action: 'unpause' }),
    ).toThrow(/audit rows/);
    try {
      auditor.recordPauseAction({ tenant: 'tenant-a', actor: 'admin', action: 'unpause' });
    } catch (error) {
      expect((error as AdminPauseAuditError).code).toBe('BUDGET_EXCEEDED_ROWS');
    }
    expect(auditor.getMetrics()).toMatchObject({
      written: 1,
      budgetExceeded: 2,
      budgetExceededQueries: 0,
      budgetExceededRows: 2,
    });
    expect(metrics.at(-1)).toMatchObject({
      name: 'pause_audit_budget_exceeded',
      code: 'BUDGET_EXCEEDED_ROWS',
    });
  });

  it('tracks budgets per tenant and resets on the next window', () => {
    const { auditor, setNow } = setup({ maxQueriesPerWindow: 1, maxRowsPerWindow: 1 });
    auditor.recordPauseAction({ tenant: 'tenant-a', actor: 'admin', action: 'pause' });
    expect(() =>
      auditor.recordPauseAction({ tenant: 'tenant-a', actor: 'admin', action: 'unpause' }),
    ).toThrow(/queries/);
    expect(
      auditor.recordPauseAction({ tenant: 'tenant-b', actor: 'admin', action: 'pause' }).tenant,
    ).toBe('tenant-b');
    expect(auditor.getBudget('tenant-a')).toMatchObject({
      queries: 1,
      rows: 1,
      remainingQueries: 0,
      remainingRows: 0,
    });
    setNow(120);
    expect(auditor.getBudget('tenant-a')).toMatchObject({
      windowStart: 120,
      queries: 0,
      rows: 0,
      remainingQueries: 1,
      remainingRows: 1,
    });
    const next = auditor.recordPauseAction({
      tenant: 'tenant-a',
      actor: 'admin',
      action: 'unpause',
    });
    expect(next.id).toBe('audit-3');
    expect(auditor.getBudget('tenant-a').queries).toBe(1);
  });

  it('validates audit input and rejects invalid records with a metric', () => {
    const { auditor, metrics } = setup();
    const invalid = [
      { tenant: '', actor: 'admin', action: 'pause' as const },
      { tenant: 'tenant-a', actor: 'bad actor', action: 'pause' as const },
      { tenant: 'tenant-a', actor: 'admin', action: 'nope' as 'pause' },
      { tenant: 'tenant-a', actor: 'admin', action: 'pause' as const, reason: 'x'.repeat(513) },
      { tenant: 'tenant-a', actor: 'admin', action: 'pause' as const, at: -1 },
    ];
    for (const input of invalid) {
      expect(() => auditor.recordPauseAction(input)).toThrow(AdminPauseAuditError);
    }
    expect(auditor.list('tenant-a')).toEqual([]);
    expect(auditor.getMetrics()).toMatchObject({ written: 0, rejected: invalid.length });
    expect(metrics.every((metric) => metric.name === 'pause_audit_rejected')).toBe(true);
    expect(() => auditor.list('bad tenant')).toThrow(/tenant/);
    expect(() => auditor.list('tenant-a', 0)).toThrow(/limit/);
  });

  it('surfaces store failures without consuming budget', () => {
    let fail = true;
    const store: AdminPauseAuditStore = {
      write: () => {
        if (fail) throw new Error('disk full');
      },
      list: () => [],
    };
    const { auditor } = setup({ maxQueriesPerWindow: 1, maxRowsPerWindow: 1 }, store);
    try {
      auditor.recordPauseAction({ tenant: 'tenant-a', actor: 'admin', action: 'pause' });
    } catch (error) {
      expect(error).toBeInstanceOf(AdminPauseAuditError);
      expect((error as AdminPauseAuditError).code).toBe('STORE_FAILED');
    }
    expect(auditor.getBudget('tenant-a')).toMatchObject({ queries: 0, rows: 0 });
    expect(auditor.getMetrics()).toMatchObject({ storeErrors: 1, rejected: 1 });
    fail = false;
    expect(
      auditor.recordPauseAction({ tenant: 'tenant-a', actor: 'admin', action: 'pause' }).id,
    ).toBe('audit-2');
  });

  it('bounds the default in-memory store and isolates metric hook failures', () => {
    const store = new InMemoryAdminPauseAuditStore({ maxRecords: 3, maxRecordsPerTenant: 2 });
    const records: StoredPauseAuditRecord[] = [];
    for (let index = 0; index < 5; index += 1) {
      const record: StoredPauseAuditRecord = {
        id: `r-${index}`,
        tenant: index % 2 === 0 ? 'tenant-a' : 'tenant-b',
        actor: 'admin',
        action: 'pause',
        at: index,
        recordedAt: index,
      };
      records.push(record);
      store.write(record);
      expect(store.size).toBeLessThanOrEqual(3);
    }
    expect(store.size).toBe(3);
    expect(store.list('tenant-a').length).toBeLessThanOrEqual(2);
    expect(store.list('tenant-a', 10).length).toBe(2);
    expect(() => new InMemoryAdminPauseAuditStore({ maxRecords: 0 })).toThrow(
      AdminPauseAuditError,
    );
    expect(records).toHaveLength(5);

    const onMetric = vi.fn(() => {
      throw new Error('metric sink down');
    });
    const auditor = new AdminPauseAuditor({ onMetric, nowSeconds: () => 10 });
    expect(() =>
      auditor.recordPauseAction({ tenant: 'tenant-a', actor: 'admin', action: 'pause' }),
    ).not.toThrow();
  });
});
