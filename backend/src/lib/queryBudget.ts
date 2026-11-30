/**
 * Per-tenant SQL query budget enforcement and slow-query classification (issue #1773).
 *
 * Bounds database resource consumption per tenant across four dimensions:
 *   1. Concurrent in-flight queries (`maxConcurrentQueries`)
 *   2. Query count per time window (`maxQueriesPerWindow`)
 *   3. Cumulative SQL execution duration per time window (`maxTotalDurationMsPerWindow`)
 *   4. Per-query execution timeout (`maxQueryDurationMs`), optionally paired with
 *      cumulative row volume (`maxRowsPerWindow`).
 *
 * Every completed or failed query is fingerprinted (stripping literal values to avoid
 * leaking PII) and classified by severity (`normal` | `slow` | `critical`) and likely
 * root-cause category (`timeout` | `lock_contention` | `unbounded_scan` |
 * `heavy_aggregation` | `bulk_mutation` | `high_latency` | `none`).
 *
 * Memory is strictly bounded via LRU eviction of idle tenant states (`maxTrackedTenants`)
 * and a capped ring buffer of recent slow-query samples (`maxSlowQuerySamples`).
 */

import { systemClock, type Clock } from './clock';

// ── Configuration & domain types ─────────────────────────────────────────────

export interface TenantQueryBudget {
  /** Accounting window length in milliseconds (default: 60_000). */
  windowMs: number;
  /** Maximum queries allowed per tenant in one window (default: 100). */
  maxQueriesPerWindow: number;
  /** Maximum cumulative SQL execution time (ms) per tenant in one window (default: 10_000). */
  maxTotalDurationMsPerWindow: number;
  /** Maximum simultaneous in-flight queries per tenant (default: 10). */
  maxConcurrentQueries: number;
  /** Maximum duration (ms) permitted for a single query (default: 5_000). */
  maxQueryDurationMs: number;
  /** Optional cap on cumulative rows returned/affected per tenant in one window. */
  maxRowsPerWindow?: number;
}

export interface SlowQueryThresholds {
  /** Duration (ms) at or above which a query is classified as `slow` (default: 200). */
  warnMs: number;
  /** Duration (ms) at or above which a query is classified as `critical` (default: 1_000). */
  criticalMs: number;
}

export type SlowQuerySeverity = 'normal' | 'slow' | 'critical';

export type SlowQueryCategory =
  | 'none'
  | 'timeout'
  | 'lock_contention'
  | 'unbounded_scan'
  | 'heavy_aggregation'
  | 'bulk_mutation'
  | 'high_latency';

export type SqlOperation =
  | 'SELECT'
  | 'INSERT'
  | 'UPDATE'
  | 'DELETE'
  | 'DDL'
  | 'TRANSACTION'
  | 'OTHER';

export interface QueryClassification {
  severity: SlowQuerySeverity;
  category: SlowQueryCategory;
  operation: SqlOperation;
  fingerprint: string;
  durationMs: number;
  thresholdMs: number;
  reasons: string[];
}

export interface ClassifyQueryInput {
  sql: string;
  durationMs: number;
  rowCount?: number;
  timedOut?: boolean;
  errorCode?: string;
  errorMessage?: string;
  thresholds?: SlowQueryThresholds;
  maxQueryDurationMs?: number;
  highRowCountThreshold?: number;
}

export type QueryBudgetErrorCode =
  | 'INVALID_TENANT_ID'
  | 'INVALID_BUDGET_CONFIG'
  | 'QUERY_BUDGET_CONCURRENCY_EXCEEDED'
  | 'QUERY_BUDGET_COUNT_EXCEEDED'
  | 'QUERY_BUDGET_DURATION_EXCEEDED'
  | 'QUERY_BUDGET_ROWS_EXCEEDED';

export class QueryBudgetExceededError extends Error {
  readonly code: QueryBudgetErrorCode;
  readonly tenantId: string;
  readonly limit: number;
  readonly current: number;
  readonly retryAfterMs: number;
  readonly details: Record<string, unknown>;

  constructor(
    code: QueryBudgetErrorCode,
    message: string,
    params: {
      tenantId: string;
      limit: number;
      current: number;
      retryAfterMs?: number;
      details?: Record<string, unknown>;
    },
  ) {
    super(message);
    this.name = 'QueryBudgetExceededError';
    this.code = code;
    this.tenantId = params.tenantId;
    this.limit = params.limit;
    this.current = params.current;
    this.retryAfterMs = Math.max(0, params.retryAfterMs ?? 0);
    this.details = params.details ?? {};
  }
}

// ── Observability interfaces ─────────────────────────────────────────────────

export interface QueryBudgetLogger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

export interface QueryBudgetMetrics {
  increment(name: string, labels?: Record<string, string | number>, value?: number): void;
  observe(name: string, value: number, labels?: Record<string, string | number>): void;
  gauge?(name: string, value: number, labels?: Record<string, string | number>): void;
}

export const noOpQueryBudgetLogger: QueryBudgetLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

export const noOpQueryBudgetMetrics: QueryBudgetMetrics = {
  increment: () => undefined,
  observe: () => undefined,
  gauge: () => undefined,
};

