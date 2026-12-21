/**
 * APY decomposition with bounded exponential-backoff retries (#1905).
 *
 * All rates are integer basis points (bps, 1 bps = 0.01%) so that the supply
 * APY components sum exactly to the reported total without floating-point drift.
 * Inputs, parsed components, snapshots and retry policies are frozen before
 * being handed to callers or bindings.
 */

export const BPS_DENOMINATOR = 10_000;
export const MAX_APY_BPS = 1_000_000;
export const APY_DECOMPOSITION_VERSION = 1;
export const MAX_TRACKED_JOBS = 256;

export type ApyDecompositionErrorCode =
  | "INVALID_INPUT"
  | "INVALID_POLICY"
  | "INVALID_TARGET"
  | "INVALID_CLOCK"
  | "NO_INPUT_SOURCE"
  | "NO_PUBLISHER"
  | "LOAD_FAILED"
  | "PUBLISH_FAILED"
  | "UNEXPECTED_FAILURE"
  | "ATTEMPTS_EXHAUSTED"
  | "RETRY_SCHEDULE_FAILED"
  | "CANCELLED"
  | "UNAUTHORIZED";

export class ApyDecompositionError extends Error {
  readonly code: ApyDecompositionErrorCode;
  readonly cause?: unknown;

  constructor(
    code: ApyDecompositionErrorCode,
    message: string,
    cause?: unknown,
  ) {
    super(message);
    this.name = "ApyDecompositionError";
    this.code = code;
    this.cause = cause;
  }
}

const IDENTIFIER_PATTERN = /^[A-Za-z0-9:_.-]{1,128}$/;

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function assertIdentifier(value: unknown, label: string): string {
  if (typeof value !== "string" || !IDENTIFIER_PATTERN.test(value)) {
    throw new ApyDecompositionError(
      "INVALID_INPUT",
      `${label} must be a 1-128 character identifier matching ${IDENTIFIER_PATTERN.source}`,
    );
  }
  return value;
}

