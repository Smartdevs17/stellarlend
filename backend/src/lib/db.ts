/**
 * Budget-enforced, observable SQL database client (issue #1773).
 *
 * Wraps any SQL executor/pool (e.g., `pg.Pool` via `adaptPgPool`) with:
 *   - Per-tenant SQL query budgets (concurrency, query count, cumulative duration, rows)
 *   - Bounded per-query execution deadlines via `AbortSignal` + timer racing
 *   - Automatic slow-query classification and PII-free SQL fingerprinting
 *   - Structured logging, metrics, and tracing hooks
 *   - Read/write replica routing and budget-enforced transactions
 */

import { systemClock, type Clock } from './clock';
import {
  QueryBudgetManager,
  QueryBudgetExceededError,
  createJsonQueryBudgetLogger,
  detectSqlOperation,
  normalizeSqlFingerprint,
  noOpQueryBudgetMetrics,
  type QueryBudgetLogger,
  type QueryBudgetManagerOptions,
  type QueryBudgetMetrics,
  type QueryBudgetStats,
  type QueryClassification,
  type SlowQueryCategory,
  type SlowQueryRecord,
  type SlowQuerySeverity,
  type TenantBudgetSnapshot,
} from './queryBudget';

// ── Driver-agnostic SQL interfaces ───────────────────────────────────────────

export interface SqlQueryResult<TRow = Record<string, unknown>> {
  rows: TRow[];
  rowCount: number;
}

export interface SqlExecutionOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface SqlExecutor {
  query<TRow = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
    options?: SqlExecutionOptions,
  ): Promise<SqlQueryResult<TRow>>;
}

export interface SqlTransactionalExecutor extends SqlExecutor {
  begin(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  release?(): Promise<void> | void;
}

export interface SqlConnectionFactory {
  connect(): Promise<SqlTransactionalExecutor>;
}

// ── Structural pg.Pool adapter (zero runtime dependency on `pg`) ─────────────

export interface PgQueryResultLike<TRow = Record<string, unknown>> {
  rows: TRow[];
  rowCount?: number | null;
}

export interface PgClientLike {
  query<TRow = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<PgQueryResultLike<TRow>>;
  release(err?: Error | boolean): void;
}

export interface PgPoolLike {
  query<TRow = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<PgQueryResultLike<TRow>>;
  connect?: () => Promise<PgClientLike>;
}

export interface AdaptedPgPool {
  executor: SqlExecutor;
  connectionFactory?: SqlConnectionFactory;
}

/**
 * Adapts a `pg.Pool`-compatible object into a `SqlExecutor` and optional
 * `SqlConnectionFactory` without taking a hard runtime dependency on `pg`.
 */
export function adaptPgPool(pool: PgPoolLike): AdaptedPgPool {
  const executor: SqlExecutor = {
    async query<TRow = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<SqlQueryResult<TRow>> {
      const result = await pool.query<TRow>(sql, params);
      const rows = Array.isArray(result.rows) ? result.rows : [];
      return {
        rows,
        rowCount:
          typeof result.rowCount === 'number' && Number.isFinite(result.rowCount)
            ? result.rowCount
            : rows.length,
      };
    },
  };

  if (typeof pool.connect !== 'function') {
    return { executor };
  }

  const connectFn = pool.connect.bind(pool);
  const connectionFactory: SqlConnectionFactory = {
    async connect(): Promise<SqlTransactionalExecutor> {
      const client = await connectFn();
      return {
        async query<TRow = Record<string, unknown>>(
          sql: string,
          params?: readonly unknown[],
        ): Promise<SqlQueryResult<TRow>> {
          const result = await client.query<TRow>(sql, params);
          const rows = Array.isArray(result.rows) ? result.rows : [];
          return {
            rows,
            rowCount:
              typeof result.rowCount === 'number' && Number.isFinite(result.rowCount)
                ? result.rowCount
                : rows.length,
          };
        },
        async begin(): Promise<void> {
          await client.query('BEGIN');
        },
        async commit(): Promise<void> {
          await client.query('COMMIT');
        },
        async rollback(): Promise<void> {
          await client.query('ROLLBACK');
        },
        release(): void {
          client.release();
        },
      };
    },
  };

  return { executor, connectionFactory };
}

// ── Observability interfaces (logs, metrics, traces) ─────────────────────────

export type DbLogger = QueryBudgetLogger;
export type DbMetrics = QueryBudgetMetrics;

export interface DbSpan {
  setAttribute(key: string, value: string | number | boolean): void;
  setStatus(status: { code: 'ok' | 'error'; message?: string }): void;
  recordException(error: unknown): void;
  end(): void;
}

export interface DbTracer {
  startSpan(
    name: string,
    attributes?: Record<string, string | number | boolean>,
  ): DbSpan;
}

const noOpSpan: DbSpan = {
  setAttribute: () => undefined,
  setStatus: () => undefined,
  recordException: () => undefined,
  end: () => undefined,
};

export const noOpDbTracer: DbTracer = {
  startSpan: () => noOpSpan,
};

// ── Errors ───────────────────────────────────────────────────────────────────

export class InvalidQueryError extends Error {
  readonly code = 'INVALID_QUERY' as const;

