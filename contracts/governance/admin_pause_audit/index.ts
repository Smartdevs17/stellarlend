/**
 * Inline admin pause audit with a per-tenant SQL budget (issue #1940).
 *
 * Every admin pause or unpause action writes an audit record inline through an
 * injectable store. Each write costs one SQL query and one row against the
 * tenant's fixed-window budget. A write that would exceed either cap is
 * refused before touching the store with a typed error and increments the
 * budget-exceeded metric. The default store is a bounded in-memory ring.
 */

export type PauseAction = 'pause' | 'unpause';

export type AdminPauseAuditErrorCode =
  | 'INVALID_AUDIT_RECORD'
  | 'BUDGET_EXCEEDED_QUERIES'
  | 'BUDGET_EXCEEDED_ROWS'
  | 'STORE_FAILED';

export class AdminPauseAuditError extends Error {
  constructor(
    public readonly code: AdminPauseAuditErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AdminPauseAuditError';
  }
}

export interface AdminPauseAuditInput {
  readonly tenant: string;
  readonly actor: string;
  readonly action: PauseAction;
  readonly reason?: string;
  /** Observation time for the pause action; defaults to the service clock. */
  readonly at?: number;
}

export interface StoredPauseAuditRecord {
  readonly id: string;
  readonly tenant: string;
  readonly actor: string;
  readonly action: PauseAction;
  readonly reason?: string;
  readonly at: number;
  readonly recordedAt: number;
}

export interface AdminPauseAuditBudget {
  /** Maximum audit write queries per tenant per window. */
  readonly maxQueriesPerWindow: number;
  /** Maximum audit rows written per tenant per window. */
  readonly maxRowsPerWindow: number;
  /** Length of the fixed budget window in seconds. */
  readonly windowSeconds: number;
}

export const DEFAULT_ADMIN_PAUSE_AUDIT_BUDGET: AdminPauseAuditBudget = Object.freeze({
  maxQueriesPerWindow: 100,
  maxRowsPerWindow: 100,
  windowSeconds: 60,
});

export interface AdminPauseAuditStore {
  /** Persists one audit row. Throwing surfaces as `STORE_FAILED`. */
  write(record: StoredPauseAuditRecord): void;
  /** Returns tenant records newest first, bounded by `limit`. */
  list(tenant: string, limit?: number): readonly StoredPauseAuditRecord[];
}

export interface AdminPauseAuditMetric {
  readonly name:
    | 'pause_audit_written'
    | 'pause_audit_rejected'
    | 'pause_audit_budget_exceeded';
  readonly tenant: string;
  readonly action?: PauseAction;
  readonly code?: AdminPauseAuditErrorCode;
  readonly windowStart?: number;
}

export interface AdminPauseAuditMetrics {
  readonly written: number;
  readonly rejected: number;
  readonly budgetExceeded: number;
  readonly budgetExceededQueries: number;
  readonly budgetExceededRows: number;
  readonly storeErrors: number;
}

export interface AdminPauseAuditOptions {
  readonly store?: AdminPauseAuditStore;
  readonly budget?: Partial<AdminPauseAuditBudget>;
  readonly nowSeconds?: () => number;
  readonly onMetric?: (metric: AdminPauseAuditMetric) => void;
}

export interface TenantBudgetSnapshot {
  readonly tenant: string;
  readonly windowStart: number;
  readonly queries: number;
  readonly rows: number;
  readonly remainingQueries: number;
  readonly remainingRows: number;
  readonly maxQueriesPerWindow: number;
  readonly maxRowsPerWindow: number;
  readonly windowSeconds: number;
}

interface TenantBudgetBucket {
  windowStart: number;
  queries: number;
  rows: number;
}

const IDENTIFIER = /^[A-Za-z0-9:_.-]{1,128}$/;

function isPositiveSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

export interface InMemoryAdminPauseAuditStoreOptions {
  /** Maximum total records retained across all tenants. */
  readonly maxRecords?: number;
  /** Maximum records retained per tenant. */
  readonly maxRecordsPerTenant?: number;
}

/**
 * Bounded in-memory audit store. Oldest records are evicted so memory stays
 * within the configured record caps even if the budget windows keep turning.
 */
export class InMemoryAdminPauseAuditStore implements AdminPauseAuditStore {
  private readonly records: StoredPauseAuditRecord[] = [];
  private readonly maxRecords: number;
  private readonly maxRecordsPerTenant: number;

  constructor(options: InMemoryAdminPauseAuditStoreOptions = {}) {
    const maxRecords = options.maxRecords ?? 1_000;
    const maxRecordsPerTenant = options.maxRecordsPerTenant ?? maxRecords;
    if (!isPositiveSafeInteger(maxRecords) || !isPositiveSafeInteger(maxRecordsPerTenant)) {
      throw new AdminPauseAuditError(
        'INVALID_AUDIT_RECORD',
        'store bounds must be positive safe integers',
      );
    }
    this.maxRecords = maxRecords;
    this.maxRecordsPerTenant = maxRecordsPerTenant;
  }

