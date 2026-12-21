/**
 * Governance-facing binding for the APY decomposition service (#1905).
 *
 * This wrapper only enforces governance actor authorization and exposes the
 * service operations; decomposition, retry scheduling, deduplication and
 * cancellation remain in `contracts/admin/APY_decomposition`.
 */

import {
  ApyDecompositionError,
  ApyDecompositionService,
  normalizeApyDecompositionTarget,
  type ApyDecompositionBindings,
  type ApyDecompositionInput,
  type ApyDecompositionJobView,
  type ApyDecompositionMetrics,
  type ApyDecompositionSnapshot,
  type ApyDecompositionTarget,
  type ApyRetryPolicy,
} from "../admin/APY_decomposition/index";

export { ApyDecompositionError } from "../admin/APY_decomposition/index";

export type GovernanceApyDecompositionOperation =
  | "request_decomposition"
  | "request_batch"
  | "cancel"
  | "get_job"
  | "list_jobs"
  | "get_metrics";

export type GovernanceApyDecompositionEvent =
  | {
      readonly type: "requested";
      readonly actor: string;
      readonly pool: string;
      readonly asset: string;
      readonly atMs: number;
    }
  | {
      readonly type: "cancelled";
      readonly actor: string;
      readonly pool: string;
      readonly asset: string;
      readonly atMs: number;
    }
  | {
      readonly type: "rejected";
      readonly operation: GovernanceApyDecompositionOperation;
      readonly actor?: string;
      readonly pool?: string;
      readonly asset?: string;
      readonly atMs: number;
      readonly code: string;
      readonly message: string;
    };

export interface GovernanceApyDecompositionOptions {
  readonly service: ApyDecompositionService;
  /** Explicit allow-list of governance actors; empty/omitted denies all. */
  readonly governanceActors?: readonly string[];
  /** Optional predicate; when supplied it is authoritative over the allow-list. */
  readonly isGovernanceActor?: (actor: string) => boolean;
  readonly nowMs?: () => number;
  readonly onEvent?: (event: GovernanceApyDecompositionEvent) => void;
}

