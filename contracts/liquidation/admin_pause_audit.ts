/**
 * Liquidation-side binding for the admin pause audit (issue #1940).
 *
 * This module is intentionally thin: every call delegates to
 * `contracts/governance/admin_pause_audit`, which owns validation, inline
 * persistence and the per-tenant SQL budget. Liquidation code passes its
 * tenant id and actor and receives the stored governance audit record.
 */
import {
  AdminPauseAuditError,
  AdminPauseAuditor,
  type AdminPauseAuditBudget,
  type AdminPauseAuditMetric,
  type AdminPauseAuditStore,
  type AdminPauseAuditMetrics,
  type StoredPauseAuditRecord,
  type TenantBudgetSnapshot,
} from '../governance/admin_pause_audit/index';

export { AdminPauseAuditError };

export const DEFAULT_LIQUIDATION_PAUSE_AUDIT_TENANT = 'liquidation';

export interface LiquidationPauseAuditActionOptions {
  readonly reason?: string;
  readonly at?: number;
}

export class LiquidationAdminPauseAudit {
  constructor(
    private readonly auditor: AdminPauseAuditor,
    private readonly tenant: string = DEFAULT_LIQUIDATION_PAUSE_AUDIT_TENANT,
  ) {}

  recordPause(
    actor: string,
    options: LiquidationPauseAuditActionOptions = {},
  ): StoredPauseAuditRecord {
    return this.auditor.recordPauseAction({
      tenant: this.tenant,
      actor,
      action: 'pause',
      ...(options.reason !== undefined ? { reason: options.reason } : {}),
      ...(options.at !== undefined ? { at: options.at } : {}),
    });
  }

  recordUnpause(
    actor: string,
    options: LiquidationPauseAuditActionOptions = {},
  ): StoredPauseAuditRecord {
    return this.auditor.recordPauseAction({
      tenant: this.tenant,
      actor,
      action: 'unpause',
      ...(options.reason !== undefined ? { reason: options.reason } : {}),
      ...(options.at !== undefined ? { at: options.at } : {}),
    });
  }

  list(limit = 100): readonly StoredPauseAuditRecord[] {
    return this.auditor.list(this.tenant, limit);
  }

  getBudget(now?: number): TenantBudgetSnapshot {
    return this.auditor.getBudget(
      this.tenant,
      ...(now !== undefined ? [now] : []),
    );
  }

  getMetrics(): AdminPauseAuditMetrics {
    return this.auditor.getMetrics();
  }
}

export interface CreateLiquidationAdminPauseAuditOptions {
  readonly tenant?: string;
  readonly store?: AdminPauseAuditStore;
  readonly budget?: Partial<AdminPauseAuditBudget>;
  readonly nowSeconds?: () => number;
  readonly onMetric?: (metric: AdminPauseAuditMetric) => void;
  /** Existing governance auditor to reuse instead of constructing a new one. */
  readonly auditor?: AdminPauseAuditor;
}

export function createLiquidationAdminPauseAudit(
  options: CreateLiquidationAdminPauseAuditOptions = {},
): LiquidationAdminPauseAudit {
  const auditor =
    options.auditor ??
    new AdminPauseAuditor({
      ...(options.store !== undefined ? { store: options.store } : {}),
      ...(options.budget !== undefined ? { budget: options.budget } : {}),
      ...(options.nowSeconds !== undefined ? { nowSeconds: options.nowSeconds } : {}),
      ...(options.onMetric !== undefined ? { onMetric: options.onMetric } : {}),
    });
  return new LiquidationAdminPauseAudit(
    auditor,
    options.tenant ?? DEFAULT_LIQUIDATION_PAUSE_AUDIT_TENANT,
  );
}