  get size(): number {
    return this.records.length;
  }

  write(record: StoredPauseAuditRecord): void {
    const tenantCount = this.records.reduce(
      (count, entry) => count + (entry.tenant === record.tenant ? 1 : 0),
      0,
    );
    if (tenantCount >= this.maxRecordsPerTenant) {
      this.evictOldest((entry) => entry.tenant === record.tenant);
    }
    if (this.records.length >= this.maxRecords) {
      this.evictOldest(() => true);
    }
    this.records.push(Object.freeze({ ...record }));
  }

  list(tenant: string, limit = 100): readonly StoredPauseAuditRecord[] {
    const bound = isPositiveSafeInteger(limit) ? Math.min(limit, this.maxRecords) : 100;
    const matches: StoredPauseAuditRecord[] = [];
    for (let index = this.records.length - 1; index >= 0 && matches.length < bound; index -= 1) {
      const entry = this.records[index];
      if (entry && entry.tenant === tenant) matches.push(entry);
    }
    return Object.freeze(matches);
  }

  private evictOldest(predicate: (record: StoredPauseAuditRecord) => boolean): void {
    const index = this.records.findIndex(predicate);
    if (index >= 0) this.records.splice(index, 1);
  }
}

export class AdminPauseAuditor {
  private readonly store: AdminPauseAuditStore;
  private readonly budget: AdminPauseAuditBudget;
  private readonly nowSeconds: () => number;
  private readonly onMetric?: (metric: AdminPauseAuditMetric) => void;
  private readonly buckets = new Map<string, TenantBudgetBucket>();
  private readonly counters = {
    written: 0,
    rejected: 0,
    budgetExceeded: 0,
    budgetExceededQueries: 0,
    budgetExceededRows: 0,
    storeErrors: 0,
  };
  private sequence = 0;