export function createJsonQueryBudgetLogger(clock: Clock = systemClock): QueryBudgetLogger {
  return {
    info: (event, fields) =>
      console.info(JSON.stringify({ level: 'info', event, ...fields, ts: clock.nowMilliseconds() })),
    warn: (event, fields) =>
      console.warn(JSON.stringify({ level: 'warn', event, ...fields, ts: clock.nowMilliseconds() })),
    error: (event, fields) =>
      console.error(JSON.stringify({ level: 'error', event, ...fields, ts: clock.nowMilliseconds() })),
  };
}

// ── Defaults & validation ────────────────────────────────────────────────────

export const DEFAULT_TENANT_QUERY_BUDGET: Readonly<TenantQueryBudget> = Object.freeze({
  windowMs: 60_000,
  maxQueriesPerWindow: 100,
  maxTotalDurationMsPerWindow: 10_000,
  maxConcurrentQueries: 10,
  maxQueryDurationMs: 5_000,
});

export const DEFAULT_SLOW_QUERY_THRESHOLDS: Readonly<SlowQueryThresholds> = Object.freeze({
  warnMs: 200,
  criticalMs: 1_000,
});

export const DEFAULT_HIGH_ROW_COUNT_THRESHOLD = 1_000;
export const DEFAULT_MAX_TRACKED_TENANTS = 10_000;
export const DEFAULT_MAX_SLOW_QUERY_SAMPLES = 200;
export const DEFAULT_MAX_FINGERPRINT_LENGTH = 256;

export function validateTenantQueryBudget(budget: TenantQueryBudget): TenantQueryBudget {
  if (!Number.isFinite(budget.windowMs) || budget.windowMs <= 0) {
    throw new QueryBudgetExceededError(
      'INVALID_BUDGET_CONFIG',
      'windowMs must be a positive finite number',
      { tenantId: '', limit: 0, current: budget.windowMs },
    );
  }
  if (
    !Number.isFinite(budget.maxQueriesPerWindow) ||
    !Number.isInteger(budget.maxQueriesPerWindow) ||
    budget.maxQueriesPerWindow < 1
  ) {
    throw new QueryBudgetExceededError(
      'INVALID_BUDGET_CONFIG',
      'maxQueriesPerWindow must be an integer >= 1',
      { tenantId: '', limit: 1, current: budget.maxQueriesPerWindow },
    );
  }
  if (
    !Number.isFinite(budget.maxTotalDurationMsPerWindow) ||
    budget.maxTotalDurationMsPerWindow <= 0
  ) {
    throw new QueryBudgetExceededError(
      'INVALID_BUDGET_CONFIG',
      'maxTotalDurationMsPerWindow must be a positive finite number',
      { tenantId: '', limit: 0, current: budget.maxTotalDurationMsPerWindow },
    );
  }
  if (
    !Number.isFinite(budget.maxConcurrentQueries) ||
    !Number.isInteger(budget.maxConcurrentQueries) ||
    budget.maxConcurrentQueries < 1
  ) {
    throw new QueryBudgetExceededError(
      'INVALID_BUDGET_CONFIG',
      'maxConcurrentQueries must be an integer >= 1',
      { tenantId: '', limit: 1, current: budget.maxConcurrentQueries },
    );
  }
  if (!Number.isFinite(budget.maxQueryDurationMs) || budget.maxQueryDurationMs <= 0) {
    throw new QueryBudgetExceededError(
      'INVALID_BUDGET_CONFIG',
      'maxQueryDurationMs must be a positive finite number',
      { tenantId: '', limit: 0, current: budget.maxQueryDurationMs },
    );
  }
  if (
    budget.maxRowsPerWindow !== undefined &&
    (!Number.isFinite(budget.maxRowsPerWindow) ||
      !Number.isInteger(budget.maxRowsPerWindow) ||
      budget.maxRowsPerWindow < 1)
  ) {
    throw new QueryBudgetExceededError(
      'INVALID_BUDGET_CONFIG',
      'maxRowsPerWindow must be an integer >= 1 when specified',
      { tenantId: '', limit: 1, current: budget.maxRowsPerWindow },
    );
  }

  return {
    windowMs: budget.windowMs,
    maxQueriesPerWindow: budget.maxQueriesPerWindow,
    maxTotalDurationMsPerWindow: budget.maxTotalDurationMsPerWindow,
    maxConcurrentQueries: budget.maxConcurrentQueries,
    maxQueryDurationMs: budget.maxQueryDurationMs,
    ...(budget.maxRowsPerWindow !== undefined
      ? { maxRowsPerWindow: budget.maxRowsPerWindow }
      : {}),
  };
}

export function validateSlowQueryThresholds(
  thresholds: SlowQueryThresholds,
): SlowQueryThresholds {
  if (
    !Number.isFinite(thresholds.warnMs) ||
    !Number.isFinite(thresholds.criticalMs) ||
    thresholds.warnMs <= 0 ||
    thresholds.criticalMs <= thresholds.warnMs
  ) {
    throw new QueryBudgetExceededError(
      'INVALID_BUDGET_CONFIG',
      'slowQueryThresholds must satisfy 0 < warnMs < criticalMs',
      {
        tenantId: '',
        limit: thresholds.criticalMs,
        current: thresholds.warnMs,
      },
    );
  }
  return { warnMs: thresholds.warnMs, criticalMs: thresholds.criticalMs };
}

// ── SQL fingerprinting & classification ──────────────────────────────────────

function stripSqlComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\r\n]*/g, ' ');
}

/**
 * Produces a deterministic, PII-free SQL fingerprint by stripping comments,
 * normalizing literals and positional parameters to `?`, collapsing `IN (...)`
 * lists, and truncating to a safe maximum length.
 */
