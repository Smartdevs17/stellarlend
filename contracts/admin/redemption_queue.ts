/**
 * Admin controls for the idempotent rate-model redemption queue (issue #1904).
 */
import {
  RedemptionQueue, RedemptionQueueError,
  type EnqueueRedemptionInput, type RedemptionDelivery, type RedemptionQueueEvent,
  type RedemptionQueueMetrics, type RedemptionQueueStore, type RedemptionRecord,
} from '../rate_model/redemption_queue/index';

export { RedemptionQueueError };
const OPERATOR_ID = /^[A-Za-z0-9:_.-]{1,128}$/;

export interface AdminRedemptionQueueOptions {
  readonly operators: readonly string[];
  readonly store?: RedemptionQueueStore;
  readonly onEvent?: (event: AdminRedemptionQueueEvent) => void;
}
export type AdminRedemptionQueueEvent = RedemptionQueueEvent
  | { readonly type: 'admin_action'; readonly action: 'enqueue' | 'deliver' | 'get' | 'list' | 'metrics'; readonly actor: string; readonly redemptionId?: string };

export class AdminRedemptionQueueController {
  private readonly operators: ReadonlySet<string>;
  private readonly queue: RedemptionQueue;
  private readonly onEvent?: (event: AdminRedemptionQueueEvent) => void;

  constructor(options: AdminRedemptionQueueOptions) {
    if (!options || !Array.isArray(options.operators) || options.operators.length === 0) {
      throw new RedemptionQueueError('INVALID_INPUT', 'at least one admin operator must be configured');
    }
    const operators = new Set<string>();
    for (const operator of options.operators) {
      if (typeof operator !== 'string' || !OPERATOR_ID.test(operator)) {
        throw new RedemptionQueueError('INVALID_INPUT', 'admin operator identifiers must be valid');
      }
      operators.add(operator);
    }
    this.operators = operators;
    this.onEvent = options.onEvent;
    this.queue = new RedemptionQueue({ store: options.store, onEvent: (event) => this.emit(event) });
  }

  getMetrics(actor: string): RedemptionQueueMetrics {
    this.authorize(actor);
    const metrics = this.queue.metrics;
    this.emit({ type: 'admin_action', action: 'metrics', actor });
    return metrics;
  }

  async enqueue(actor: string, input: EnqueueRedemptionInput): Promise<RedemptionRecord> {
    this.authorize(actor);
    const record = await this.queue.enqueue(input);
    this.emit({ type: 'admin_action', action: 'enqueue', actor, redemptionId: record.id });
    return record;
  }
  async deliver(actor: string, id: string, nowSeconds: number, adapter: RedemptionDelivery): Promise<RedemptionRecord> {
    this.authorize(actor);
    this.emit({ type: 'admin_action', action: 'deliver', actor, redemptionId: id });
    return this.queue.deliver(id, nowSeconds, adapter);
  }
  async get(actor: string, id: string): Promise<RedemptionRecord | undefined> {
    this.authorize(actor);
    const record = await this.queue.get(id);
    this.emit({ type: 'admin_action', action: 'get', actor, redemptionId: id });
    return record;
  }
  async list(actor: string): Promise<readonly RedemptionRecord[]> {
    this.authorize(actor);
    const records = await this.queue.list();
    this.emit({ type: 'admin_action', action: 'list', actor });
    return records;
  }

  private authorize(actor: string): void {
    if (typeof actor !== 'string' || !this.operators.has(actor)) {
      throw new RedemptionQueueError('UNAUTHORIZED', 'actor is not an authorised redemption queue operator');
    }
  }
  private emit(event: AdminRedemptionQueueEvent): void {
    try { this.onEvent?.(event); } catch { /* Audit sinks must not change queue outcomes. */ }
  }
}