  constructor(message: string) {
    super(message);
    this.name = 'InvalidQueryError';
  }
}

export class QueryTimeoutError extends Error {
  readonly code = 'QUERY_TIMEOUT' as const;
  readonly tenantId: string;
  readonly timeoutMs: number;
  readonly fingerprint: string;

  constructor(params: { tenantId: string; timeoutMs: number; fingerprint: string }) {
    super(
      `SQL query for tenant ${params.tenantId} exceeded timeout of ${params.timeoutMs}ms`,
    );
    this.name = 'QueryTimeoutError';
    this.tenantId = params.tenantId;
    this.timeoutMs = params.timeoutMs;
    this.fingerprint = params.fingerprint;
  }
}

export class QueryAbortedError extends Error {
  readonly code = 'QUERY_ABORTED' as const;
  readonly tenantId: string;
  readonly fingerprint: string;

  constructor(params: { tenantId: string; fingerprint: string }) {
    super(`SQL query for tenant ${params.tenantId} was aborted`);
    this.name = 'QueryAbortedError';
    this.tenantId = params.tenantId;
    this.fingerprint = params.fingerprint;
  }
}

// ── Query & transaction types ────────────────────────────────────────────────

export type QueryRole = 'read' | 'write';

export interface QueryContext {
  tenantId: string;
  requestId?: string;
  operationName?: string;
  /** Optional per-call timeout override (still capped by the tenant's remaining budget). */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Routing hint: `'read'` uses replica when configured, `'write'` (default) uses primary. */
  role?: QueryRole;
  attributes?: Record<string, string | number | boolean>;
}

export interface BudgetedQueryResult<TRow = Record<string, unknown>>
  extends SqlQueryResult<TRow> {
  durationMs: number;
  classification: QueryClassification;
  tenantId: string;
  target: 'primary' | 'replica';
}

export interface BudgetedTransaction {
  query<TRow = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
    overrides?: Pick<QueryContext, 'operationName' | 'timeoutMs' | 'signal' | 'attributes'>,
  ): Promise<BudgetedQueryResult<TRow>>;
}

export interface BudgetedDatabaseOptions {
  primary: SqlExecutor;
  replica?: SqlExecutor;
  connectionFactory?: SqlConnectionFactory;
  budgetManager?: QueryBudgetManager;
  budgetOptions?: Omit<QueryBudgetManagerOptions, 'clock' | 'logger' | 'metrics'>;
  clock?: Clock;
  logger?: DbLogger;
  metrics?: DbMetrics;
  tracer?: DbTracer;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function extractErrorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0) {
      return code;
    }
  }
  return undefined;
}

function extractErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isTransactionalExecutor(
  executor: SqlExecutor,
): executor is SqlTransactionalExecutor {
  const candidate = executor as Partial<SqlTransactionalExecutor>;
  return (
    typeof candidate.begin === 'function' &&
    typeof candidate.commit === 'function' &&
    typeof candidate.rollback === 'function'
  );
}

// ── BudgetedDatabase ─────────────────────────────────────────────────────────

export class BudgetedDatabase {
  private readonly primary: SqlExecutor;
  private readonly replica?: SqlExecutor;
  private readonly connectionFactory?: SqlConnectionFactory;
  private readonly budgetManager: QueryBudgetManager;
  private readonly clock: Clock;
  private readonly logger: DbLogger;
  private readonly metrics: DbMetrics;
  private readonly tracer: DbTracer;