export function normalizeSqlFingerprint(
  sql: string,
  maxLength = DEFAULT_MAX_FINGERPRINT_LENGTH,
): string {
  const withoutComments = stripSqlComments(sql);
  const normalized = withoutComments
    // Replace single-quoted SQL string literals (including escaped '' quotes)
    .replace(/'(?:''|[^'])*'/g, '?')
    // Replace PostgreSQL positional parameters ($1, $2, ...)
    .replace(/\$\d+\b/g, '?')
    // Replace hex literals
    .replace(/\b0x[0-9a-fA-F]+\b/g, '?')
    // Replace numeric literals (leaves identifiers like pool_v2 untouched)
    .replace(/\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/g, '?')
    // Collapse whitespace
    .replace(/\s+/g, ' ')
    .trim()
    // Collapse IN (?, ?, ...) lists into IN (?)
    .replace(/\bIN\s*\(\s*\?(?:\s*,\s*\?)+\s*\)/gi, 'IN (?)');

  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(0, maxLength - 3))}...`;
}

/** Detects the primary SQL statement type, handling leading comments and CTEs. */
export function detectSqlOperation(sql: string): SqlOperation {
  const cleaned = stripSqlComments(sql).trim();
  if (cleaned.length === 0) {
    return 'OTHER';
  }
  const firstToken = cleaned.split(/\s+/, 1)[0]?.toUpperCase() ?? '';

  if (firstToken === 'WITH') {
    // Inspect the top-level DML keyword after CTE definitions
    const match = /\)\s*(SELECT|INSERT|UPDATE|DELETE)\b/i.exec(cleaned);
    const cteOp = match?.[1]?.toUpperCase();
    if (
      cteOp === 'SELECT' ||
      cteOp === 'INSERT' ||
      cteOp === 'UPDATE' ||
      cteOp === 'DELETE'
    ) {
      return cteOp;
    }
    return 'SELECT';
  }

  switch (firstToken) {
    case 'SELECT':
    case 'VALUES':
      return 'SELECT';
    case 'INSERT':
      return 'INSERT';
    case 'UPDATE':
      return 'UPDATE';
    case 'DELETE':
      return 'DELETE';
    case 'CREATE':
    case 'ALTER':
    case 'DROP':
    case 'TRUNCATE':
    case 'REINDEX':
    case 'VACUUM':
      return 'DDL';
    case 'BEGIN':
    case 'START':
    case 'COMMIT':
    case 'ROLLBACK':
    case 'SAVEPOINT':
    case 'RELEASE':
    case 'SET':
      return 'TRANSACTION';
    default:
      return 'OTHER';
  }
}

const TIMEOUT_ERROR_CODES = new Set(['57014', 'QUERY_TIMEOUT', 'ETIMEDOUT']);
const LOCK_ERROR_CODES = new Set(['55P03', '40P01', '40001']);

function isTimeoutFailure(errorCode?: string, errorMessage?: string): boolean {
  if (errorCode && TIMEOUT_ERROR_CODES.has(errorCode.toUpperCase())) {
    return true;
  }
  if (errorCode && errorCode.toUpperCase() === 'QUERY_ABORTED') {
    return false;
  }
  if (!errorMessage) {
    return false;
  }
  return /(?:statement timeout|query timeout|canceling statement due to statement timeout|timed?\s*out)/i.test(
    errorMessage,
  );
}

function isLockContentionFailure(errorCode?: string, errorMessage?: string): boolean {
  if (errorCode && LOCK_ERROR_CODES.has(errorCode.toUpperCase())) {
    return true;
  }
  if (!errorMessage) {
    return false;
  }
  return /(?:lock timeout|deadlock detected|could not obtain lock|could not serialize access)/i.test(
    errorMessage,
  );
}

/**
 * Classifies a completed or failed SQL query into a severity tier and primary
 * root-cause category using elapsed duration, error signals, row volume, and
 * structural SQL heuristics.
 */
export function classifyQuery(input: ClassifyQueryInput): QueryClassification {
  const thresholds = validateSlowQueryThresholds(
    input.thresholds ?? DEFAULT_SLOW_QUERY_THRESHOLDS,
  );
  const highRowCountThreshold =
    input.highRowCountThreshold ?? DEFAULT_HIGH_ROW_COUNT_THRESHOLD;
  const durationMs = Number.isFinite(input.durationMs)
    ? Math.max(0, input.durationMs)
    : 0;
  const operation = detectSqlOperation(input.sql);
  const fingerprint = normalizeSqlFingerprint(input.sql);
  const sanitizedSql = stripSqlComments(input.sql);

  const timeoutDetected =
    input.timedOut === true ||
    isTimeoutFailure(input.errorCode, input.errorMessage) ||
    (input.maxQueryDurationMs !== undefined && durationMs >= input.maxQueryDurationMs);
  const lockDetected = isLockContentionFailure(input.errorCode, input.errorMessage);

  let severity: SlowQuerySeverity = 'normal';
  if (timeoutDetected || lockDetected || durationMs >= thresholds.criticalMs) {
    severity = 'critical';
  } else if (durationMs >= thresholds.warnMs) {
    severity = 'slow';
  }

  if (severity === 'normal') {
    return {
      severity: 'normal',
      category: 'none',
      operation,
      fingerprint,
      durationMs,
      thresholdMs: thresholds.warnMs,
      reasons: [],
    };
  }

  const reasons: string[] = [];
  if (durationMs >= thresholds.criticalMs) {
    reasons.push('duration_exceeded_critical_threshold');
  } else if (durationMs >= thresholds.warnMs) {
    reasons.push('duration_exceeded_warn_threshold');
  }

  let category: SlowQueryCategory = 'high_latency';

  if (timeoutDetected) {
    category = 'timeout';
    reasons.push('query_timeout_or_deadline_exceeded');
  } else if (lockDetected) {
    category = 'lock_contention';
    reasons.push('lock_wait_or_deadlock_detected');
  } else if (operation === 'SELECT') {
    const hasLimit = /\b(?:LIMIT|FETCH\s+FIRST)\b/i.test(sanitizedSql);
    const hasWhere = /\bWHERE\b/i.test(sanitizedSql);
    const hasSelectStar = /\bSELECT\s+(?:DISTINCT\s+)?\*/i.test(sanitizedSql);
    const hasHeavyAgg =
      /\b(?:GROUP\s+BY|HAVING|JOIN|DISTINCT|UNION)\b/i.test(sanitizedSql) ||
      /\bOVER\s*\(/i.test(sanitizedSql) ||
      /\(\s*SELECT\b/i.test(sanitizedSql);
    const highRowVolume =
      input.rowCount !== undefined && input.rowCount >= highRowCountThreshold;

    if (!hasWhere) {
      reasons.push('missing_where_clause');
    }
    if (!hasLimit) {
      reasons.push('missing_limit_clause');
    }
    if (hasSelectStar) {
      reasons.push('select_star_projection');
    }
    if (highRowVolume) {
      reasons.push('high_row_count');
    }

    if (
      highRowVolume ||
      (!hasLimit && (!hasWhere || hasSelectStar))
    ) {
      category = 'unbounded_scan';
    } else if (hasHeavyAgg) {
      category = 'heavy_aggregation';
      reasons.push('aggregation_join_or_subquery');
    }
  } else if (operation === 'INSERT' || operation === 'UPDATE' || operation === 'DELETE') {
    const hasWhere = /\bWHERE\b/i.test(sanitizedSql);
    const highRowVolume =
      input.rowCount !== undefined && input.rowCount >= highRowCountThreshold;
    const isUnfilteredMutation =
      (operation === 'UPDATE' || operation === 'DELETE') && !hasWhere;

    if (isUnfilteredMutation) {
      reasons.push('unfiltered_mutation_without_where');
    }
    if (highRowVolume) {
      reasons.push('high_row_count');
    }
    if (isUnfilteredMutation || highRowVolume) {
      category = 'bulk_mutation';
    }
  }

  return {
    severity,
    category,
    operation,
    fingerprint,
    durationMs,
    thresholdMs: severity === 'critical' ? thresholds.criticalMs : thresholds.warnMs,
    reasons,
  };
}

// ── Per-tenant budget state & manager ────────────────────────────────────────

export interface QueryCompletionOutcome {
  sql: string;
  durationMs?: number;
  rowCount?: number;
  timedOut?: boolean;
  errorCode?: string;
  errorMessage?: string;
  requestId?: string;
  operationName?: string;
}

export interface QueryBudgetLease {
  readonly tenantId: string;
  readonly startedAtMs: number;
  readonly deadlineMs: number;
  readonly timeoutMs: number;
  readonly released: boolean;
  /**
   * Releases the concurrency slot, records duration/row consumption, classifies
   * slow queries, and emits observability signals. Safe to call multiple times.
   */
  release(outcome: QueryCompletionOutcome): QueryClassification;
}

export interface SlowQueryRecord {
  tenantId: string;
  recordedAtMs: number;
  requestId?: string;
  operationName?: string;
  rowCount?: number;
  classification: QueryClassification;
}

export interface TenantBudgetSnapshot {
  tenantId: string;
  budget: TenantQueryBudget;
  windowStartMs: number;
  windowResetAtMs: number;
  queriesInWindow: number;
  remainingQueries: number;
  durationMsInWindow: number;
  remainingDurationMs: number;
  rowsInWindow: number;
  remainingRows?: number;
  inFlight: number;
  slowQueries: number;
  criticalQueries: number;
  rejectedQueries: number;
}

export interface QueryBudgetStats {
  trackedTenants: number;
  activeQueries: number;
  totalQueries: number;
  rejectedQueries: number;
  slowQueries: number;
  criticalQueries: number;
  evictedTenants: number;
  byCategory: Record<SlowQueryCategory, number>;
}

export interface QueryBudgetManagerOptions {
  defaultBudget?: Partial<TenantQueryBudget>;
  tenantOverrides?: Record<string, Partial<TenantQueryBudget>>;
  slowQueryThresholds?: Partial<SlowQueryThresholds>;
  highRowCountThreshold?: number;
  maxTrackedTenants?: number;
  maxSlowQuerySamples?: number;
  clock?: Clock;
  logger?: QueryBudgetLogger;
  metrics?: QueryBudgetMetrics;
}

interface TenantWindowState {
  windowStartMs: number;
  queriesInWindow: number;
  durationMsInWindow: number;
  rowsInWindow: number;
  inFlight: number;
  slowQueries: number;
  criticalQueries: number;
  rejectedQueries: number;
}

function normalizeTenantId(tenantId: string): string {
  if (typeof tenantId !== 'string' || tenantId.trim().length === 0) {
    throw new QueryBudgetExceededError(
      'INVALID_TENANT_ID',
      'tenantId must be a non-empty string',
      { tenantId: String(tenantId), limit: 1, current: 0 },
    );
  }
  return tenantId.trim();
}

export class QueryBudgetManager {
  private readonly defaultBudget: TenantQueryBudget;
  private readonly tenantOverrides = new Map<string, TenantQueryBudget>();
  private readonly slowQueryThresholds: SlowQueryThresholds;
  private readonly highRowCountThreshold: number;
  private readonly maxTrackedTenants: number;
  private readonly maxSlowQuerySamples: number;
  private readonly clock: Clock;
  private readonly logger: QueryBudgetLogger;
  private readonly metrics: QueryBudgetMetrics;

  private readonly tenants = new Map<string, TenantWindowState>();
  private readonly slowQueryBuffer: SlowQueryRecord[] = [];
  private slowQueryWriteIdx = 0;

  private activeQueries = 0;
  private totalQueries = 0;
  private rejectedQueries = 0;
  private slowQueries = 0;
  private criticalQueries = 0;
  private evictedTenants = 0;
  private readonly byCategory: Record<SlowQueryCategory, number> = {
    none: 0,
    timeout: 0,
    lock_contention: 0,
    unbounded_scan: 0,
    heavy_aggregation: 0,
    bulk_mutation: 0,
    high_latency: 0,
  };

  constructor(options: QueryBudgetManagerOptions = {}) {
    this.defaultBudget = validateTenantQueryBudget({
      ...DEFAULT_TENANT_QUERY_BUDGET,
      ...options.defaultBudget,
    });
    this.slowQueryThresholds = validateSlowQueryThresholds({
      ...DEFAULT_SLOW_QUERY_THRESHOLDS,
      ...options.slowQueryThresholds,
    });
    this.highRowCountThreshold =
      options.highRowCountThreshold ?? DEFAULT_HIGH_ROW_COUNT_THRESHOLD;
    this.maxTrackedTenants = options.maxTrackedTenants ?? DEFAULT_MAX_TRACKED_TENANTS;
    this.maxSlowQuerySamples =
      options.maxSlowQuerySamples ?? DEFAULT_MAX_SLOW_QUERY_SAMPLES;

    if (
      !Number.isInteger(this.maxTrackedTenants) ||
      this.maxTrackedTenants < 1
    ) {
      throw new QueryBudgetExceededError(
        'INVALID_BUDGET_CONFIG',
        'maxTrackedTenants must be an integer >= 1',
        { tenantId: '', limit: 1, current: this.maxTrackedTenants },
      );
    }
    if (
      !Number.isInteger(this.maxSlowQuerySamples) ||
      this.maxSlowQuerySamples < 0
    ) {
      throw new QueryBudgetExceededError(
        'INVALID_BUDGET_CONFIG',
        'maxSlowQuerySamples must be an integer >= 0',
        { tenantId: '', limit: 0, current: this.maxSlowQuerySamples },
      );
    }
    if (
      !Number.isInteger(this.highRowCountThreshold) ||
      this.highRowCountThreshold < 1
    ) {
      throw new QueryBudgetExceededError(
        'INVALID_BUDGET_CONFIG',
        'highRowCountThreshold must be an integer >= 1',
        { tenantId: '', limit: 1, current: this.highRowCountThreshold },
      );
    }

    this.clock = options.clock ?? systemClock;
    this.logger = options.logger ?? noOpQueryBudgetLogger;
    this.metrics = options.metrics ?? noOpQueryBudgetMetrics;

    if (options.tenantOverrides) {
      for (const [tenantId, override] of Object.entries(options.tenantOverrides)) {
        this.setTenantBudget(tenantId, override);
      }
    }
  }

  /** Registers or updates a custom query budget for a specific tenant. */
  setTenantBudget(tenantId: string, override: Partial<TenantQueryBudget>): TenantQueryBudget {
    const normalized = normalizeTenantId(tenantId);
    const merged = validateTenantQueryBudget({
      ...this.defaultBudget,
      ...override,
    });
    this.tenantOverrides.set(normalized, merged);
    return { ...merged };
  }

  /** Removes a tenant's custom override so it reverts to the default budget. */
  removeTenantBudget(tenantId: string): boolean {
    const normalized = normalizeTenantId(tenantId);
    return this.tenantOverrides.delete(normalized);
  }

  /** Returns the effective budget configuration for a tenant. */
  getTenantBudget(tenantId: string): TenantQueryBudget {
    const normalized = normalizeTenantId(tenantId);
    return { ...(this.tenantOverrides.get(normalized) ?? this.defaultBudget) };
  }

  /** Returns the configured slow-query classification thresholds. */
  getSlowQueryThresholds(): SlowQueryThresholds {
    return { ...this.slowQueryThresholds };
  }

  /**
   * Checks per-tenant concurrency, query-count, duration, and optional row budgets.
   * On success, reserves a concurrency and query slot and returns a lease whose
   * `release()` method must be called in a `finally` block.
   */
  acquire(tenantId: string): QueryBudgetLease {
    const normalized = normalizeTenantId(tenantId);
    const nowMs = this.clock.nowMilliseconds();
    const budget = this.tenantOverrides.get(normalized) ?? this.defaultBudget;
    const state = this.getOrCreateState(normalized, nowMs, budget);
    const retryAfterMs = Math.max(0, state.windowStartMs + budget.windowMs - nowMs);

    if (state.inFlight >= budget.maxConcurrentQueries) {
      this.recordRejection(
        normalized,
        state,
        'QUERY_BUDGET_CONCURRENCY_EXCEEDED',
        budget.maxConcurrentQueries,
        state.inFlight,
        0,
      );
      throw new QueryBudgetExceededError(
        'QUERY_BUDGET_CONCURRENCY_EXCEEDED',
        `Tenant ${normalized} exceeded max concurrent queries (${state.inFlight}/${budget.maxConcurrentQueries})`,
        {
          tenantId: normalized,
          limit: budget.maxConcurrentQueries,
          current: state.inFlight,
          retryAfterMs: 0,
        },
      );
    }

    if (state.queriesInWindow >= budget.maxQueriesPerWindow) {
      this.recordRejection(
        normalized,
        state,
        'QUERY_BUDGET_COUNT_EXCEEDED',
        budget.maxQueriesPerWindow,
        state.queriesInWindow,
        retryAfterMs,
      );
      throw new QueryBudgetExceededError(
        'QUERY_BUDGET_COUNT_EXCEEDED',
        `Tenant ${normalized} exceeded window query count budget (${state.queriesInWindow}/${budget.maxQueriesPerWindow})`,
        {
          tenantId: normalized,
          limit: budget.maxQueriesPerWindow,
          current: state.queriesInWindow,
          retryAfterMs,
        },
      );
    }

    if (state.durationMsInWindow >= budget.maxTotalDurationMsPerWindow) {
      this.recordRejection(
        normalized,
        state,
        'QUERY_BUDGET_DURATION_EXCEEDED',
        budget.maxTotalDurationMsPerWindow,
        state.durationMsInWindow,
        retryAfterMs,
      );
      throw new QueryBudgetExceededError(
        'QUERY_BUDGET_DURATION_EXCEEDED',
        `Tenant ${normalized} exceeded window SQL duration budget (${state.durationMsInWindow}ms/${budget.maxTotalDurationMsPerWindow}ms)`,
        {
          tenantId: normalized,
          limit: budget.maxTotalDurationMsPerWindow,
          current: state.durationMsInWindow,
          retryAfterMs,
        },
      );
    }

    if (
      budget.maxRowsPerWindow !== undefined &&
      state.rowsInWindow >= budget.maxRowsPerWindow
    ) {
      this.recordRejection(
        normalized,
        state,
        'QUERY_BUDGET_ROWS_EXCEEDED',
        budget.maxRowsPerWindow,
        state.rowsInWindow,
        retryAfterMs,
      );
      throw new QueryBudgetExceededError(
        'QUERY_BUDGET_ROWS_EXCEEDED',
        `Tenant ${normalized} exceeded window row budget (${state.rowsInWindow}/${budget.maxRowsPerWindow})`,
        {
          tenantId: normalized,
          limit: budget.maxRowsPerWindow,
          current: state.rowsInWindow,
          retryAfterMs,
        },
      );
    }

    // Reserve slots atomically prior to async execution
    state.inFlight += 1;
    state.queriesInWindow += 1;
    this.activeQueries += 1;
    this.totalQueries += 1;

    this.metrics.gauge?.('db_query_budget_in_flight', state.inFlight, {
      tenant_id: normalized,
    });

    const remainingDurationMs = Math.max(
      1,
      budget.maxTotalDurationMsPerWindow - state.durationMsInWindow,
    );
    const timeoutMs = Math.max(
      1,
      Math.min(budget.maxQueryDurationMs, remainingDurationMs),
    );
    const deadlineMs = nowMs + timeoutMs;
    const leaseWindowStartMs = state.windowStartMs;

    let released = false;
    let cachedClassification: QueryClassification | undefined;

    const lease: QueryBudgetLease = {
      tenantId: normalized,
      startedAtMs: nowMs,
      deadlineMs,
      timeoutMs,
      get released() {
        return released;
      },
      release: (outcome: QueryCompletionOutcome): QueryClassification => {
        if (released && cachedClassification) {
          return cachedClassification;
        }
        released = true;

        const finishedAtMs = this.clock.nowMilliseconds();
        const elapsedMs =
          outcome.durationMs !== undefined && Number.isFinite(outcome.durationMs)
            ? Math.max(0, outcome.durationMs)
            : Math.max(0, finishedAtMs - nowMs);
        const rows =
          outcome.rowCount !== undefined && Number.isFinite(outcome.rowCount)
            ? Math.max(0, Math.floor(outcome.rowCount))
            : 0;

        state.inFlight = Math.max(0, state.inFlight - 1);
        if (this.tenants.get(normalized) === state) {
          this.activeQueries = Math.max(0, this.activeQueries - 1);
        }

        // Credit execution duration and rows accurately, handling window rollovers
        const prevWindowEnd = leaseWindowStartMs + budget.windowMs;
        if (finishedAtMs >= prevWindowEnd) {
          if (state.windowStartMs < prevWindowEnd) {
            state.windowStartMs = prevWindowEnd;
            state.queriesInWindow = 0;
            state.durationMsInWindow = 0;
            state.rowsInWindow = 0;
          }
          const overlapMs = Math.min(elapsedMs, Math.max(0, finishedAtMs - prevWindowEnd));
          state.durationMsInWindow += overlapMs;
          state.rowsInWindow += rows;
        } else {
          state.durationMsInWindow += elapsedMs;
          state.rowsInWindow += rows;
        }

        const classification = classifyQuery({
          sql: outcome.sql,
          durationMs: elapsedMs,
          rowCount: outcome.rowCount,
          timedOut: outcome.timedOut,
          errorCode: outcome.errorCode,
          errorMessage: outcome.errorMessage,
          thresholds: this.slowQueryThresholds,
          maxQueryDurationMs: budget.maxQueryDurationMs,
          highRowCountThreshold: this.highRowCountThreshold,
        });

        cachedClassification = classification;
        this.byCategory[classification.category] += 1;

        this.metrics.gauge?.('db_query_budget_in_flight', state.inFlight, {
          tenant_id: normalized,
        });
        this.metrics.observe('db_query_duration_ms', elapsedMs, {
          tenant_id: normalized,
          operation: classification.operation,
          severity: classification.severity,
        });
        this.metrics.increment('db_query_total', {
          tenant_id: normalized,
          operation: classification.operation,
          severity: classification.severity,
          category: classification.category,
        });

        if (classification.severity !== 'normal') {
          if (classification.severity === 'critical') {
            state.criticalQueries += 1;
            this.criticalQueries += 1;
          } else {
            state.slowQueries += 1;
            this.slowQueries += 1;
          }

          this.recordSlowQuerySample({
            tenantId: normalized,
            recordedAtMs: finishedAtMs,
            requestId: outcome.requestId,
            operationName: outcome.operationName,
            rowCount: outcome.rowCount,
            classification,
          });

          const logPayload: Record<string, unknown> = {
            tenantId: normalized,
            severity: classification.severity,
            category: classification.category,
            operation: classification.operation,
            durationMs: classification.durationMs,
            thresholdMs: classification.thresholdMs,
            fingerprint: classification.fingerprint,
            reasons: classification.reasons,
            ...(outcome.rowCount !== undefined ? { rowCount: outcome.rowCount } : {}),
            ...(outcome.requestId !== undefined ? { requestId: outcome.requestId } : {}),
            ...(outcome.operationName !== undefined
              ? { operationName: outcome.operationName }
              : {}),
          };

          if (classification.severity === 'critical') {
            this.logger.error('db.query.critical_slow', logPayload);
          } else {
            this.logger.warn('db.query.slow', logPayload);
          }
        }

        return classification;
      },
    };

    return lease;
  }

  /** Returns a read-only snapshot of a tenant's current window consumption. */
  getTenantSnapshot(tenantId: string): TenantBudgetSnapshot {
    const normalized = normalizeTenantId(tenantId);
    const nowMs = this.clock.nowMilliseconds();
    const budget = this.tenantOverrides.get(normalized) ?? this.defaultBudget;
    const existing = this.tenants.get(normalized);

    if (!existing) {
      return {
        tenantId: normalized,
        budget: { ...budget },
        windowStartMs: nowMs,
        windowResetAtMs: nowMs + budget.windowMs,
        queriesInWindow: 0,
        remainingQueries: budget.maxQueriesPerWindow,
        durationMsInWindow: 0,
        remainingDurationMs: budget.maxTotalDurationMsPerWindow,
        rowsInWindow: 0,
        ...(budget.maxRowsPerWindow !== undefined
          ? { remainingRows: budget.maxRowsPerWindow }
          : {}),
        inFlight: 0,
        slowQueries: 0,
        criticalQueries: 0,
        rejectedQueries: 0,
      };
    }

    this.rollWindowIfExpired(existing, nowMs, budget);

    return {
      tenantId: normalized,
      budget: { ...budget },
      windowStartMs: existing.windowStartMs,
      windowResetAtMs: existing.windowStartMs + budget.windowMs,
      queriesInWindow: existing.queriesInWindow,
      remainingQueries: Math.max(0, budget.maxQueriesPerWindow - existing.queriesInWindow),
      durationMsInWindow: existing.durationMsInWindow,
      remainingDurationMs: Math.max(
        0,
        budget.maxTotalDurationMsPerWindow - existing.durationMsInWindow,
      ),
      rowsInWindow: existing.rowsInWindow,
      ...(budget.maxRowsPerWindow !== undefined
        ? { remainingRows: Math.max(0, budget.maxRowsPerWindow - existing.rowsInWindow) }
        : {}),
      inFlight: existing.inFlight,
      slowQueries: existing.slowQueries,
      criticalQueries: existing.criticalQueries,
      rejectedQueries: existing.rejectedQueries,
    };
  }

  /** Queries the bounded ring buffer of recent slow/critical queries (most recent first). */
  getSlowQueries(filter?: {
    tenantId?: string;
    severity?: SlowQuerySeverity;
    category?: SlowQueryCategory;
    limit?: number;
  }): SlowQueryRecord[] {
    if (this.slowQueryBuffer.length === 0) {
      return [];
    }

    // Read ring buffer in newest-first order
    const ordered: SlowQueryRecord[] = [];
    const total = this.slowQueryBuffer.length;
    for (let offset = 1; offset <= total; offset += 1) {
      const idx = (this.slowQueryWriteIdx - offset + total) % total;
      const entry = this.slowQueryBuffer[idx];
      if (!entry) continue;
      if (filter?.tenantId !== undefined && entry.tenantId !== filter.tenantId.trim()) {
        continue;
      }
      if (
        filter?.severity !== undefined &&
        entry.classification.severity !== filter.severity
      ) {
        continue;
      }
      if (
        filter?.category !== undefined &&
        entry.classification.category !== filter.category
      ) {
        continue;
      }
      ordered.push({
        ...entry,
        classification: {
          ...entry.classification,
          reasons: [...entry.classification.reasons],
        },
      });
      if (filter?.limit !== undefined && ordered.length >= filter.limit) {
        break;
      }
    }
    return ordered;
  }

  /** Returns aggregate telemetry across all tracked tenants. */
  getStats(): QueryBudgetStats {
    return {
      trackedTenants: this.tenants.size,
      activeQueries: this.activeQueries,
      totalQueries: this.totalQueries,
      rejectedQueries: this.rejectedQueries,
      slowQueries: this.slowQueries,
      criticalQueries: this.criticalQueries,
      evictedTenants: this.evictedTenants,
      byCategory: { ...this.byCategory },
    };
  }

  /** Resets tracked window state for a single tenant. */
  resetTenant(tenantId: string): void {
    const normalized = normalizeTenantId(tenantId);
    const existing = this.tenants.get(normalized);
    if (existing) {
      this.activeQueries = Math.max(0, this.activeQueries - existing.inFlight);
      this.tenants.delete(normalized);
    }
  }

  /** Resets all tracked tenant states, slow-query samples, and counters. */
  resetAll(): void {
    this.tenants.clear();
    this.slowQueryBuffer.length = 0;
    this.slowQueryWriteIdx = 0;
    this.activeQueries = 0;
    this.totalQueries = 0;
    this.rejectedQueries = 0;
    this.slowQueries = 0;
    this.criticalQueries = 0;
    this.evictedTenants = 0;
    for (const key of Object.keys(this.byCategory) as SlowQueryCategory[]) {
      this.byCategory[key] = 0;
    }
  }

  private rollWindowIfExpired(
    state: TenantWindowState,
    nowMs: number,
    budget: TenantQueryBudget,
  ): void {
    if (nowMs - state.windowStartMs >= budget.windowMs) {
      state.windowStartMs = nowMs;
      state.queriesInWindow = 0;
      state.durationMsInWindow = 0;
      state.rowsInWindow = 0;
    }
  }

  private getOrCreateState(
    tenantId: string,
    nowMs: number,
    budget: TenantQueryBudget,
  ): TenantWindowState {
    const existing = this.tenants.get(tenantId);
    if (existing) {
      // Refresh insertion order for LRU eviction
      this.tenants.delete(tenantId);
      this.tenants.set(tenantId, existing);
      this.rollWindowIfExpired(existing, nowMs, budget);
      return existing;
    }

    if (this.tenants.size >= this.maxTrackedTenants) {
      this.evictOneTenant(nowMs);
    }

    const fresh: TenantWindowState = {
      windowStartMs: nowMs,
      queriesInWindow: 0,
      durationMsInWindow: 0,
      rowsInWindow: 0,
      inFlight: 0,
      slowQueries: 0,
      criticalQueries: 0,
      rejectedQueries: 0,
    };
    this.tenants.set(tenantId, fresh);
    return fresh;
  }

  private evictOneTenant(nowMs: number): void {
    // Prefer evicting an idle tenant whose window has already expired
    let fallbackIdleKey: string | undefined;
    for (const [key, state] of this.tenants.entries()) {
      if (state.inFlight > 0) continue;
      const tenantBudget = this.tenantOverrides.get(key) ?? this.defaultBudget;
      if (nowMs - state.windowStartMs >= tenantBudget.windowMs) {
        this.tenants.delete(key);
        this.evictedTenants += 1;
        return;
      }
      if (fallbackIdleKey === undefined) {
        fallbackIdleKey = key;
      }
    }

    if (fallbackIdleKey !== undefined) {
      this.tenants.delete(fallbackIdleKey);
      this.evictedTenants += 1;
      return;
    }

    // All tracked tenants currently have in-flight queries; evict least-recently-used entry
    const oldestKey = this.tenants.keys().next().value;
    if (oldestKey !== undefined) {
      const oldest = this.tenants.get(oldestKey);
      if (oldest) {
        this.activeQueries = Math.max(0, this.activeQueries - oldest.inFlight);
      }
      this.tenants.delete(oldestKey);
      this.evictedTenants += 1;
    }
  }

  private recordRejection(
    tenantId: string,
    state: TenantWindowState,
    code: QueryBudgetErrorCode,
    limit: number,
    current: number,
    retryAfterMs: number,
  ): void {
    state.rejectedQueries += 1;
    this.rejectedQueries += 1;

    this.metrics.increment('db_query_budget_rejected_total', {
      tenant_id: tenantId,
      reason: code,
    });
    this.logger.warn('db.query.budget_exceeded', {
      tenantId,
      code,
      limit,
      current,
      retryAfterMs,
    });
  }

  private recordSlowQuerySample(record: SlowQueryRecord): void {
    if (this.maxSlowQuerySamples === 0) {
      return;
    }
    if (this.slowQueryBuffer.length < this.maxSlowQuerySamples) {
      this.slowQueryBuffer.push(record);
      this.slowQueryWriteIdx = this.slowQueryBuffer.length % this.maxSlowQuerySamples;
    } else {
      this.slowQueryBuffer[this.slowQueryWriteIdx] = record;
      this.slowQueryWriteIdx = (this.slowQueryWriteIdx + 1) % this.maxSlowQuerySamples;
    }
  }
}

export function createQueryBudgetManager(
  options?: QueryBudgetManagerOptions,
): QueryBudgetManager {
  return new QueryBudgetManager(options);
}