  constructor(options: AdminPauseAuditOptions = {}) {
    this.store = options.store ?? new InMemoryAdminPauseAuditStore();
    this.budget = Object.freeze({
      ...DEFAULT_ADMIN_PAUSE_AUDIT_BUDGET,
      ...options.budget,
    });
    if (
      !isPositiveSafeInteger(this.budget.maxQueriesPerWindow) ||
      !isPositiveSafeInteger(this.budget.maxRowsPerWindow) ||
      !isPositiveSafeInteger(this.budget.windowSeconds)
    ) {
      throw new AdminPauseAuditError(
        'INVALID_AUDIT_RECORD',
        'budget caps and window must be positive safe integers',
      );
    }
    this.nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1_000));
    this.onMetric = options.onMetric;
  }

  /** Writes one audit record inline, enforcing the tenant's query and row caps. */
  recordPauseAction(input: AdminPauseAuditInput): StoredPauseAuditRecord {
    const now = this.nowSeconds();
    const tenant = typeof input?.tenant === 'string' ? input.tenant : '';
    const action = input?.action;
    try {
      this.validateInput(input, now);
      if (!isNonNegativeSafeInteger(now)) {
        throw new AdminPauseAuditError(
          'INVALID_AUDIT_RECORD',
          'service clock must return a non-negative safe integer',
        );
      }
      const bucket = this.currentBucket(tenant, now);
      if (bucket.queries + 1 > this.budget.maxQueriesPerWindow) {
        this.counters.budgetExceeded += 1;
        this.counters.budgetExceededQueries += 1;
        throw new AdminPauseAuditError(
          'BUDGET_EXCEEDED_QUERIES',
          `tenant ${tenant} exceeded ${this.budget.maxQueriesPerWindow} audit queries per ${this.budget.windowSeconds}s`,
        );
      }
      if (bucket.rows + 1 > this.budget.maxRowsPerWindow) {
        this.counters.budgetExceeded += 1;
        this.counters.budgetExceededRows += 1;
        throw new AdminPauseAuditError(
          'BUDGET_EXCEEDED_ROWS',
          `tenant ${tenant} exceeded ${this.budget.maxRowsPerWindow} audit rows per ${this.budget.windowSeconds}s`,
        );
      }
      this.sequence += 1;
      const record: StoredPauseAuditRecord = Object.freeze({
        id: `audit-${this.sequence}`,
        tenant: input.tenant,
        actor: input.actor,
        action: input.action,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        at: input.at ?? now,
        recordedAt: now,
      });
      try {
        this.store.write(record);
      } catch (error) {
        this.counters.storeErrors += 1;
        throw new AdminPauseAuditError(
          'STORE_FAILED',
          `audit store write failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      bucket.queries += 1;
      bucket.rows += 1;
      this.buckets.set(tenant, bucket);
      this.counters.written += 1;
      this.emitMetric({ name: 'pause_audit_written', tenant, action: input.action });
      return record;
    } catch (error) {
      const code =
        error instanceof AdminPauseAuditError ? error.code : 'INVALID_AUDIT_RECORD';
      if (code === 'BUDGET_EXCEEDED_QUERIES' || code === 'BUDGET_EXCEEDED_ROWS') {
        const nowWindow = this.windowStart(now);
        this.emitMetric({
          name: 'pause_audit_budget_exceeded',
          tenant,
          ...(action !== undefined ? { action } : {}),
          code,
          windowStart: nowWindow,
        });
      } else {
        this.counters.rejected += 1;
        this.emitMetric({
          name: 'pause_audit_rejected',
          tenant,
          ...(action !== undefined ? { action } : {}),
          code,
        });
      }
      throw error;
    }
  }

  list(tenant: string, limit = 100): readonly StoredPauseAuditRecord[] {
    if (typeof tenant !== 'string' || !IDENTIFIER.test(tenant)) {
      throw new AdminPauseAuditError(
        'INVALID_AUDIT_RECORD',
        'tenant must be a valid identifier',
      );
    }
    if (!isPositiveSafeInteger(limit)) {
      throw new AdminPauseAuditError(
        'INVALID_AUDIT_RECORD',
        'limit must be a positive safe integer',
      );
    }
    return this.store.list(tenant, limit);
  }

  getBudget(tenant: string, now: number = this.nowSeconds()): TenantBudgetSnapshot {
    const windowStart = this.windowStart(now);
    const bucket = this.buckets.get(tenant);
    const current = bucket && bucket.windowStart === windowStart
      ? bucket
      : { windowStart, queries: 0, rows: 0 };
    return Object.freeze({
      tenant,
      windowStart: current.windowStart,
      queries: current.queries,
      rows: current.rows,
      remainingQueries: Math.max(0, this.budget.maxQueriesPerWindow - current.queries),
      remainingRows: Math.max(0, this.budget.maxRowsPerWindow - current.rows),
      maxQueriesPerWindow: this.budget.maxQueriesPerWindow,
      maxRowsPerWindow: this.budget.maxRowsPerWindow,
      windowSeconds: this.budget.windowSeconds,
    });
  }

  getMetrics(): AdminPauseAuditMetrics {
    return Object.freeze({ ...this.counters });
  }

  private windowStart(now: number): number {
    return Math.floor(now / this.budget.windowSeconds) * this.budget.windowSeconds;
  }

  private currentBucket(tenant: string, now: number): TenantBudgetBucket {
    const windowStart = this.windowStart(now);
    const existing = this.buckets.get(tenant);
    if (existing && existing.windowStart === windowStart) return existing;
    const fresh: TenantBudgetBucket = { windowStart, queries: 0, rows: 0 };
    this.buckets.set(tenant, fresh);
    return fresh;
  }

  private validateInput(input: AdminPauseAuditInput, now: number): void {
    if (!input || typeof input !== 'object') {
      throw new AdminPauseAuditError(
        'INVALID_AUDIT_RECORD',
        'audit record is required',
      );
    }
    if (
      typeof input.tenant !== 'string' ||
      !IDENTIFIER.test(input.tenant) ||
      typeof input.actor !== 'string' ||
      !IDENTIFIER.test(input.actor)
    ) {
      throw new AdminPauseAuditError(
        'INVALID_AUDIT_RECORD',
        'tenant and actor must be valid identifiers',
      );
    }
    if (input.action !== 'pause' && input.action !== 'unpause') {
      throw new AdminPauseAuditError(
        'INVALID_AUDIT_RECORD',
        'action must be pause or unpause',
      );
    }
    if (
      input.reason !== undefined &&
      (typeof input.reason !== 'string' || input.reason.length > 512)
    ) {
      throw new AdminPauseAuditError(
        'INVALID_AUDIT_RECORD',
        'reason must be at most 512 characters',
      );
    }
    if (input.at !== undefined && !isNonNegativeSafeInteger(input.at)) {
      throw new AdminPauseAuditError(
        'INVALID_AUDIT_RECORD',
        'at must be a non-negative safe integer',
      );
    }
    if (!isNonNegativeSafeInteger(now)) {
      throw new AdminPauseAuditError(
        'INVALID_AUDIT_RECORD',
        'service clock must return a non-negative safe integer',
      );
    }
  }

  private emitMetric(metric: AdminPauseAuditMetric): void {
    try {
      this.onMetric?.(metric);
    } catch {
      // Observability sinks must never change the outcome of an audit write.
    }
  }
}