  constructor(options: BudgetedDatabaseOptions) {
    if (!options || !options.primary || typeof options.primary.query !== 'function') {
      throw new InvalidQueryError('A primary SqlExecutor with query() is required');
    }

    this.primary = options.primary;
    this.replica = options.replica;
    this.connectionFactory = options.connectionFactory;
    this.clock = options.clock ?? systemClock;
    this.logger = options.logger ?? createJsonQueryBudgetLogger(this.clock);
    this.metrics = options.metrics ?? noOpQueryBudgetMetrics;
    this.tracer = options.tracer ?? noOpDbTracer;
    this.budgetManager =
      options.budgetManager ??
      new QueryBudgetManager({
        ...options.budgetOptions,
        clock: this.clock,
        logger: this.logger,
        metrics: this.metrics,
      });
  }

  /**
   * Executes a parameterized SQL query under the tenant's query budget,
   * enforces execution timeout and cancellation, classifies slow queries,
   * and records logs, metrics, and tracing attributes.
   */
  async query<TRow = Record<string, unknown>>(
    ctx: QueryContext,
    sql: string,
    params?: readonly unknown[],
  ): Promise<BudgetedQueryResult<TRow>> {
    const useReplica = ctx.role === 'read' && this.replica !== undefined;
    const executor = useReplica && this.replica ? this.replica : this.primary;
    const target: 'primary' | 'replica' = useReplica ? 'replica' : 'primary';

    return this.executeWithBudget(ctx, executor, target, sql, params);
  }

  /**
   * Runs a sequence of queries inside a primary-pinned database transaction.
   * Every statement inside the transaction is subject to the tenant's query
   * budget and slow-query classifier.
   */
  async transaction<T>(
    ctx: QueryContext,
    fn: (tx: BudgetedTransaction) => Promise<T>,
  ): Promise<T> {
    if (ctx.signal?.aborted) {
      throw new QueryAbortedError({
        tenantId: ctx.tenantId,
        fingerprint: 'BEGIN',
      });
    }

    const startedAtMs = this.clock.nowMilliseconds();
    const span = this.tracer.startSpan('db.transaction', {
      'db.tenant_id': ctx.tenantId,
      'db.target': 'primary',
      ...(ctx.requestId !== undefined ? { 'request.id': ctx.requestId } : {}),
      ...(ctx.operationName !== undefined
        ? { 'db.operation_name': ctx.operationName }
        : {}),
      ...ctx.attributes,
    });

    let txExecutor: SqlTransactionalExecutor;
    let shouldRelease = false;

    if (this.connectionFactory) {
      txExecutor = await this.connectionFactory.connect();
      shouldRelease = true;
    } else if (isTransactionalExecutor(this.primary)) {
      txExecutor = this.primary;
    } else {
      const primary = this.primary;
      txExecutor = {
        query: primary.query.bind(primary),
        begin: async () => {
          await primary.query('BEGIN');
        },
        commit: async () => {
          await primary.query('COMMIT');
        },
        rollback: async () => {
          await primary.query('ROLLBACK');
        },
      };
    }

    let outcome: 'committed' | 'rolled_back' = 'rolled_back';

    try {
      await txExecutor.begin();

      const txHandle: BudgetedTransaction = {
        query: <TRow = Record<string, unknown>>(
          sql: string,
          params?: readonly unknown[],
          overrides?: Pick<
            QueryContext,
            'operationName' | 'timeoutMs' | 'signal' | 'attributes'
          >,
        ): Promise<BudgetedQueryResult<TRow>> => {
          return this.executeWithBudget<TRow>(
            {
              ...ctx,
              role: 'write',
              operationName: overrides?.operationName ?? ctx.operationName,
              timeoutMs: overrides?.timeoutMs ?? ctx.timeoutMs,
              signal: overrides?.signal ?? ctx.signal,
              attributes:
                overrides?.attributes || ctx.attributes
                  ? { ...ctx.attributes, ...overrides?.attributes }
                  : undefined,
            },
            txExecutor,
            'primary',
            sql,
            params,
          );
        },
      };

      const result = await fn(txHandle);
      await txExecutor.commit();
      outcome = 'committed';
      span.setStatus({ code: 'ok' });
      return result;
    } catch (error) {
      span.recordException(error);
      span.setStatus({ code: 'error', message: extractErrorMessage(error) });
      try {
        await txExecutor.rollback();
      } catch (rollbackError) {
        this.logger.error('db.transaction.rollback_failed', {
          tenantId: ctx.tenantId,
          requestId: ctx.requestId,
          error: extractErrorMessage(rollbackError),
        });
      }
      throw error;
    } finally {
      const durationMs = Math.max(0, this.clock.nowMilliseconds() - startedAtMs);
      this.metrics.increment('db_transaction_total', {
        tenant_id: ctx.tenantId,
        outcome,
      });
      this.metrics.observe('db_transaction_duration_ms', durationMs, {
        tenant_id: ctx.tenantId,
        outcome,
      });
      span.setAttribute('db.transaction.outcome', outcome);
      span.setAttribute('db.duration_ms', durationMs);
      span.end();

      if (shouldRelease && typeof txExecutor.release === 'function') {
        await txExecutor.release();
      }
    }
  }