function assertBps(value: unknown, label: string, max: number): number {
  if (!isNonNegativeSafeInteger(value) || value > max) {
    throw new ApyDecompositionError(
      "INVALID_INPUT",
      `${label} must be an integer in [0, ${max}]`,
    );
  }
  return value;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export interface ApyDecompositionInput {
  readonly pool: string;
  readonly asset: string;
  readonly borrowApyBps: number;
  readonly utilizationBps: number;
  readonly reserveFactorBps: number;
  readonly supplyIncentiveApyBps?: number;
  readonly borrowIncentiveApyBps?: number;
}

export interface NormalizedApyDecompositionInput {
  readonly pool: string;
  readonly asset: string;
  readonly borrowApyBps: number;
  readonly utilizationBps: number;
  readonly reserveFactorBps: number;
  readonly supplyIncentiveApyBps: number;
  readonly borrowIncentiveApyBps: number;
}

export function normalizeApyDecompositionInput(
  input: ApyDecompositionInput,
): NormalizedApyDecompositionInput {
  if (!input || typeof input !== "object") {
    throw new ApyDecompositionError(
      "INVALID_INPUT",
      "APY decomposition input must be an object",
    );
  }

  const pool = assertIdentifier(input.pool, "pool");
  const asset = assertIdentifier(input.asset, "asset");
  const borrowApyBps = assertBps(
    input.borrowApyBps,
    "borrowApyBps",
    MAX_APY_BPS,
  );
  const utilizationBps = assertBps(
    input.utilizationBps,
    "utilizationBps",
    BPS_DENOMINATOR,
  );
  const reserveFactorBps = assertBps(
    input.reserveFactorBps,
    "reserveFactorBps",
    BPS_DENOMINATOR,
  );
  const supplyIncentiveApyBps =
    input.supplyIncentiveApyBps === undefined
      ? 0
      : assertBps(
          input.supplyIncentiveApyBps,
          "supplyIncentiveApyBps",
          MAX_APY_BPS,
        );
  const borrowIncentiveApyBps =
    input.borrowIncentiveApyBps === undefined
      ? 0
      : assertBps(
          input.borrowIncentiveApyBps,
          "borrowIncentiveApyBps",
          MAX_APY_BPS,
        );

  return Object.freeze({
    pool,
    asset,
    borrowApyBps,
    utilizationBps,
    reserveFactorBps,
    supplyIncentiveApyBps,
    borrowIncentiveApyBps,
  });
}

export interface ApySupplyBreakdown {
  readonly grossInterestBps: number;
  readonly reserveShareBps: number;
  readonly supplierInterestBps: number;
  readonly supplyIncentiveBps: number;
  readonly totalApyBps: number;
}

export interface ApyBorrowBreakdown {
  readonly interestApyBps: number;
  readonly incentiveApyBps: number;
  readonly netCostBps: number;
}

export interface ApyComponentContribution {
  readonly name:
    | "borrow_interest_at_utilization"
    | "reserve_factor_deduction"
    | "supply_incentives";
  readonly bps: number;
}

export interface ApyDecompositionSnapshot {
  readonly version: typeof APY_DECOMPOSITION_VERSION;
  readonly pool: string;
  readonly asset: string;
  readonly computedAtMs: number;
  readonly inputs: NormalizedApyDecompositionInput;
  readonly supply: ApySupplyBreakdown;
  readonly borrow: ApyBorrowBreakdown;
  readonly components: readonly ApyComponentContribution[];
}

function assertTimestamp(value: unknown, label: string): number {
  if (!isNonNegativeSafeInteger(value)) {
    throw new ApyDecompositionError(
      "INVALID_CLOCK",
      `${label} must be a non-negative safe integer`,
    );
  }
  return value;
}

/**
 * Pure integer decomposition. Flooring happens once per component so the
 * additive supply breakdown is exact:
 *
 *   grossInterestBps      = floor(borrowApyBps * utilizationBps / 10_000)
 *   reserveShareBps       = floor(grossInterestBps * reserveFactorBps / 10_000)
 *   supplierInterestBps   = grossInterestBps - reserveShareBps
 *   totalSupplyApyBps     = supplierInterestBps + supplyIncentiveApyBps
 *   netBorrowCostBps      = borrowApyBps - borrowIncentiveApyBps
 *
 * components sum to totalSupplyApyBps: grossInterestBps - reserveShareBps +
 * supplyIncentiveApyBps.
 */
export function decomposeApy(
  input: ApyDecompositionInput,
  computedAtMs: number = Date.now(),
): ApyDecompositionSnapshot {
  const normalized = normalizeApyDecompositionInput(input);
  const timestamp = assertTimestamp(computedAtMs, "computedAtMs");

  const grossInterestBps = Math.floor(
    (normalized.borrowApyBps * normalized.utilizationBps) / BPS_DENOMINATOR,
  );
  const reserveShareBps = Math.floor(
    (grossInterestBps * normalized.reserveFactorBps) / BPS_DENOMINATOR,
  );
  const supplierInterestBps = grossInterestBps - reserveShareBps;
  const totalApyBps = supplierInterestBps + normalized.supplyIncentiveApyBps;
  const netCostBps = normalized.borrowApyBps - normalized.borrowIncentiveApyBps;

  const components: readonly ApyComponentContribution[] = Object.freeze([
    Object.freeze({
      name: "borrow_interest_at_utilization" as const,
      bps: grossInterestBps,
    }),
    Object.freeze({
      name: "reserve_factor_deduction" as const,
      bps: reserveShareBps === 0 ? 0 : -reserveShareBps,
    }),
    Object.freeze({
      name: "supply_incentives" as const,
      bps: normalized.supplyIncentiveApyBps,
    }),
  ]);
  const componentSum = components.reduce(
    (sum, component) => sum + component.bps,
    0,
  );
  if (componentSum !== totalApyBps) {
    throw new ApyDecompositionError(
      "INVALID_INPUT",
      "supply components did not reconcile with total APY",
    );
  }

  return Object.freeze({
    version: APY_DECOMPOSITION_VERSION,
    pool: normalized.pool,
    asset: normalized.asset,
    computedAtMs: timestamp,
    inputs: normalized,
    supply: Object.freeze({
      grossInterestBps,
      reserveShareBps,
      supplierInterestBps,
      supplyIncentiveBps: normalized.supplyIncentiveApyBps,
      totalApyBps,
    }),
    borrow: Object.freeze({
      interestApyBps: normalized.borrowApyBps,
      incentiveApyBps: normalized.borrowIncentiveApyBps,
      netCostBps,
    }),
    components,
  });
}

export interface ApyRetryPolicy {
  readonly maxAttempts: number;
  readonly initialDelayMs: number;
  readonly maxDelayMs: number;
  readonly multiplier: number;
  readonly jitterRatio: number;
}

export const DEFAULT_APY_RETRY_POLICY: ApyRetryPolicy = Object.freeze({
  maxAttempts: 5,
  initialDelayMs: 1_000,
  maxDelayMs: 60_000,
  multiplier: 2,
  jitterRatio: 0,
});

export function normalizeApyRetryPolicy(
  policy: Partial<ApyRetryPolicy> = {},
): ApyRetryPolicy {
  if (!policy || typeof policy !== "object") {
    throw new ApyDecompositionError(
      "INVALID_POLICY",
      "retry policy must be an object",
    );
  }
  const merged: ApyRetryPolicy = {
    maxAttempts: policy.maxAttempts ?? DEFAULT_APY_RETRY_POLICY.maxAttempts,
    initialDelayMs:
      policy.initialDelayMs ?? DEFAULT_APY_RETRY_POLICY.initialDelayMs,
    maxDelayMs: policy.maxDelayMs ?? DEFAULT_APY_RETRY_POLICY.maxDelayMs,
    multiplier: policy.multiplier ?? DEFAULT_APY_RETRY_POLICY.multiplier,
    jitterRatio: policy.jitterRatio ?? DEFAULT_APY_RETRY_POLICY.jitterRatio,
  };

  if (!Number.isSafeInteger(merged.maxAttempts) || merged.maxAttempts < 1) {
    throw new ApyDecompositionError(
      "INVALID_POLICY",
      "maxAttempts must be an integer >= 1",
    );
  }
  if (!isNonNegativeSafeInteger(merged.initialDelayMs)) {
    throw new ApyDecompositionError(
      "INVALID_POLICY",
      "initialDelayMs must be a non-negative safe integer",
    );
  }
  if (
    !isNonNegativeSafeInteger(merged.maxDelayMs) ||
    merged.maxDelayMs < merged.initialDelayMs
  ) {
    throw new ApyDecompositionError(
      "INVALID_POLICY",
      "maxDelayMs must be a safe integer >= initialDelayMs",
    );
  }
  if (
    typeof merged.multiplier !== "number" ||
    !Number.isFinite(merged.multiplier) ||
    merged.multiplier < 1
  ) {
    throw new ApyDecompositionError(
      "INVALID_POLICY",
      "multiplier must be a finite number >= 1",
    );
  }
  if (
    typeof merged.jitterRatio !== "number" ||
    !Number.isFinite(merged.jitterRatio) ||
    merged.jitterRatio < 0 ||
    merged.jitterRatio > 1
  ) {
    throw new ApyDecompositionError(
      "INVALID_POLICY",
      "jitterRatio must be a finite number in [0, 1]",
    );
  }

  return Object.freeze(merged);
}

/**
 * Delay before the next attempt after `failedAttempts` failures. Exponential
 * growth is capped at maxDelayMs; jitter spreads the delay within
 * [base - base*jitterRatio, base + base*jitterRatio], still capped.
 */
export function computeRetryDelayMs(
  policy: ApyRetryPolicy,
  failedAttempts: number,
  random: () => number = Math.random,
): number {
  const normalized = normalizeApyRetryPolicy(policy);
  if (!Number.isSafeInteger(failedAttempts) || failedAttempts < 1) {
    throw new ApyDecompositionError(
      "INVALID_POLICY",
      "failedAttempts must be an integer >= 1",
    );
  }

  const unwrappedBase =
    normalized.initialDelayMs * normalized.multiplier ** (failedAttempts - 1);
  const base = Math.min(normalized.maxDelayMs, Math.floor(unwrappedBase));
  if (normalized.jitterRatio === 0 || base === 0) return base;

  let sample = 0.5;
  try {
    const raw = random();
    if (typeof raw === "number" && Number.isFinite(raw)) {
      sample = Math.min(1, Math.max(0, raw));
    }
  } catch {
    sample = 0.5;
  }

  const spread = base * normalized.jitterRatio;
  const jittered = Math.floor(base - spread + sample * spread * 2);
  return Math.max(0, Math.min(normalized.maxDelayMs, jittered));
}

export interface ApyDecompositionTarget {
  readonly pool: string;
  readonly asset: string;
  /** Pinned input; when omitted each attempt reloads through the loadInput binding. */
  readonly input?: ApyDecompositionInput;
}

export interface NormalizedApyDecompositionTarget {
  readonly pool: string;
  readonly asset: string;
  /** Human-readable display key (`${pool}:${asset}`); not used as a map key. */
  readonly key: string;
  readonly input?: ApyDecompositionInput;
}

export function normalizeApyDecompositionTarget(
  target: ApyDecompositionTarget,
): NormalizedApyDecompositionTarget {
  if (!target || typeof target !== "object") {
    throw new ApyDecompositionError(
      "INVALID_TARGET",
      "decomposition target must be an object",
    );
  }
  const pool = assertIdentifier(target.pool, "pool");
  const asset = assertIdentifier(target.asset, "asset");
  if (target.input !== undefined) {
    if (!target.input || typeof target.input !== "object") {
      throw new ApyDecompositionError(
        "INVALID_TARGET",
        "pinned input must be an object",
      );
    }
    if (target.input.pool !== pool || target.input.asset !== asset) {
      throw new ApyDecompositionError(
        "INVALID_TARGET",
        "pinned input pool/asset does not match the target",
      );
    }
  }
  return Object.freeze({
    pool,
    asset,
    key: `${pool}:${asset}`,
    ...(target.input !== undefined ? { input: target.input } : {}),
  });
}

function jobMapKey(pool: string, asset: string): string {
  return `${pool.length}:${pool}:${asset}`;
}

export type ApyDecompositionJobStatus =
  | "running"
  | "scheduled"
  | "succeeded"
  | "failed"
  | "cancelled";

export interface ApyDecompositionJobView {
  readonly key: string;
  readonly pool: string;
  readonly asset: string;
  readonly status: ApyDecompositionJobStatus;
  readonly attempts: number;
  readonly nextAttemptAtMs?: number;
  readonly lastErrorCode?: ApyDecompositionErrorCode;
  readonly lastErrorMessage?: string;
  readonly snapshot?: ApyDecompositionSnapshot;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface ApyDecompositionMetrics {
  readonly runs: number;
  readonly deduplicated: number;
  readonly attempts: number;
  readonly published: number;
  readonly failed: number;
  readonly exhausted: number;
  readonly retriesScheduled: number;
  readonly cancelled: number;
  readonly activeJobs: number;
}

export type ApyDecompositionEvent =
  | {
      readonly type: "attempt_started";
      readonly key: string;
      readonly pool: string;
      readonly asset: string;
      readonly attempt: number;
      readonly atMs: number;
    }
  | {
      readonly type: "published";
      readonly key: string;
      readonly pool: string;
      readonly asset: string;
      readonly attempt: number;
      readonly atMs: number;
      readonly totalSupplyApyBps: number;
      readonly supplierInterestBps: number;
      readonly reserveShareBps: number;
      readonly supplyIncentiveBps: number;
      readonly netBorrowCostBps: number;
    }
  | {
      readonly type: "attempt_failed";
      readonly key: string;
      readonly pool: string;
      readonly asset: string;
      readonly attempt: number;
      readonly atMs: number;
      readonly code: ApyDecompositionErrorCode;
      readonly message: string;
      readonly retryable: boolean;
      readonly willRetry: boolean;
    }
  | {
      readonly type: "retry_scheduled";
      readonly key: string;
      readonly pool: string;
      readonly asset: string;
      readonly attempt: number;
      readonly atMs: number;
      readonly delayMs: number;
      readonly nextAttemptAtMs: number;
      readonly code: ApyDecompositionErrorCode;
    }
  | {
      readonly type: "retry_exhausted";
      readonly key: string;
      readonly pool: string;
      readonly asset: string;
      readonly attempts: number;
      readonly atMs: number;
      readonly code: ApyDecompositionErrorCode;
      readonly message: string;
    }
  | {
      readonly type: "cancelled";
      readonly key: string;
      readonly pool: string;
      readonly asset: string;
      readonly attempt: number;
      readonly atMs: number;
    }
  | {
      readonly type: "rejected";
      readonly operation: "enqueue" | "cancel";
      readonly atMs: number;
      readonly key?: string;
      readonly pool?: string;
      readonly asset?: string;
      readonly code: ApyDecompositionErrorCode;
      readonly message: string;
    };

export type ScheduleFn = (callback: () => void, delayMs: number) => () => void;

export interface ApyDecompositionBindings {
  /** Loads fresh inputs for an attempt when the target has no pinned input. */
  readonly loadInput?: (
    pool: string,
    asset: string,
  ) => Promise<ApyDecompositionInput>;
  /** Publishes a successfully decomposed snapshot. Required for jobs to succeed. */
  readonly publish?: (snapshot: ApyDecompositionSnapshot) => Promise<void>;
  readonly nowMs?: () => number;
  /** Defaults to setTimeout/clearTimeout; injectable for deterministic tests. */
  readonly schedule?: ScheduleFn;
  readonly random?: () => number;
  readonly onEvent?: (event: ApyDecompositionEvent) => void;
}

interface RawMetrics {
  runs: number;
  deduplicated: number;
  attempts: number;
  published: number;
  failed: number;
  exhausted: number;
  retriesScheduled: number;
  cancelled: number;
}

interface InternalJob {
  readonly mapKey: string;
  readonly key: string;
  readonly pool: string;
  readonly asset: string;
  readonly target: ApyDecompositionTarget;
  status: ApyDecompositionJobStatus;
  attempts: number;
  nextAttemptAtMs?: number;
  lastErrorCode?: ApyDecompositionErrorCode;
  lastErrorMessage?: string;
  snapshot?: ApyDecompositionSnapshot;
  readonly createdAtMs: number;
  updatedAtMs: number;
  cancelTimer?: () => void;
  readonly promise: Promise<ApyDecompositionSnapshot>;
  readonly resolve: (snapshot: ApyDecompositionSnapshot) => void;
  readonly reject: (error: unknown) => void;
}

const RETRYABLE_ERROR_CODES: ReadonlySet<ApyDecompositionErrorCode> =
  new Set<ApyDecompositionErrorCode>(["LOAD_FAILED", "PUBLISH_FAILED"]);

function defaultSchedule(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs);
  return () => clearTimeout(timer);
}

function isActiveStatus(status: ApyDecompositionJobStatus): boolean {
  return status === "running" || status === "scheduled";
}

export class ApyDecompositionService {
  private readonly policy: ApyRetryPolicy;
  private readonly bindings: ApyDecompositionBindings;
  private readonly jobs = new Map<string, InternalJob>();
  private readonly rawMetrics: RawMetrics = {
    runs: 0,
    deduplicated: 0,
    attempts: 0,
    published: 0,
    failed: 0,
    exhausted: 0,
    retriesScheduled: 0,
    cancelled: 0,
  };

  constructor(
    policy: Partial<ApyRetryPolicy> = {},
    bindings: ApyDecompositionBindings = {},
  ) {
    this.policy = normalizeApyRetryPolicy(policy);
    if (!bindings || typeof bindings !== "object") {
      throw new ApyDecompositionError(
        "INVALID_INPUT",
        "bindings must be an object",
      );
    }
    for (const name of [
      "loadInput",
      "publish",
      "nowMs",
      "schedule",
      "random",
      "onEvent",
    ] as const) {
      const value = bindings[name];
      if (value !== undefined && typeof value !== "function") {
        throw new ApyDecompositionError(
          "INVALID_INPUT",
          `${name} binding must be a function`,
        );
      }
    }
    this.bindings = bindings;
  }

  getPolicy(): ApyRetryPolicy {
    return this.policy;
  }

  /** Pure decomposition helper using the service bindings' clock by default. */
  decompose(
    input: ApyDecompositionInput,
    computedAtMs?: number,
  ): ApyDecompositionSnapshot {
    return decomposeApy(input, computedAtMs ?? this.readClock());
  }

  /**
   * Starts (or joins) a job for the pool/asset pair. Active jobs for the same
   * key are deduplicated and share one promise; terminal jobs are replaced by
   * the next enqueue.
   */
  enqueue(target: ApyDecompositionTarget): Promise<ApyDecompositionSnapshot> {
    let pool: string | undefined;
    let asset: string | undefined;
    let key: string | undefined;

    try {
      const normalized = normalizeApyDecompositionTarget(target);
      pool = normalized.pool;
      asset = normalized.asset;
      key = normalized.key;
      const mapKey = jobMapKey(pool, asset);
      const now = this.readClock();

      const existing = this.jobs.get(mapKey);
      if (existing && isActiveStatus(existing.status)) {
        this.rawMetrics.deduplicated += 1;
        return existing.promise;
      }
      if (existing) this.jobs.delete(mapKey);
      this.pruneTerminalJobs();

      let resolve!: (snapshot: ApyDecompositionSnapshot) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<ApyDecompositionSnapshot>((res, rej) => {
        resolve = res;
        reject = rej;
      });

      const job: InternalJob = {
        mapKey,
        key,
        pool,
        asset,
        target: Object.freeze({
          pool,
          asset,
          ...(normalized.input !== undefined
            ? { input: normalized.input }
            : {}),
        }),
        status: "running",
        attempts: 0,
        createdAtMs: now,
        updatedAtMs: now,
        promise,
        resolve,
        reject,
      };
      this.jobs.set(mapKey, job);
      this.rawMetrics.runs += 1;
      void this.attempt(job);
      return promise;
    } catch (error) {
      const normalized = this.normalizeError(error, "INVALID_TARGET");
      this.rawMetrics.failed += 1;
      this.emit({
        type: "rejected",
        operation: "enqueue",
        atMs: this.safeNow(),
        ...(key !== undefined ? { key } : {}),
        ...(pool !== undefined ? { pool } : {}),
        ...(asset !== undefined ? { asset } : {}),
        code: normalized.code,
        message: normalized.message,
      });
      throw normalized;
    }
  }

  getJob(pool: string, asset: string): ApyDecompositionJobView | undefined {
    const normalizedPool = assertIdentifier(pool, "pool");
    const normalizedAsset = assertIdentifier(asset, "asset");
    const job = this.jobs.get(jobMapKey(normalizedPool, normalizedAsset));
    return job ? this.toView(job) : undefined;
  }

  listJobs(): readonly ApyDecompositionJobView[] {
    return Object.freeze(
      [...this.jobs.values()].map((job) => this.toView(job)),
    );
  }

  /** Cancels a running/scheduled job. Returns false if it is already terminal. */
  cancel(pool: string, asset: string): boolean {
    let key: string | undefined;
    try {
      const normalizedPool = assertIdentifier(pool, "pool");
      const normalizedAsset = assertIdentifier(asset, "asset");
      key = `${normalizedPool}:${normalizedAsset}`;
      const job = this.jobs.get(jobMapKey(normalizedPool, normalizedAsset));
      if (!job || !isActiveStatus(job.status)) return false;

      job.status = "cancelled";
      job.nextAttemptAtMs = undefined;
      job.updatedAtMs = this.safeNow();
      const cancelTimer = job.cancelTimer;
      job.cancelTimer = undefined;
      if (cancelTimer) {
        try {
          cancelTimer();
        } catch {
          // timer cleanup failures must not block cancellation
        }
      }
      this.rawMetrics.cancelled += 1;
      this.emit({
        type: "cancelled",
        key: job.key,
        pool: job.pool,
        asset: job.asset,
        attempt: job.attempts,
        atMs: job.updatedAtMs,
      });
      job.reject(
        new ApyDecompositionError(
          "CANCELLED",
          `APY decomposition for ${job.key} was cancelled`,
        ),
      );
      return true;
    } catch (error) {
      const normalized = this.normalizeError(error, "INVALID_TARGET");
      this.rawMetrics.failed += 1;
      this.emit({
        type: "rejected",
        operation: "cancel",
        atMs: this.safeNow(),
        ...(key !== undefined ? { key } : {}),
        pool,
        asset,
        code: normalized.code,
        message: normalized.message,
      });
      throw normalized;
    }
  }

  /** Cancels all active jobs and clears pending timers. */
  shutdown(): void {
    for (const job of [...this.jobs.values()]) {
      if (!isActiveStatus(job.status)) continue;
      try {
        this.cancel(job.pool, job.asset);
      } catch {
        // best-effort shutdown
      }
    }
  }

  getMetrics(): ApyDecompositionMetrics {
    let activeJobs = 0;
    for (const job of this.jobs.values()) {
      if (isActiveStatus(job.status)) activeJobs += 1;
    }
    return Object.freeze({
      runs: this.rawMetrics.runs,
      deduplicated: this.rawMetrics.deduplicated,
      attempts: this.rawMetrics.attempts,
      published: this.rawMetrics.published,
      failed: this.rawMetrics.failed,
      exhausted: this.rawMetrics.exhausted,
      retriesScheduled: this.rawMetrics.retriesScheduled,
      cancelled: this.rawMetrics.cancelled,
      activeJobs,
    });
  }

  private async attempt(job: InternalJob): Promise<void> {
    if (this.isCancelled(job)) return;

    let startedAt: number;
    try {
      startedAt = this.readClock();
    } catch (error) {
      this.finishFailure(
        job,
        this.normalizeError(error, "INVALID_CLOCK"),
        false,
        0,
      );
      return;
    }

    job.status = "running";
    job.attempts += 1;
    job.nextAttemptAtMs = undefined;
    job.cancelTimer = undefined;
    job.updatedAtMs = startedAt;
    this.rawMetrics.attempts += 1;
    this.emit({
      type: "attempt_started",
      key: job.key,
      pool: job.pool,
      asset: job.asset,
      attempt: job.attempts,
      atMs: startedAt,
    });

    try {
      const input = await this.loadAttemptInput(job);
      if (this.isCancelled(job)) return;

      const computedAtMs = this.readClock();
      const snapshot = decomposeApy(input, computedAtMs);
      if (!this.bindings.publish) {
        throw new ApyDecompositionError(
          "NO_PUBLISHER",
          "publish binding is required to publish snapshots",
        );
      }
      try {
        await this.bindings.publish(snapshot);
      } catch (error) {
        if (error instanceof ApyDecompositionError) throw error;
        throw new ApyDecompositionError(
          "PUBLISH_FAILED",
          `publish failed: ${errorMessage(error)}`,
          error,
        );
      }
      if (this.isCancelled(job)) return;

      const completedAt = this.readClock();
      job.status = "succeeded";
      job.snapshot = snapshot;
      job.lastErrorCode = undefined;
      job.lastErrorMessage = undefined;
      job.updatedAtMs = completedAt;
      this.rawMetrics.published += 1;
      this.emit({
        type: "published",
        key: job.key,
        pool: job.pool,
        asset: job.asset,
        attempt: job.attempts,
        atMs: completedAt,
        totalSupplyApyBps: snapshot.supply.totalApyBps,
        supplierInterestBps: snapshot.supply.supplierInterestBps,
        reserveShareBps: snapshot.supply.reserveShareBps,
        supplyIncentiveBps: snapshot.supply.supplyIncentiveBps,
        netBorrowCostBps: snapshot.borrow.netCostBps,
      });
      job.resolve(snapshot);
    } catch (error) {
      if (this.isCancelled(job)) return;
      const failure = this.normalizeError(error, "UNEXPECTED_FAILURE");
      const retryable = RETRYABLE_ERROR_CODES.has(failure.code);
      const willRetry = retryable && job.attempts < this.policy.maxAttempts;
      const failedAt = this.safeNow();
      job.updatedAtMs = failedAt;
      this.finishFailure(job, failure, willRetry, failedAt);
    }
  }

  private isCancelled(job: InternalJob): boolean {
    return job.status === "cancelled";
  }

  private async loadAttemptInput(
    job: InternalJob,
  ): Promise<ApyDecompositionInput> {
    if (job.target.input !== undefined) return job.target.input;
    if (!this.bindings.loadInput) {
      throw new ApyDecompositionError(
        "NO_INPUT_SOURCE",
        "loadInput binding is required when no input is pinned",
      );
    }
    let loaded: ApyDecompositionInput;
    try {
      loaded = await this.bindings.loadInput(job.pool, job.asset);
    } catch (error) {
      if (error instanceof ApyDecompositionError) throw error;
      throw new ApyDecompositionError(
        "LOAD_FAILED",
        `loadInput failed: ${errorMessage(error)}`,
        error,
      );
    }
    if (!loaded || typeof loaded !== "object") {
      throw new ApyDecompositionError(
        "INVALID_INPUT",
        "loadInput returned no input",
      );
    }
    if (loaded.pool !== job.pool || loaded.asset !== job.asset) {
      throw new ApyDecompositionError(
        "INVALID_INPUT",
        `loadInput returned ${String(loaded.pool)}/${String(loaded.asset)} for ${job.pool}/${job.asset}`,
      );
    }
    return loaded;
  }

  private finishFailure(
    job: InternalJob,
    failure: ApyDecompositionError,
    willRetry: boolean,
    atMs: number,
  ): void {
    job.lastErrorCode = failure.code;
    job.lastErrorMessage = failure.message;
    job.updatedAtMs = atMs;
    const retryable = RETRYABLE_ERROR_CODES.has(failure.code);

    this.emit({
      type: "attempt_failed",
      key: job.key,
      pool: job.pool,
      asset: job.asset,
      attempt: job.attempts,
      atMs,
      code: failure.code,
      message: failure.message,
      retryable,
      willRetry,
    });

    if (willRetry) {
      let delayMs: number;
      try {
        delayMs = computeRetryDelayMs(
          this.policy,
          job.attempts,
          this.bindings.random,
        );
      } catch (error) {
        this.finishTerminal(
          job,
          this.normalizeError(error, "INVALID_POLICY"),
          atMs,
          false,
        );
        return;
      }

      const schedule = this.bindings.schedule ?? defaultSchedule;
      job.status = "scheduled";
      job.nextAttemptAtMs = atMs + delayMs;
      this.rawMetrics.retriesScheduled += 1;
      this.emit({
        type: "retry_scheduled",
        key: job.key,
        pool: job.pool,
        asset: job.asset,
        attempt: job.attempts,
        atMs,
        delayMs,
        nextAttemptAtMs: job.nextAttemptAtMs,
        code: failure.code,
      });
      try {
        const cancelTimer = schedule(() => {
          if (job.status !== "scheduled") return;
          job.cancelTimer = undefined;
          void this.attempt(job);
        }, delayMs);
        job.cancelTimer = cancelTimer;
      } catch (error) {
        const scheduleError = new ApyDecompositionError(
          "RETRY_SCHEDULE_FAILED",
          `could not schedule retry: ${errorMessage(error)}`,
          error,
        );
        job.nextAttemptAtMs = undefined;
        this.emit({
          type: "attempt_failed",
          key: job.key,
          pool: job.pool,
          asset: job.asset,
          attempt: job.attempts,
          atMs,
          code: scheduleError.code,
          message: scheduleError.message,
          retryable: false,
          willRetry: false,
        });
        this.finishTerminal(job, scheduleError, atMs, false);
      }
      return;
    }

    this.finishTerminal(job, failure, atMs, retryable);
  }

  private finishTerminal(
    job: InternalJob,
    failure: ApyDecompositionError,
    atMs: number,
    exhausted: boolean,
  ): void {
    job.status = "failed";
    job.nextAttemptAtMs = undefined;
    job.cancelTimer = undefined;
    job.lastErrorCode = failure.code;
    job.lastErrorMessage = failure.message;
    job.updatedAtMs = atMs;

    if (exhausted) {
      this.rawMetrics.exhausted += 1;
      this.emit({
        type: "retry_exhausted",
        key: job.key,
        pool: job.pool,
        asset: job.asset,
        attempts: job.attempts,
        atMs,
        code: failure.code,
        message: failure.message,
      });
      job.reject(
        new ApyDecompositionError(
          "ATTEMPTS_EXHAUSTED",
          `APY decomposition for ${job.key} exhausted ${job.attempts} attempt(s): ${failure.message}`,
          failure,
        ),
      );
      return;
    }

    this.rawMetrics.failed += 1;
    job.reject(failure);
  }

  private pruneTerminalJobs(): void {
    while (this.jobs.size >= MAX_TRACKED_JOBS) {
      let removed = false;
      for (const [key, job] of this.jobs) {
        if (!isActiveStatus(job.status)) {
          this.jobs.delete(key);
          removed = true;
          break;
        }
      }
      if (!removed) break;
    }
  }

  private toView(job: InternalJob): ApyDecompositionJobView {
    return Object.freeze({
      key: job.key,
      pool: job.pool,
      asset: job.asset,
      status: job.status,
      attempts: job.attempts,
      ...(job.nextAttemptAtMs !== undefined
        ? { nextAttemptAtMs: job.nextAttemptAtMs }
        : {}),
      ...(job.lastErrorCode !== undefined
        ? { lastErrorCode: job.lastErrorCode }
        : {}),
      ...(job.lastErrorMessage !== undefined
        ? { lastErrorMessage: job.lastErrorMessage }
        : {}),
      ...(job.snapshot !== undefined ? { snapshot: job.snapshot } : {}),
      createdAtMs: job.createdAtMs,
      updatedAtMs: job.updatedAtMs,
    });
  }

  private readClock(): number {
    const nowMs = this.bindings.nowMs ?? Date.now;
    let value: number;
    try {
      value = nowMs();
    } catch (error) {
      throw new ApyDecompositionError(
        "INVALID_CLOCK",
        `nowMs threw: ${errorMessage(error)}`,
        error,
      );
    }
    if (!isNonNegativeSafeInteger(value)) {
      throw new ApyDecompositionError(
        "INVALID_CLOCK",
        "nowMs must return a non-negative safe integer",
      );
    }
    return value;
  }

  private safeNow(): number {
    try {
      return this.readClock();
    } catch {
      return 0;
    }
  }

  private normalizeError(
    error: unknown,
    fallbackCode: ApyDecompositionErrorCode,
  ): ApyDecompositionError {
    if (error instanceof ApyDecompositionError) return error;
    return new ApyDecompositionError(fallbackCode, errorMessage(error), error);
  }

  private emit(event: ApyDecompositionEvent): void {
    if (!this.bindings.onEvent) return;
    try {
      this.bindings.onEvent(event);
    } catch {
      // observability hooks are isolated from state transitions
    }
  }
}
