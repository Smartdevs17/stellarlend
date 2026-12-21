import {
  RedemptionQueueError,
  RedemptionQueueService,
  type RedemptionItem,
  type RedemptionQueueEvent,
} from '../rate_model/redemption_queue/index';

export type RedemptionAdminOperation = 'deliver' | 'retry' | 'cancel' | 'get' | 'list' | 'get_metrics';

export type RedemptionAdminEvent =
  | { readonly type: 'admin_action'; readonly actor: string; readonly operation: RedemptionAdminOperation; readonly redemptionId?: string; readonly atMs: number }
  | { readonly type: 'admin_rejected'; readonly actor?: string; readonly operation: RedemptionAdminOperation; readonly redemptionId?: string; readonly atMs: number; readonly code: string; readonly message: string };

export interface RedemptionAdminOptions {
  readonly service: RedemptionQueueService;
  readonly admins?: readonly string[];
  /** When supplied, this predicate is authoritative over the admins allow-list. */
  readonly isAdmin?: (actor: string) => boolean;
  readonly nowMs?: () => number;
  readonly onEvent?: (event: RedemptionAdminEvent) => void;
}

export interface CreateRedemptionAdminOptions extends Omit<RedemptionAdminOptions, 'service'> {
  readonly service?: RedemptionQueueService;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Privileged operations over the shared redemption queue state machine. */
export class RedemptionQueueAdminController {
  private readonly service: RedemptionQueueService;
  private readonly allowedAdmins: ReadonlySet<string>;
  private readonly isAdminPredicate?: (actor: string) => boolean;
  private readonly nowMs: () => number;
  private readonly onEvent?: (event: RedemptionAdminEvent) => void;

  constructor(options: RedemptionAdminOptions) {
    if (!options || typeof options !== 'object' || !(options.service instanceof RedemptionQueueService)) {
      throw new RedemptionQueueError('INVALID_REQUEST', 'admin controller requires a RedemptionQueueService');
    }
    if (options.isAdmin !== undefined && typeof options.isAdmin !== 'function') {
      throw new RedemptionQueueError('INVALID_REQUEST', 'isAdmin must be a function');
    }
    if (options.nowMs !== undefined && typeof options.nowMs !== 'function') {
      throw new RedemptionQueueError('INVALID_REQUEST', 'nowMs must be a function');
    }
    if (options.onEvent !== undefined && typeof options.onEvent !== 'function') {
      throw new RedemptionQueueError('INVALID_REQUEST', 'onEvent must be a function');
    }
    this.service = options.service;
    this.allowedAdmins = new Set((options.admins ?? []).filter((value) => typeof value === 'string' && value.trim().length > 0).map((value) => value.trim()));
    this.isAdminPredicate = options.isAdmin;
    this.nowMs = options.nowMs ?? Date.now;
    this.onEvent = options.onEvent;
  }

  async deliver(actor: string, redemptionId: string): Promise<RedemptionItem> {
    this.authorize(actor, 'deliver', redemptionId);
    try {
      const result = await this.service.deliver(redemptionId);
      this.emitAction(actor, 'deliver', redemptionId);
      return result;
    } catch (error) {
      this.emitRejected(actor, 'deliver', redemptionId, error);
      throw error;
    }
  }

  async retry(actor: string, redemptionId: string): Promise<RedemptionItem> {
    this.authorize(actor, 'retry', redemptionId);
    try {
      const result = await this.service.retry(redemptionId);
      this.emitAction(actor, 'retry', redemptionId);
      return result;
    } catch (error) {
      this.emitRejected(actor, 'retry', redemptionId, error);
      throw error;
    }
  }

  cancel(actor: string, redemptionId: string): boolean {
    this.authorize(actor, 'cancel', redemptionId);
    try {
      const result = this.service.cancel(redemptionId);
      this.emitAction(actor, 'cancel', redemptionId);
      return result;
    } catch (error) {
      this.emitRejected(actor, 'cancel', redemptionId, error);
      throw error;
    }
  }

  get(actor: string, redemptionId: string): RedemptionItem | undefined {
    this.authorize(actor, 'get', redemptionId);
    return this.service.get(redemptionId);
  }

  list(actor: string, userAddress?: string): readonly RedemptionItem[] {
    this.authorize(actor, 'list');
    return this.service.list(userAddress);
  }

  getMetrics(actor: string): Readonly<Record<RedemptionItem['status'], number>> {
    this.authorize(actor, 'get_metrics');
    return this.service.getMetrics();
  }

  getService(): RedemptionQueueService {
    return this.service;
  }

  private authorize(actor: string, operation: RedemptionAdminOperation, redemptionId?: string): void {
    let allowed = false;
    if (typeof actor === 'string' && actor.trim().length > 0) {
      try {
        allowed = this.isAdminPredicate
          ? this.isAdminPredicate(actor) === true
          : this.allowedAdmins.has(actor.trim());
      } catch {
        allowed = false;
      }
    }
    if (allowed) return;
    const error = new RedemptionQueueError('UNAUTHORIZED', `${operation} requires an authorised administrator`);
    this.emitRejected(typeof actor === 'string' ? actor : undefined, operation, redemptionId, error);
    throw error;
  }

  private emitAction(actor: string, operation: RedemptionAdminOperation, redemptionId?: string): void {
    this.emit({
      type: 'admin_action',
      actor,
      operation,
      ...(redemptionId !== undefined ? { redemptionId } : {}),
      atMs: this.safeNow(),
    });
  }

  private emitRejected(actor: string | undefined, operation: RedemptionAdminOperation, redemptionId: string | undefined, error: unknown): void {
    this.emit({
      type: 'admin_rejected',
      ...(actor !== undefined ? { actor } : {}),
      operation,
      ...(redemptionId !== undefined ? { redemptionId } : {}),
      atMs: this.safeNow(),
      code: error instanceof RedemptionQueueError ? error.code : 'UNEXPECTED_FAILURE',
      message: errorMessage(error),
    });
  }

  private safeNow(): number {
    try {
      const value = this.nowMs();
      return Number.isSafeInteger(value) && value >= 0 ? value : 0;
    } catch {
      return 0;
    }
  }

  private emit(event: RedemptionAdminEvent): void {
    try { this.onEvent?.(Object.freeze(event)); } catch { /* observers are best-effort */ }
  }
}

export function createRedemptionQueueAdmin(options: CreateRedemptionAdminOptions): RedemptionQueueAdminController {
  const service = options.service ?? new RedemptionQueueService();
  return new RedemptionQueueAdminController({ ...options, service });
}