export interface CreateGovernanceApyDecompositionOptions {
  readonly service?: ApyDecompositionService;
  readonly policy?: Partial<ApyRetryPolicy>;
  readonly bindings?: ApyDecompositionBindings;
  readonly governanceActors?: readonly string[];
  readonly isGovernanceActor?: (actor: string) => boolean;
  readonly nowMs?: () => number;
  readonly onEvent?: (event: GovernanceApyDecompositionEvent) => void;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class GovernanceApyDecompositionController {
  private readonly service: ApyDecompositionService;
  private readonly isGovernanceActor: (actor: string) => boolean;
  private readonly nowMs: () => number;
  private readonly onEvent?: (event: GovernanceApyDecompositionEvent) => void;

  constructor(options: GovernanceApyDecompositionOptions) {
    if (!options || typeof options !== "object" || !options.service) {
      throw new ApyDecompositionError(
        "INVALID_INPUT",
        "governance controller requires an ApyDecompositionService",
      );
    }
    for (const method of [
      "enqueue",
      "cancel",
      "getJob",
      "listJobs",
      "getMetrics",
    ] as const) {
      if (typeof options.service[method] !== "function") {
        throw new ApyDecompositionError(
          "INVALID_INPUT",
          `governance service must implement ${method}`,
        );
      }
    }
    if (options.nowMs !== undefined && typeof options.nowMs !== "function") {
      throw new ApyDecompositionError(
        "INVALID_INPUT",
        "nowMs must be a function",
      );
    }
    if (
      options.onEvent !== undefined &&
      typeof options.onEvent !== "function"
    ) {
      throw new ApyDecompositionError(
        "INVALID_INPUT",
        "onEvent must be a function",
      );
    }

    const actors = new Set<string>();
    for (const actor of options.governanceActors ?? []) {
      if (typeof actor === "string" && actor.trim().length > 0)
        actors.add(actor.trim());
    }
    this.service = options.service;
    this.nowMs = options.nowMs ?? Date.now;
    this.onEvent = options.onEvent;
    this.isGovernanceActor = options.isGovernanceActor
      ? (actor: string) => {
          try {
            return options.isGovernanceActor!(actor) === true;
          } catch {
            return false;
          }
        }
      : (actor: string) => actors.has(actor);
  }

  async requestDecomposition(
    actor: string,
    pool: string,
    asset: string,
    input?: ApyDecompositionInput,
  ): Promise<ApyDecompositionSnapshot> {
    this.authorize(actor, "request_decomposition", pool, asset);
    const target: ApyDecompositionTarget = {
      pool,
      asset,
      ...(input !== undefined ? { input } : {}),
    };
    try {
      const result = this.service.enqueue(target);
      this.emit({
        type: "requested",
        actor,
        pool,
        asset,
        atMs: this.safeNow(),
      });
      return await result;
    } catch (error) {
      this.emitRejected(actor, "request_decomposition", pool, asset, error);
      throw error;
    }
  }

  async requestBatch(
    actor: string,
    targets: readonly ApyDecompositionTarget[],
  ): Promise<readonly ApyDecompositionSnapshot[]> {
    this.authorize(actor, "request_batch");
    if (!Array.isArray(targets)) {
      const error = new ApyDecompositionError(
        "INVALID_INPUT",
        "targets must be an array",
      );
      this.emitRejected(actor, "request_batch", undefined, undefined, error);
      throw error;
    }

    try {
      const normalizedTargets = targets.map((target) =>
        normalizeApyDecompositionTarget(target),
      );
      const promises = normalizedTargets.map((target) => {
        const pending = this.service.enqueue(target);
        this.emit({
          type: "requested",
          actor,
          pool: target.pool,
          asset: target.asset,
          atMs: this.safeNow(),
        });
        return pending;
      });
      return Object.freeze(await Promise.all(promises));
    } catch (error) {
      this.emitRejected(actor, "request_batch", undefined, undefined, error);
      throw error;
    }
  }

  cancel(actor: string, pool: string, asset: string): boolean {
    this.authorize(actor, "cancel", pool, asset);
    try {
      const cancelled = this.service.cancel(pool, asset);
      if (cancelled) {
        this.emit({
          type: "cancelled",
          actor,
          pool,
          asset,
          atMs: this.safeNow(),
        });
      }
      return cancelled;
    } catch (error) {
      this.emitRejected(actor, "cancel", pool, asset, error);
      throw error;
    }
  }

  getJob(
    actor: string,
    pool: string,
    asset: string,
  ): ApyDecompositionJobView | undefined {
    this.authorize(actor, "get_job", pool, asset);
    try {
      return this.service.getJob(pool, asset);
    } catch (error) {
      this.emitRejected(actor, "get_job", pool, asset, error);
      throw error;
    }
  }

  listJobs(actor: string): readonly ApyDecompositionJobView[] {
    this.authorize(actor, "list_jobs");
    return this.service.listJobs();
  }

  getMetrics(actor: string): ApyDecompositionMetrics {
    this.authorize(actor, "get_metrics");
    return this.service.getMetrics();
  }

  getService(): ApyDecompositionService {
    return this.service;
  }

  private authorize(
    actor: string,
    operation: GovernanceApyDecompositionOperation,
    pool?: string,
    asset?: string,
  ): void {
    let allowed = false;
    if (typeof actor === "string" && actor.trim().length > 0) {
      try {
        allowed = this.isGovernanceActor(actor) === true;
      } catch {
        allowed = false;
      }
    }
    if (allowed) return;

    const error = new ApyDecompositionError(
      "UNAUTHORIZED",
      `${operation} requires an authorised governance actor`,
    );
    this.emitRejected(
      typeof actor === "string" ? actor : undefined,
      operation,
      pool,
      asset,
      error,
    );
    throw error;
  }

  private safeNow(): number {
    try {
      const value = this.nowMs();
      if (
        typeof value === "number" &&
        Number.isSafeInteger(value) &&
        value >= 0
      )
        return value;
    } catch {
      // fall through to deterministic zero timestamp
    }
    return 0;
  }

  private emitRejected(
    actor: string | undefined,
    operation: GovernanceApyDecompositionOperation,
    pool: string | undefined,
    asset: string | undefined,
    error: unknown,
  ): void {
    const code =
      error instanceof ApyDecompositionError
        ? error.code
        : "UNEXPECTED_FAILURE";
    this.emit({
      type: "rejected",
      operation,
      ...(actor !== undefined ? { actor } : {}),
      ...(pool !== undefined ? { pool } : {}),
      ...(asset !== undefined ? { asset } : {}),
      atMs: this.safeNow(),
      code,
      message: messageOf(error),
    });
  }

  private emit(event: GovernanceApyDecompositionEvent): void {
    if (!this.onEvent) return;
    try {
      this.onEvent(event);
    } catch {
      // observability hooks are isolated
    }
  }
}

export function createGovernanceApyDecomposition(
  options: CreateGovernanceApyDecompositionOptions = {},
): GovernanceApyDecompositionController {
  if (!options || typeof options !== "object") {
    throw new ApyDecompositionError(
      "INVALID_INPUT",
      "options must be an object",
    );
  }
  const service =
    options.service ??
    new ApyDecompositionService(options.policy, options.bindings);
  return new GovernanceApyDecompositionController({
    service,
    governanceActors: options.governanceActors,
    isGovernanceActor: options.isGovernanceActor,
    nowMs: options.nowMs,
    onEvent: options.onEvent,
  });
}

export type { ApyDecompositionEvent } from "../admin/APY_decomposition/index";