  getTenantBudgetSnapshot(tenantId: string): TenantBudgetSnapshot {
    return this.budgetManager.getTenantSnapshot(tenantId);
  }

  getSlowQueries(filter?: {
    tenantId?: string;
    severity?: SlowQuerySeverity;
    category?: SlowQueryCategory;
    limit?: number;
  }): SlowQueryRecord[] {
    return this.budgetManager.getSlowQueries(filter);
  }

  getStats(): QueryBudgetStats {
    return this.budgetManager.getStats();
  }

  getBudgetManager(): QueryBudgetManager {
    return this.budgetManager;
  }

  private async executeWithBudget<TRow>(
    ctx: QueryContext,
    executor: SqlExecutor,
    target: 'primary' | 'replica',
    sql: string,
    params?: readonly unknown[],
  ): Promise<BudgetedQueryResult<TRow>> {
    if (typeof sql !== 'string' || sql.trim().length === 0) {
      throw new InvalidQueryError('SQL statement must be a non-empty string');
    }
    if (
      ctx.timeoutMs !== undefined &&
      (!Number.isFinite(ctx.timeoutMs) || ctx.timeoutMs <= 0)
    ) {
      throw new InvalidQueryError('QueryContext.timeoutMs must be a positive finite number');
    }

    const fingerprint = normalizeSqlFingerprint(sql);
    const operation = detectSqlOperation(sql);

    if (ctx.signal?.aborted) {
      throw new QueryAbortedError({
        tenantId: ctx.tenantId,
        fingerprint,
      });
    }

    const span = this.tracer.startSpan('db.query', {
      'db.tenant_id': ctx.tenantId,
      'db.operation': operation,
      'db.statement_fingerprint': fingerprint,
      'db.target': target,
      ...(ctx.requestId !== undefined ? { 'request.id': ctx.requestId } : {}),
      ...(ctx.operationName !== undefined
        ? { 'db.operation_name': ctx.operationName }
        : {}),
      ...ctx.attributes,
    });

    let lease;
    try {
      lease = this.budgetManager.acquire(ctx.tenantId);
    } catch (error) {
      span.recordException(error);
      span.setStatus({ code: 'error', message: extractErrorMessage(error) });
      if (error instanceof QueryBudgetExceededError) {
        span.setAttribute('db.budget.rejected', true);
        span.setAttribute('db.budget.error_code', error.code);
      }
      span.end();
      throw error;
    }

    const effectiveTimeoutMs =
      ctx.timeoutMs !== undefined
        ? Math.max(1, Math.min(ctx.timeoutMs, lease.timeoutMs))
        : lease.timeoutMs;

    span.setAttribute('db.timeout_ms', effectiveTimeoutMs);

    const controller = new AbortController();
    let timedOut = false;
    let externalAborted = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let rejectOnExternalAbort: ((reason: Error) => void) | undefined;

    const onExternalAbort = () => {
      externalAborted = true;
      rejectOnExternalAbort?.(
        new QueryAbortedError({
          tenantId: lease.tenantId,
          fingerprint,
        }),
      );
      controller.abort(ctx.signal?.reason);
    };
    ctx.signal?.addEventListener('abort', onExternalAbort, { once: true });

    const startedAtMs = this.clock.nowMilliseconds();
    let rowCount: number | undefined;
    let errorCode: string | undefined;
    let errorMessage: string | undefined;

    try {
      let abortPromise: Promise<never> | undefined;
      if (ctx.signal) {
        abortPromise = new Promise<never>((_resolve, reject) => {
          rejectOnExternalAbort = reject;
        });
      }

      const driverPromise = executor.query<TRow>(sql, params, {
        signal: controller.signal,
        timeoutMs: effectiveTimeoutMs,
      });

      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          const timeoutError = new QueryTimeoutError({
            tenantId: lease.tenantId,
            timeoutMs: effectiveTimeoutMs,
            fingerprint,
          });
          reject(timeoutError);
          controller.abort(timeoutError);
        }, effectiveTimeoutMs);
        // Avoid keeping CLI or test processes alive on a settled race
        if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
          (timer as { unref: () => void }).unref();
        }
      });

      // Suppress unhandled rejections if driver rejects after timeout/abort wins
      driverPromise.catch(() => undefined);

      const raceCandidates: Array<Promise<SqlQueryResult<TRow>>> = [
        driverPromise,
        timeoutPromise,
      ];
      if (abortPromise) {
        raceCandidates.push(abortPromise);
      }

      const rawResult = await Promise.race(raceCandidates);
      const rows = Array.isArray(rawResult.rows) ? rawResult.rows : [];
      rowCount =
        typeof rawResult.rowCount === 'number' && Number.isFinite(rawResult.rowCount)
          ? rawResult.rowCount
          : rows.length;

      const durationMs = Math.max(0, this.clock.nowMilliseconds() - startedAtMs);
      const classification = lease.release({
        sql,
        durationMs,
        rowCount,
        timedOut: false,
        requestId: ctx.requestId,
        operationName: ctx.operationName,
      });

      span.setAttribute('db.duration_ms', durationMs);
      span.setAttribute('db.row_count', rowCount);
      span.setAttribute('db.slow_severity', classification.severity);
      span.setAttribute('db.slow_category', classification.category);
      span.setStatus({ code: 'ok' });

      return {
        rows,
        rowCount,
        durationMs,
        classification,
        tenantId: lease.tenantId,
        target,
      };
    } catch (error) {
      let normalizedError: unknown = error;
      if (timedOut && !(error instanceof QueryTimeoutError)) {
        normalizedError = new QueryTimeoutError({
          tenantId: lease.tenantId,
          timeoutMs: effectiveTimeoutMs,
          fingerprint,
        });
      } else if (externalAborted && !(error instanceof QueryAbortedError)) {
        normalizedError = new QueryAbortedError({
          tenantId: lease.tenantId,
          fingerprint,
        });
      }

      errorCode = extractErrorCode(normalizedError);
      errorMessage = extractErrorMessage(normalizedError);
      if (normalizedError instanceof QueryTimeoutError) {
        timedOut = true;
      }

      const durationMs = Math.max(0, this.clock.nowMilliseconds() - startedAtMs);
      const classification = lease.release({
        sql,
        durationMs,
        rowCount,
        timedOut,
        errorCode,
        errorMessage,
        requestId: ctx.requestId,
        operationName: ctx.operationName,
      });

      this.metrics.increment('db_query_error_total', {
        tenant_id: lease.tenantId,
        operation,
        error_code: errorCode ?? 'UNKNOWN',
        category: classification.category,
      });

      span.setAttribute('db.duration_ms', durationMs);
      span.setAttribute('db.slow_severity', classification.severity);
      span.setAttribute('db.slow_category', classification.category);
      if (errorCode !== undefined) {
        span.setAttribute('db.error_code', errorCode);
      }
      span.recordException(normalizedError);
      span.setStatus({ code: 'error', message: errorMessage });

      throw normalizedError;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      ctx.signal?.removeEventListener('abort', onExternalAbort);
      span.end();
    }
  }
}

export function createBudgetedDatabase(
  options: BudgetedDatabaseOptions,
): BudgetedDatabase {
  return new BudgetedDatabase(options);
}

// Re-export key budget types for callers importing from `backend/src/lib/db`
export {
  QueryBudgetManager,
  QueryBudgetExceededError,
  classifyQuery,
  normalizeSqlFingerprint,
  detectSqlOperation,
  createQueryBudgetManager,
  DEFAULT_TENANT_QUERY_BUDGET,
  DEFAULT_SLOW_QUERY_THRESHOLDS,
  type TenantQueryBudget,
  type SlowQueryThresholds,
  type SlowQuerySeverity,
  type SlowQueryCategory,
  type SqlOperation,
  type QueryClassification,
  type SlowQueryRecord,
  type TenantBudgetSnapshot,
  type QueryBudgetStats,
  type QueryBudgetErrorCode,
} from './queryBudget';
