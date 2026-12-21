import { describe, expect, it } from 'vitest';
import { AdminPauseAuditor, type AdminPauseAuditMetric } from '../governance/admin_pause_audit/index';
import {
  AdminPauseAuditError,
  DEFAULT_LIQUIDATION_PAUSE_AUDIT_TENANT,
  LiquidationAdminPauseAudit,
  createLiquidationAdminPauseAudit,
} from './admin_pause_audit';

describe('liquidation admin pause audit binding (#1940)', () => {
  it('delegates pause and unpause records to the governance auditor', () => {
    const metrics: AdminPauseAuditMetric[] = [];
    const binding = createLiquidationAdminPauseAudit({
      nowSeconds: () => 500,
      onMetric: (metric) => metrics.push(metric),
    });
    const paused = binding.recordPause('liquidator-1', { reason: 'oracle halt' });
    expect(paused).toMatchObject({
      tenant: DEFAULT_LIQUIDATION_PAUSE_AUDIT_TENANT,
      actor: 'liquidator-1',
      action: 'pause',
      reason: 'oracle halt',
      recordedAt: 500,
    });
    const resumed = binding.recordUnpause('liquidator-1', { at: 480 });
    expect(resumed).toMatchObject({ action: 'unpause', at: 480, recordedAt: 500 });
    expect(binding.list().map((record) => record.action)).toEqual(['unpause', 'pause']);
    expect(binding.getBudget(500)).toMatchObject({ queries: 2, rows: 2 });
    expect(binding.getMetrics().written).toBe(2);
    expect(metrics).toHaveLength(2);
  });

  it('uses a custom tenant and enforces the shared governance budget', () => {
    const auditor = new AdminPauseAuditor({
      budget: { maxQueriesPerWindow: 1, maxRowsPerWindow: 5, windowSeconds: 60 },
      nowSeconds: () => 10,
    });
    const binding = new LiquidationAdminPauseAudit(auditor, 'liquidation-main');
    binding.recordPause('liquidator-1');
    try {
      binding.recordPause('liquidator-1');
      throw new Error('expected budget refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(AdminPauseAuditError);
      expect((error as AdminPauseAuditError).code).toBe('BUDGET_EXCEEDED_QUERIES');
    }
    expect(binding.getMetrics()).toMatchObject({ written: 1, budgetExceeded: 1 });
    expect(auditor.list('liquidation-main')).toHaveLength(1);
    expect(binding.getBudget(10).remainingQueries).toBe(0);
  });

  it('reuses an injected governance auditor', () => {
    const auditor = new AdminPauseAuditor({ nowSeconds: () => 20 });
    const binding = createLiquidationAdminPauseAudit({ auditor, tenant: 'liquidation-x' });
    binding.recordPause('liquidator-2');
    expect(auditor.list('liquidation-x')).toHaveLength(1);
  });
});
