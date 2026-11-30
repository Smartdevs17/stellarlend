/**
 * backend/src/services/eventStream.ts
 *
 * Bounded, push-based contract & domain event streaming service.
 *
 * Replaces multi-second REST polling and unbounded full-snapshot WebSocket
 * broadcasts with indexed push delivery that bounds:
 *   1. CPU: topic-indexed subscriber routing + once-per-event frame serialization
 *      + pre-compiled O(1) filter sets + bounded subscriber/filter cardinality.
 *   2. Memory: fixed-capacity replay ring buffer, bounded O(1) per-subscriber
 *      coalescing queues, bounded deduplication window, and configurable
 *      backpressure policies (drop_oldest | drop_newest | disconnect).
 *   3. Round-trips & tail-latency: sub-millisecond push delivery, optional
 *      micro-batch coalescing with critical-event priority bypass, monotonic
 *      sequence cursors (`seq`) for delta replay on reconnect, and idle-only
 *      heartbeats with stale-consumer eviction.
 */

import type { IncomingMessage, ServerResponse } from 'http';
import { systemClock, type Clock } from '../lib/clock';

export type StreamSeverity = 'info' | 'warning' | 'critical';
export type BackpressurePolicy = 'drop_oldest' | 'drop_newest' | 'disconnect';
export type StreamErrorCode =
  | 'INVALID_EVENT'
  | 'INVALID_FILTER'
  | 'INVALID_CURSOR'
  | 'MAX_SUBSCRIBERS_EXCEEDED'
  | 'STREAM_CLOSED'
  | 'SLOW_CONSUMER';

export class EventStreamError extends Error {
  readonly code: StreamErrorCode;
  readonly httpStatus: number;
  readonly details: Record<string, unknown>;

  constructor(
    code: StreamErrorCode,
    message: string,
    httpStatus = 400,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'EventStreamError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

export interface StreamEvent<TPayload = Record<string, unknown>> {
  id: string;
  type: string;
  contract?: string;
  ledger?: number;
  timestamp: number;
  module?: string;
  action?: string;
  asset?: string | null;
  actor?: string;
  accounts?: string[];
  severity?: StreamSeverity;
  traceId?: string;
  /** Optional coalescing key (e.g. `position:GABC:XLM`) to collapse stale queued updates. */
  coalesceKey?: string;
  payload: TPayload;
}

export interface StreamSequencedEvent<TPayload = Record<string, unknown>> {
  seq: number;
  emittedAt: number;
  event: StreamEvent<TPayload>;
  /** Internal shared cache for single-event serialization across subscribers. */
  readonly _cache?: FrameSerializationCache;
}

export type StreamServerFrame<TPayload = Record<string, unknown>> =
  | {
      kind: 'event';
      seq: number;
      emittedAt: number;
      event: StreamEvent<TPayload>;
    }
  | {
      kind: 'batch';
      seq: number;
      emittedAt: number;
      events: Array<{ seq: number; emittedAt: number; event: StreamEvent<TPayload> }>;
    }
  | {
      kind: 'heartbeat';
      seq: number;
      emittedAt: number;
    }
  | {
      kind: 'resync_required';
      requestedAfterSeq: number;
      oldestAvailableSeq: number;
      latestSeq: number;
      reason: 'cursor_evicted' | 'cursor_ahead';
      emittedAt: number;
    }
  | {
      kind: 'error';
      code: string;
      message: string;
      retryable: boolean;
      emittedAt: number;
    };

export interface StreamFilter {
  types?: readonly string[];
  contracts?: readonly string[];
  accounts?: readonly string[];
  assets?: readonly string[];
  modules?: readonly string[];
  actions?: readonly string[];
  severities?: readonly StreamSeverity[];
  minLedger?: number;
}

export interface FrameSerializationCache {
  getJson(): string;
  getSse(): string;
}

export interface StreamSubscriberSink {
  /**
   * Deliver a frame to the subscriber transport.
   * Return `false` to signal downstream backpressure until `notifyDrain()` is called.
   */
  write(
    frame: StreamServerFrame,
    serialized: FrameSerializationCache,
  ): boolean | void | Promise<boolean | void>;
  close?(reason?: string): void | Promise<void>;
}

export interface SubscribeOptions {
  id?: string;
  filter?: StreamFilter;
  afterSeq?: number | null;
  maxQueueSize?: number;
  backpressurePolicy?: BackpressurePolicy;
  coalesceByKey?: boolean;
  coalesceWindowMs?: number;
  maxBatchSize?: number;
  traceId?: string;
}

export interface StreamSubscription {
  readonly id: string;
  readonly closed: boolean;
  notifyDrain(): void;
  flush(): Promise<void>;
  unsubscribe(reason?: string): void;
  queueDepth(): number;
}

export interface EventStreamLogger {
  debug?(event: string, fields?: Readonly<Record<string, unknown>>): void;
  info(event: string, fields?: Readonly<Record<string, unknown>>): void;
  warn(event: string, fields?: Readonly<Record<string, unknown>>): void;
  error(event: string, fields?: Readonly<Record<string, unknown>>): void;
}

export interface EventStreamMetrics {
  increment(name: string, value?: number, labels?: Readonly<Record<string, string>>): void;
  gauge?(name: string, value: number, labels?: Readonly<Record<string, string>>): void;
  observe?(name: string, value: number, labels?: Readonly<Record<string, string>>): void;
}

export interface EventStreamSpan {
  end?(status?: 'ok' | 'error', errorMessage?: string): void;
}

export interface EventStreamTracer {
  startSpan(
    name: string,
    attributes?: Readonly<Record<string, string | number | boolean | undefined>>,
  ): EventStreamSpan;
}

export interface EventStreamOptions {
  clock?: Clock;
  logger?: EventStreamLogger;
  metrics?: EventStreamMetrics;
  tracer?: EventStreamTracer;
  /** Fixed capacity of the in-memory delta replay ring buffer (default 1024). */
  replayBufferSize?: number;
  /** Maximum number of simultaneous active subscribers (default 1000). */
  maxSubscribers?: number;
  /** Default per-subscriber bounded queue capacity (default 256). */
  defaultMaxQueueSize?: number;
  /** Default slow-consumer backpressure policy (default 'drop_oldest'). */
  defaultBackpressurePolicy?: BackpressurePolicy;
  /** Micro-batch coalescing window in ms; 0 = immediate push (default 0). */
  coalesceWindowMs?: number;
  /** Maximum events coalesced into a single batch frame (default 32). */
  maxBatchSize?: number;
  /** Bypass coalesce window immediately for critical/priority events (default true). */
  flushPriorityImmediately?: boolean;
  /** Event types treated as high-priority for immediate flush. */
  priorityTypes?: readonly string[];
  /** Deduplication ring window size; 0 disables dedupe (default 4096). */
  dedupeWindowSize?: number;
  /** Idle heartbeat interval in ms; 0 disables background timer (default 15000). */
  heartbeatIntervalMs?: number;
  /** Disconnect subscribers stalled in backpressure longer than this ms; 0 disables (default 30000). */
  staleBackpressureTimeoutMs?: number;
  /** Max entries allowed per filter array (default 100). */
  maxFilterValues?: number;
  /** Max events replayed synchronously on reconnect (default 1024). */
  maxReplayEvents?: number;
  /** Bounded sample count for latency percentiles (default 256). */
  latencyWindowSize?: number;
  /** Enable per-key coalescing in subscriber queues by default (default true). */
  defaultCoalesceByKey?: boolean;
}

export interface PublishOutcome {
  accepted: boolean;
  deduplicated: boolean;
  seq: number | null;
  matchedSubscribers: number;
  enqueuedSubscribers: number;
}

export interface LatencyStats {
  samples: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

export interface EventStreamStats {
  closed: boolean;
  latestSeq: number;
  oldestAvailableSeq: number;
  replayBufferUsage: number;
  replayBufferCapacity: number;
  activeSubscribers: number;
  maxSubscribers: number;
  eventsPublishedTotal: number;
  eventsDeduplicatedTotal: number;
  eventsDeliveredTotal: number;
  eventsDroppedTotal: number;
  eventsCoalescedTotal: number;
  batchesFlushedTotal: number;
  heartbeatsSentTotal: number;
  replaysTotal: number;
  replayEventsTotal: number;
  replayGapsTotal: number;
  subscribersTotal: number;
  subscribersRejectedTotal: number;
  slowConsumersDisconnectedTotal: number;
  transportErrorsTotal: number;
  dispatchLatencyMs: LatencyStats;
}

/** Structural match for `DomainEvent` in `api/src/events/types.ts`. */
export interface DomainEventLike {
  id: string;
  name: string;
  occurredAt: number;
  ledger?: number;
  contract?: string;
  sourceType?: string;
  source?: {
    accounts?: string[];
    actor?: string;
    module?: string;
    action?: string;
    asset?: string;
  };
  payload: Record<string, unknown>;
}

export interface SubscribableEventBus {
  subscribeAll(handler: (event: DomainEventLike) => void | Promise<void>): {
    unsubscribe(): void;
  };
}

/** Structural match for `DecodedCompactEvent` in `backend/src/services/eventDecoder.ts`. */
export interface CompactDecodedEventLike {
  schema_version: number;
  topic: string;
  module: 'pool' | 'risk' | 'liquidation';
  action: string;
  severity: StreamSeverity;
  actor: string;
  asset: string | null;
  counterparty: string | null;
  trace_id: string;
  timestamp: number;
  amount: string;
  health_factor_bps: string | null;
  payload: Record<string, string>;
}

const DEFAULT_PRIORITY_TYPES: readonly string[] = [
  'liquidation.liquidate',
  'risk.risk_alert',
  'protocol.pause_state_changed',
  'liq_execute',
  'risk_alert',
];

const noopLogger: EventStreamLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

const noopMetrics: EventStreamMetrics = {
  increment: () => undefined,
  gauge: () => undefined,
  observe: () => undefined,
};

// ── Bounded Ring Data Structures ──────────────────────────────────────────────

class LatencyRing {
  private readonly buffer: number[];
  private head = 0;
  private count = 0;

  constructor(private readonly capacity: number) {
    this.buffer = new Array<number>(capacity);
  }

  record(ms: number): void {
    if (this.capacity === 0 || !Number.isFinite(ms) || ms < 0) return;
    const index = (this.head + this.count) % this.capacity;
    this.buffer[index] = ms;
    if (this.count < this.capacity) {
      this.count += 1;
    } else {
      this.head = (this.head + 1) % this.capacity;
    }
  }

  stats(): LatencyStats {
    if (this.count === 0) {
      return { samples: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
    }
    const sorted = new Array<number>(this.count);
    for (let i = 0; i < this.count; i += 1) {
      sorted[i] = this.buffer[(this.head + i) % this.capacity]!;
    }
    sorted.sort((a, b) => a - b);
    const pick = (q: number) =>
      sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))] ?? 0;
    return {
      samples: sorted.length,
      p50Ms: pick(0.5),
      p95Ms: pick(0.95),
      p99Ms: pick(0.99),
      maxMs: sorted[sorted.length - 1] ?? 0,
    };
  }
}

class DedupeRing {
  private readonly set = new Set<string>();
  private readonly ring: Array<string | undefined>;
  private head = 0;
  private count = 0;

  constructor(private readonly capacity: number) {
    this.ring = new Array<string | undefined>(capacity);
  }

  hasOrAdd(key: string): boolean {
    if (this.capacity === 0) return false;
    if (this.set.has(key)) return true;

    if (this.count < this.capacity) {
      const tail = (this.head + this.count) % this.capacity;
      this.ring[tail] = key;
      this.count += 1;
    } else {
      const evicted = this.ring[this.head];
      if (evicted !== undefined) this.set.delete(evicted);
      this.ring[this.head] = key;
      this.head = (this.head + 1) % this.capacity;
    }
    this.set.add(key);
    return false;
  }

  clear(): void {
    this.set.clear();
    this.ring.fill(undefined);
    this.head = 0;
    this.count = 0;
  }
}

class ReplayRingBuffer {
  private readonly buffer: Array<StreamSequencedEvent | undefined>;
  private head = 0;
  private count = 0;

  constructor(readonly capacity: number) {
    this.buffer = new Array<StreamSequencedEvent | undefined>(capacity);
  }

  get size(): number {
    return this.count;
  }

  push(item: StreamSequencedEvent): void {
    if (this.capacity === 0) return;
    if (this.count < this.capacity) {
      const tail = (this.head + this.count) % this.capacity;
      this.buffer[tail] = item;
      this.count += 1;
    } else {
      this.buffer[this.head] = item;
      this.head = (this.head + 1) % this.capacity;
    }
  }

  oldestSeq(currentSeq: number): number {
    if (this.count === 0) return currentSeq + 1;
    return this.buffer[this.head]!.seq;
  }

  /**
   * Collect items with `seq > afterSeq` matching `predicate`.
   * Uses O(1) index arithmetic rather than scanning evicted slots.
   */
  collectAfter(
    afterSeq: number,
    predicate: (event: StreamEvent) => boolean,
    maxItems: number,
  ): StreamSequencedEvent[] {
    if (this.count === 0 || maxItems <= 0) return [];
    const firstSeq = this.buffer[this.head]!.seq;
    const startOffset = Math.max(0, afterSeq + 1 - firstSeq);
    const out: StreamSequencedEvent[] = [];
    for (let i = startOffset; i < this.count && out.length < maxItems; i += 1) {
      const entry = this.buffer[(this.head + i) % this.capacity]!;
      if (predicate(entry.event)) {
        out.push(entry);
      }
    }
    return out;
  }

  clear(): void {
    this.buffer.fill(undefined);
    this.head = 0;
    this.count = 0;
  }
}

type EnqueueOutcome = 'enqueued' | 'coalesced' | 'full';

class CoalescingRingQueue<T> {
  private readonly slots: Array<T | undefined>;
  private readonly keySlots = new Map<string, number>();
  private head = 0;
  private count = 0;

  constructor(
    readonly capacity: number,
    private readonly getKey: (item: T) => string | undefined,
  ) {
    this.slots = new Array<T | undefined>(capacity);
  }

  get size(): number {
    return this.count;
  }

  enqueue(item: T, coalesce: boolean): EnqueueOutcome {
    const key = coalesce ? this.getKey(item) : undefined;
    if (key !== undefined) {
      const existingSlot = this.keySlots.get(key);
      if (existingSlot !== undefined) {
        this.slots[existingSlot] = item;
        return 'coalesced';
      }
    }

    if (this.count >= this.capacity) {
      return 'full';
    }

    const tail = (this.head + this.count) % this.capacity;
    this.slots[tail] = item;
    if (key !== undefined) {
      this.keySlots.set(key, tail);
    }
    this.count += 1;
    return 'enqueued';
  }

  dequeue(): T | undefined {
    if (this.count === 0) return undefined;
    const item = this.slots[this.head]!;
    const key = this.getKey(item);
    if (key !== undefined && this.keySlots.get(key) === this.head) {
      this.keySlots.delete(key);
    }
    this.slots[this.head] = undefined;
    this.head = (this.head + 1) % this.capacity;
    this.count -= 1;
    return item;
  }

  drainBatch(maxBatchSize: number): T[] {
    const n = Math.min(maxBatchSize, this.count);
    const out = new Array<T>(n);
    for (let i = 0; i < n; i += 1) {
      out[i] = this.dequeue()!;
    }
    return out;
  }

  clear(): void {
    this.slots.fill(undefined);
    this.keySlots.clear();
    this.head = 0;
    this.count = 0;
  }
}

// ── Serialization & SSE Helpers ───────────────────────────────────────────────

export function formatSseFrame(frame: StreamServerFrame): string {
  const json = JSON.stringify(frame);
  switch (frame.kind) {
    case 'event':
    case 'batch':
    case 'heartbeat':
      return `id: ${frame.seq}\nevent: ${frame.kind}\ndata: ${json}\n\n`;
    case 'resync_required':
    case 'error':
      return `event: ${frame.kind}\ndata: ${json}\n\n`;
  }
}

export function createFrameSerializationCache(frame: StreamServerFrame): FrameSerializationCache {
  let jsonCache: string | null = null;
  let sseCache: string | null = null;
  return {
    getJson(): string {
      if (jsonCache === null) {
        jsonCache = JSON.stringify(frame);
      }
      return jsonCache;
    },
    getSse(): string {
      if (sseCache === null) {
        if (jsonCache === null) jsonCache = JSON.stringify(frame);
        switch (frame.kind) {
          case 'event':
          case 'batch':
          case 'heartbeat':
            sseCache = `id: ${frame.seq}\nevent: ${frame.kind}\ndata: ${jsonCache}\n\n`;
            break;
          case 'resync_required':
          case 'error':
            sseCache = `event: ${frame.kind}\ndata: ${jsonCache}\n\n`;
            break;
        }
      }
      return sseCache;
    },
  };
}

// ── Converters from Existing Repo Event Shapes ────────────────────────────────

export function domainEventToStreamEvent(domainEvent: DomainEventLike): StreamEvent {
  const payload = domainEvent.payload ?? {};
  const src = domainEvent.source;
  const asset =
    src?.asset ?? (typeof payload.asset === 'string' ? payload.asset : null);
  const actor =
    src?.actor ?? (typeof payload.actor === 'string' ? payload.actor : undefined);
  const severity: StreamSeverity =
    domainEvent.name === 'liquidation.liquidate' ||
    domainEvent.name === 'protocol.pause_state_changed'
      ? 'critical'
      : domainEvent.name === 'risk.params_updated'
        ? 'warning'
        : 'info';

  return {
    id: domainEvent.id,
    type: domainEvent.name,
    contract: domainEvent.contract,
    ledger: domainEvent.ledger,
    timestamp: domainEvent.occurredAt,
    module: src?.module ?? (typeof payload.module === 'string' ? payload.module : undefined),
    action: src?.action ?? (typeof payload.action === 'string' ? payload.action : undefined),
    asset,
    actor,
    accounts: src?.accounts,
    severity,
    traceId: typeof payload.traceId === 'string' ? payload.traceId : domainEvent.id,
    payload,
  };
}

export function compactEventToStreamEvent(
  decoded: CompactDecodedEventLike,
  meta: { id?: string; contract?: string; ledger?: number } = {},
): StreamEvent {
  const accounts = [decoded.actor];
  if (decoded.counterparty) accounts.push(decoded.counterparty);

  return {
    id: meta.id ?? `${decoded.trace_id}:${decoded.topic}:${decoded.timestamp}`,
    type: decoded.topic,
    contract: meta.contract,
    ledger: meta.ledger,
    // Compact events store Unix seconds; normalize to milliseconds.
    timestamp: decoded.timestamp < 10_000_000_000 ? decoded.timestamp * 1000 : decoded.timestamp,
    module: decoded.module,
    action: decoded.action,
    asset: decoded.asset,
    actor: decoded.actor,
    accounts,
    severity: decoded.severity,
    traceId: decoded.trace_id,
    payload: {
      ...decoded.payload,
      amount: decoded.amount,
      healthFactorBps: decoded.health_factor_bps,
      counterparty: decoded.counterparty,
      schemaVersion: decoded.schema_version,
    },
  };
}

// ── Filter Compilation ────────────────────────────────────────────────────────

interface CompiledFilter {
  types?: Set<string>;
  contracts?: Set<string>;
  accounts?: Set<string>;
  assets?: Set<string>;
  modules?: Set<string>;
  actions?: Set<string>;
  severities?: Set<StreamSeverity>;
  minLedger?: number;
}

function toSet<T extends string>(
  values: readonly T[] | undefined,
  name: string,
  maxValues: number,
): Set<T> | undefined {
  if (!values || values.length === 0) return undefined;
  if (values.length > maxValues) {
    throw new EventStreamError(
      'INVALID_FILTER',
      `Filter '${name}' exceeds maximum of ${maxValues} entries`,
      400,
      { filter: name, count: values.length, maxValues },
    );
  }
  const set = new Set<T>();
  for (const raw of values) {
    const trimmed = raw.trim() as T;
    if (trimmed.length > 0) set.add(trimmed);
  }
  return set.size > 0 ? set : undefined;
}

function compileFilter(filter: StreamFilter | undefined, maxValues: number): CompiledFilter {
  if (!filter) return {};
  if (
    filter.minLedger !== undefined &&
    (!Number.isInteger(filter.minLedger) || filter.minLedger < 0)
  ) {
    throw new EventStreamError(
      'INVALID_FILTER',
      'minLedger must be a non-negative integer',
      400,
    );
  }
  const severities = toSet(filter.severities, 'severities', maxValues);
  if (severities) {
    for (const sev of severities) {
      if (sev !== 'info' && sev !== 'warning' && sev !== 'critical') {
        throw new EventStreamError('INVALID_FILTER', `Invalid severity: ${String(sev)}`, 400);
      }
    }
  }
  return {
    types: toSet(filter.types, 'types', maxValues),
    contracts: toSet(filter.contracts, 'contracts', maxValues),
    accounts: toSet(filter.accounts, 'accounts', maxValues),
    assets: toSet(filter.assets, 'assets', maxValues),
    modules: toSet(filter.modules, 'modules', maxValues),
    actions: toSet(filter.actions, 'actions', maxValues),
    severities,
    minLedger: filter.minLedger,
  };
}

function matchesCompiledFilter(event: StreamEvent, filter: CompiledFilter): boolean {
  if (filter.types && !filter.types.has(event.type)) return false;
  if (filter.contracts && (!event.contract || !filter.contracts.has(event.contract))) return false;
  if (filter.assets && (!event.asset || !filter.assets.has(event.asset))) return false;
  if (filter.modules && (!event.module || !filter.modules.has(event.module))) return false;
  if (filter.actions && (!event.action || !filter.actions.has(event.action))) return false;
  if (filter.severities && (!event.severity || !filter.severities.has(event.severity))) {
    return false;
  }
  if (
    filter.minLedger !== undefined &&
    (event.ledger === undefined || event.ledger < filter.minLedger)
  ) {
    return false;
  }
  if (filter.accounts) {
    let matchedAccount = Boolean(event.actor && filter.accounts.has(event.actor));
    if (!matchedAccount && event.accounts) {
      for (const acc of event.accounts) {
        if (filter.accounts.has(acc)) {
          matchedAccount = true;
          break;
        }
      }
    }
    if (!matchedAccount) return false;
  }
  return true;
}

function isPromiseLike(value: unknown): value is Promise<boolean | void> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

// ── Subscriber Internal State ─────────────────────────────────────────────────

interface SubscriberRecord {
  readonly id: string;
  readonly filter: CompiledFilter;
  readonly queue: CoalescingRingQueue<StreamSequencedEvent>;
  readonly backpressurePolicy: BackpressurePolicy;
  readonly coalesceByKey: boolean;
  readonly coalesceWindowMs: number;
  readonly maxBatchSize: number;
  readonly sink: StreamSubscriberSink;
  readonly traceId?: string;
  closed: boolean;
  draining: boolean;
  drainWaiters: Array<() => void>;
  backpressured: boolean;
  backpressuredSince: number | null;
  lastSentAt: number;
  lastDeliveredSeq: number;
  flushTimer: ReturnType<typeof setTimeout> | null;
}

// ── EventStreamService ────────────────────────────────────────────────────────

export class EventStreamService {
  private readonly clock: Clock;
  private readonly logger: EventStreamLogger;
  private readonly metrics: EventStreamMetrics;
  private readonly tracer?: EventStreamTracer;

  private readonly maxSubscribers: number;
  private readonly defaultMaxQueueSize: number;
  private readonly defaultBackpressurePolicy: BackpressurePolicy;
  private readonly coalesceWindowMs: number;
  private readonly maxBatchSize: number;
  private readonly flushPriorityImmediately: boolean;
  private readonly priorityTypes: Set<string>;
  private readonly heartbeatIntervalMs: number;
  private readonly staleBackpressureTimeoutMs: number;
  private readonly maxFilterValues: number;
  private readonly maxReplayEvents: number;
  private readonly defaultCoalesceByKey: boolean;

  private readonly replayBuffer: ReplayRingBuffer;
  private readonly dedupeRing: DedupeRing;
  private readonly latencyRing: LatencyRing;

  private readonly subscribers = new Map<string, SubscriberRecord>();
  private readonly byType = new Map<string, Set<SubscriberRecord>>();
  private readonly wildcardSubscribers = new Set<SubscriberRecord>();
  private readonly busTeardowns: Array<() => void> = [];

  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private nextSubscriberSeq = 0;
  private seq = 0;
  private isClosed = false;

  // Counters
  private eventsPublishedTotal = 0;
  private eventsDeduplicatedTotal = 0;
  private eventsDeliveredTotal = 0;
  private eventsDroppedTotal = 0;
  private eventsCoalescedTotal = 0;
  private batchesFlushedTotal = 0;
  private heartbeatsSentTotal = 0;
  private replaysTotal = 0;
  private replayEventsTotal = 0;
  private replayGapsTotal = 0;
  private subscribersTotal = 0;
  private subscribersRejectedTotal = 0;
  private slowConsumersDisconnectedTotal = 0;
  private transportErrorsTotal = 0;

  constructor(options: EventStreamOptions = {}) {
    this.clock = options.clock ?? systemClock;
    this.logger = options.logger ?? noopLogger;
    this.metrics = options.metrics ?? noopMetrics;
    this.tracer = options.tracer;

    const replayBufferSize = options.replayBufferSize ?? 1024;
    this.maxSubscribers = options.maxSubscribers ?? 1000;
    this.defaultMaxQueueSize = options.defaultMaxQueueSize ?? 256;
    this.defaultBackpressurePolicy = options.defaultBackpressurePolicy ?? 'drop_oldest';
    this.coalesceWindowMs = options.coalesceWindowMs ?? 0;
    this.maxBatchSize = options.maxBatchSize ?? 32;
    this.flushPriorityImmediately = options.flushPriorityImmediately ?? true;
    this.priorityTypes = new Set(options.priorityTypes ?? DEFAULT_PRIORITY_TYPES);
    const dedupeWindowSize = options.dedupeWindowSize ?? 4096;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15_000;
    this.staleBackpressureTimeoutMs = options.staleBackpressureTimeoutMs ?? 30_000;
    this.maxFilterValues = options.maxFilterValues ?? 100;
    this.maxReplayEvents = options.maxReplayEvents ?? replayBufferSize;
    const latencyWindowSize = options.latencyWindowSize ?? 256;
    this.defaultCoalesceByKey = options.defaultCoalesceByKey ?? true;

    if (!Number.isInteger(replayBufferSize) || replayBufferSize < 0) {
      throw new RangeError('replayBufferSize must be a non-negative integer');
    }
    if (!Number.isInteger(this.maxSubscribers) || this.maxSubscribers < 1) {
      throw new RangeError('maxSubscribers must be a positive integer');
    }
    if (!Number.isInteger(this.defaultMaxQueueSize) || this.defaultMaxQueueSize < 1) {
      throw new RangeError('defaultMaxQueueSize must be a positive integer');
    }
    if (!Number.isInteger(this.maxBatchSize) || this.maxBatchSize < 1) {
      throw new RangeError('maxBatchSize must be a positive integer');
    }
    if (!Number.isFinite(this.coalesceWindowMs) || this.coalesceWindowMs < 0) {
      throw new RangeError('coalesceWindowMs must be a non-negative number');
    }
    if (!Number.isInteger(dedupeWindowSize) || dedupeWindowSize < 0) {
      throw new RangeError('dedupeWindowSize must be a non-negative integer');
    }
    if (!Number.isFinite(this.heartbeatIntervalMs) || this.heartbeatIntervalMs < 0) {
      throw new RangeError('heartbeatIntervalMs must be a non-negative number');
    }
    if (!Number.isFinite(this.staleBackpressureTimeoutMs) || this.staleBackpressureTimeoutMs < 0) {
      throw new RangeError('staleBackpressureTimeoutMs must be a non-negative number');
    }

    this.replayBuffer = new ReplayRingBuffer(replayBufferSize);
    this.dedupeRing = new DedupeRing(dedupeWindowSize);
    this.latencyRing = new LatencyRing(latencyWindowSize);

    if (this.heartbeatIntervalMs > 0) {
      this.startHeartbeatLoop();
    }
  }

  /**
   * Bridge an existing `DomainEventBus` (e.g. `getBackendEventBus()` or
   * `ObservableDomainEventBus`) directly into this stream service.
   */
  attachBus(bus: SubscribableEventBus): () => void {
    if (this.isClosed) {
      throw new EventStreamError('STREAM_CLOSED', 'EventStreamService is closed', 503);
    }
    const sub = bus.subscribeAll((domainEvent) => {
      if (this.isClosed) return;
      this.publish(domainEventToStreamEvent(domainEvent));
    });
    const teardown = () => {
      sub.unsubscribe();
    };
    this.busTeardowns.push(teardown);
    return teardown;
  }

  /**
   * Publish an event onto the stream.
   * Assigns a monotonic sequence cursor, caches serialization once, indexes only
   * matching subscribers, and schedules/flushes delivery within bounded queues.
   */
  publish<TPayload = Record<string, unknown>>(event: StreamEvent<TPayload>): PublishOutcome {
    if (this.isClosed) {
      throw new EventStreamError('STREAM_CLOSED', 'EventStreamService is closed', 503);
    }
    this.validateEvent(event);

    const span = this.tracer?.startSpan('event_stream.publish', {
      eventId: event.id,
      eventType: event.type,
      traceId: event.traceId ?? event.id,
      ledger: event.ledger,
    });

    try {
      if (this.dedupeRing.hasOrAdd(event.id)) {
        this.eventsDeduplicatedTotal += 1;
        this.metrics.increment('event_stream_deduplicated_total', 1, { type: event.type });
        span?.end?.('ok');
        return {
          accepted: false,
          deduplicated: true,
          seq: null,
          matchedSubscribers: 0,
          enqueuedSubscribers: 0,
        };
      }

      const seq = ++this.seq;
      const emittedAt = this.clock.nowMilliseconds();
      const normalizedEvent: StreamEvent = {
        ...event,
        payload: event.payload as Record<string, unknown>,
      };

      const singleFrame: StreamServerFrame = {
        kind: 'event',
        seq,
        emittedAt,
        event: normalizedEvent,
      };
      const sequenced: StreamSequencedEvent = {
        seq,
        emittedAt,
        event: normalizedEvent,
        _cache: createFrameSerializationCache(singleFrame),
      };

      this.replayBuffer.push(sequenced);
      this.eventsPublishedTotal += 1;
      this.metrics.increment('event_stream_published_total', 1, { type: event.type });

      const candidates = this.collectCandidateSubscribers(event.type);
      const isPriority =
        this.flushPriorityImmediately &&
        (event.severity === 'critical' || this.priorityTypes.has(event.type));

      let matchedSubscribers = 0;
      let enqueuedSubscribers = 0;

      for (const sub of candidates) {
        if (sub.closed || !matchesCompiledFilter(normalizedEvent, sub.filter)) {
          continue;
        }
        matchedSubscribers += 1;
        const accepted = this.enqueueForSubscriber(sub, sequenced, isPriority);
        if (accepted) enqueuedSubscribers += 1;
      }

      span?.end?.('ok');
      return {
        accepted: true,
        deduplicated: false,
        seq,
        matchedSubscribers,
        enqueuedSubscribers,
      };
    } catch (error) {
      span?.end?.('error', error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  /**
   * Subscribe a sink to the stream with optional topic/entity filters and cursor
   * resumption (`afterSeq`).
   */
  subscribe(sink: StreamSubscriberSink, options: SubscribeOptions = {}): StreamSubscription {
    if (this.isClosed) {
      throw new EventStreamError('STREAM_CLOSED', 'EventStreamService is closed', 503);
    }
    if (!sink || typeof sink.write !== 'function') {
      throw new EventStreamError('INVALID_FILTER', 'A subscriber sink with write() is required', 400);
    }
    if (this.subscribers.size >= this.maxSubscribers) {
      this.subscribersRejectedTotal += 1;
      this.metrics.increment('event_stream_subscribers_rejected_total', 1, {
        reason: 'max_subscribers',
      });
      throw new EventStreamError(
        'MAX_SUBSCRIBERS_EXCEEDED',
        `Subscriber limit (${this.maxSubscribers}) reached`,
        503,
        { maxSubscribers: this.maxSubscribers },
      );
    }

    const afterSeq = options.afterSeq ?? undefined;
    if (afterSeq !== undefined && (!Number.isInteger(afterSeq) || afterSeq < 0)) {
      throw new EventStreamError(
        'INVALID_CURSOR',
        'afterSeq must be a non-negative integer',
        400,
        { afterSeq },
      );
    }

    const maxQueueSize = options.maxQueueSize ?? this.defaultMaxQueueSize;
    if (!Number.isInteger(maxQueueSize) || maxQueueSize < 1) {
      throw new RangeError('maxQueueSize must be a positive integer');
    }
    const maxBatchSize = options.maxBatchSize ?? this.maxBatchSize;
    if (!Number.isInteger(maxBatchSize) || maxBatchSize < 1) {
      throw new RangeError('maxBatchSize must be a positive integer');
    }
    const coalesceWindowMs = options.coalesceWindowMs ?? this.coalesceWindowMs;
    if (!Number.isFinite(coalesceWindowMs) || coalesceWindowMs < 0) {
      throw new RangeError('coalesceWindowMs must be a non-negative number');
    }

    const compiledFilter = compileFilter(options.filter, this.maxFilterValues);
    const id = options.id ?? `sub_${++this.nextSubscriberSeq}`;
    if (this.subscribers.has(id)) {
      throw new EventStreamError('INVALID_FILTER', `Duplicate subscriber id: ${id}`, 409, { id });
    }

    const now = this.clock.nowMilliseconds();
    const record: SubscriberRecord = {
      id,
      filter: compiledFilter,
      queue: new CoalescingRingQueue<StreamSequencedEvent>(
        maxQueueSize,
        (entry) => entry.event.coalesceKey,
      ),
      backpressurePolicy: options.backpressurePolicy ?? this.defaultBackpressurePolicy,
      coalesceByKey: options.coalesceByKey ?? this.defaultCoalesceByKey,
      coalesceWindowMs,
      maxBatchSize,
      sink,
      traceId: options.traceId,
      closed: false,
      draining: false,
      drainWaiters: [],
      backpressured: false,
      backpressuredSince: null,
      lastSentAt: now,
      lastDeliveredSeq: afterSeq ?? this.seq,
      flushTimer: null,
    };

    this.registerSubscriber(record);

    const handle: StreamSubscription = {
      id,
      get closed() {
        return record.closed;
      },
      notifyDrain: () => {
        if (record.closed) return;
        record.backpressured = false;
        record.backpressuredSince = null;
        void this.drainSubscriber(record);
      },
      flush: () => this.flushSubscriber(record),
      unsubscribe: (reason = 'unsubscribed') => {
        this.removeSubscriber(record, reason);
      },
      queueDepth: () => record.queue.size,
    };

    if (afterSeq !== undefined) {
      this.handleCursorReplay(record, afterSeq);
    }

    return handle;
  }

  /**
   * Serve an HTTP Server-Sent Events (SSE) stream compatible with Node's `http`
   * `IncomingMessage` / `ServerResponse` and Express.
   */
  handleHttpStream(req: IncomingMessage, res: ServerResponse): StreamSubscription | null {
    if (this.isClosed) {
      this.writeHttpJsonError(res, 503, 'STREAM_CLOSED', 'Event stream service is closed');
      return null;
    }

    let parsed: { afterSeq?: number; filter: StreamFilter; traceId?: string };
    try {
      parsed = this.parseHttpRequest(req);
    } catch (error) {
      if (error instanceof EventStreamError) {
        this.writeHttpJsonError(res, error.httpStatus, error.code, error.message);
      } else {
        this.writeHttpJsonError(res, 400, 'INVALID_FILTER', 'Invalid stream request');
      }
      return null;
    }

    if (this.subscribers.size >= this.maxSubscribers) {
      this.subscribersRejectedTotal += 1;
      this.metrics.increment('event_stream_subscribers_rejected_total', 1, {
        reason: 'max_subscribers',
      });
      res.setHeader('Retry-After', '5');
      this.writeHttpJsonError(
        res,
        503,
        'MAX_SUBSCRIBERS_EXCEEDED',
        `Subscriber limit (${this.maxSubscribers}) reached`,
      );
      return null;
    }

    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.flushHeaders?.();

    let sub: StreamSubscription;
    const sink: StreamSubscriberSink = {
      write: (_frame, serialized) => {
        if (res.destroyed || res.writableEnded) {
          return false;
        }
        return res.write(serialized.getSse());
      },
      close: () => {
        if (!res.destroyed && !res.writableEnded) {
          res.end();
        }
      },
    };

    try {
      sub = this.subscribe(sink, {
        filter: parsed.filter,
        afterSeq: parsed.afterSeq,
        traceId: parsed.traceId,
      });
    } catch (error) {
      if (!res.headersSent) {
        const status = error instanceof EventStreamError ? error.httpStatus : 500;
        const code = error instanceof EventStreamError ? error.code : 'STREAM_ERROR';
        const message = error instanceof Error ? error.message : 'Subscription failed';
        this.writeHttpJsonError(res, status, code, message);
      } else if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
      return null;
    }

    const onDrain = () => sub.notifyDrain();
    const onClose = () => {
      res.removeListener('drain', onDrain);
      req.removeListener('close', onClose);
      res.removeListener('close', onClose);
      res.removeListener('error', onClose);
      sub.unsubscribe('client_disconnected');
    };

    res.on('drain', onDrain);
    req.on('close', onClose);
    res.on('close', onClose);
    res.on('error', onClose);

    return sub;
  }

  /**
   * Sweep active subscribers: emit heartbeats to idle consumers and disconnect
   * consumers stuck in backpressure past `staleBackpressureTimeoutMs`.
   */
  sendHeartbeats(): { heartbeatsSent: number; staleDisconnected: number } {
    if (this.isClosed) return { heartbeatsSent: 0, staleDisconnected: 0 };

    const now = this.clock.nowMilliseconds();
    let heartbeatsSent = 0;
    let staleDisconnected = 0;

    // Snapshot array so disconnecting during iteration never skips subscribers.
    for (const sub of [...this.subscribers.values()]) {
      if (sub.closed) continue;

      if (
        sub.backpressured &&
        sub.backpressuredSince !== null &&
        this.staleBackpressureTimeoutMs > 0 &&
        now - sub.backpressuredSince >= this.staleBackpressureTimeoutMs
      ) {
        staleDisconnected += 1;
        this.slowConsumersDisconnectedTotal += 1;
        this.metrics.increment('event_stream_slow_consumers_disconnected_total', 1, {
          reason: 'stale_backpressure',
        });
        this.removeSubscriber(sub, 'stale_backpressure');
        continue;
      }

      if (
        !sub.backpressured &&
        sub.queue.size === 0 &&
        (this.heartbeatIntervalMs === 0 || now - sub.lastSentAt >= this.heartbeatIntervalMs)
      ) {
        const hbFrame: StreamServerFrame = {
          kind: 'heartbeat',
          seq: this.seq,
          emittedAt: now,
        };
        const cache = createFrameSerializationCache(hbFrame);
        this.writeDirectFrame(sub, hbFrame, cache);
        if (!sub.closed) {
          heartbeatsSent += 1;
          this.heartbeatsSentTotal += 1;
          this.metrics.increment('event_stream_heartbeats_sent_total', 1);
        }
      }
    }

    return { heartbeatsSent, staleDisconnected };
  }

  async flushAll(): Promise<void> {
    await Promise.all([...this.subscribers.values()].map((sub) => this.flushSubscriber(sub)));
  }

  getStats(): EventStreamStats {
    return {
      closed: this.isClosed,
      latestSeq: this.seq,
      oldestAvailableSeq: this.replayBuffer.oldestSeq(this.seq),
      replayBufferUsage: this.replayBuffer.size,
      replayBufferCapacity: this.replayBuffer.capacity,
      activeSubscribers: this.subscribers.size,
      maxSubscribers: this.maxSubscribers,
      eventsPublishedTotal: this.eventsPublishedTotal,
      eventsDeduplicatedTotal: this.eventsDeduplicatedTotal,
      eventsDeliveredTotal: this.eventsDeliveredTotal,
      eventsDroppedTotal: this.eventsDroppedTotal,
      eventsCoalescedTotal: this.eventsCoalescedTotal,
      batchesFlushedTotal: this.batchesFlushedTotal,
      heartbeatsSentTotal: this.heartbeatsSentTotal,
      replaysTotal: this.replaysTotal,
      replayEventsTotal: this.replayEventsTotal,
      replayGapsTotal: this.replayGapsTotal,
      subscribersTotal: this.subscribersTotal,
      subscribersRejectedTotal: this.subscribersRejectedTotal,
      slowConsumersDisconnectedTotal: this.slowConsumersDisconnectedTotal,
      transportErrorsTotal: this.transportErrorsTotal,
      dispatchLatencyMs: this.latencyRing.stats(),
    };
  }

  formatPrometheusMetrics(): string {
    const s = this.getStats();
    const lines: string[] = [];
    const add = (
      name: string,
      help: string,
      type: 'counter' | 'gauge',
      value: number,
      labels?: Record<string, string>,
    ) => {
      lines.push(`# HELP ${name} ${help}`);
      lines.push(`# TYPE ${name} ${type}`);
      const labelStr = labels
        ? `{${Object.entries(labels)
            .map(([k, v]) => `${k}="${v}"`)
            .join(',')}}`
        : '';
      lines.push(`${name}${labelStr} ${value}`);
    };

    add(
      'stellarlend_event_stream_active_subscribers',
      'Current active event stream subscribers',
      'gauge',
      s.activeSubscribers,
    );
    add(
      'stellarlend_event_stream_latest_seq',
      'Latest sequence cursor assigned by the event stream',
      'gauge',
      s.latestSeq,
    );
    add(
      'stellarlend_event_stream_replay_buffer_usage',
      'Events currently retained in the bounded replay ring buffer',
      'gauge',
      s.replayBufferUsage,
    );
    add(
      'stellarlend_event_stream_published_total',
      'Total events accepted and sequenced onto the stream',
      'counter',
      s.eventsPublishedTotal,
    );
    add(
      'stellarlend_event_stream_deduplicated_total',
      'Total duplicate events suppressed by the deduplication window',
      'counter',
      s.eventsDeduplicatedTotal,
    );
    add(
      'stellarlend_event_stream_delivered_total',
      'Total events delivered to subscribers',
      'counter',
      s.eventsDeliveredTotal,
    );
    add(
      'stellarlend_event_stream_dropped_total',
      'Total events dropped due to subscriber backpressure',
      'counter',
      s.eventsDroppedTotal,
    );
    add(
      'stellarlend_event_stream_coalesced_total',
      'Total queued events collapsed in-place by coalesceKey',
      'counter',
      s.eventsCoalescedTotal,
    );
    add(
      'stellarlend_event_stream_replay_gaps_total',
      'Total reconnect attempts that fell outside the replay window',
      'counter',
      s.replayGapsTotal,
    );
    add(
      'stellarlend_event_stream_slow_consumers_disconnected_total',
      'Total slow consumers disconnected for backpressure protection',
      'counter',
      s.slowConsumersDisconnectedTotal,
    );
    add(
      'stellarlend_event_stream_dispatch_latency_ms',
      'Event stream dispatch latency in milliseconds',
      'gauge',
      s.dispatchLatencyMs.p50Ms,
      { quantile: '0.50' },
    );
    add(
      'stellarlend_event_stream_dispatch_latency_ms',
      'Event stream dispatch latency in milliseconds',
      'gauge',
      s.dispatchLatencyMs.p95Ms,
      { quantile: '0.95' },
    );
    add(
      'stellarlend_event_stream_dispatch_latency_ms',
      'Event stream dispatch latency in milliseconds',
      'gauge',
      s.dispatchLatencyMs.p99Ms,
      { quantile: '0.99' },
    );

    return lines.join('\n') + '\n';
  }

  close(): void {
    if (this.isClosed) return;
    this.isClosed = true;

    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    for (const teardown of this.busTeardowns.splice(0)) {
      teardown();
    }

    for (const sub of [...this.subscribers.values()]) {
      this.removeSubscriber(sub, 'service_closed');
    }

    this.byType.clear();
    this.wildcardSubscribers.clear();
    this.replayBuffer.clear();
    this.dedupeRing.clear();

    this.logger.info('event_stream.closed', { latestSeq: this.seq });
  }

  // ── Internal Mechanics ──────────────────────────────────────────────────────

  private validateEvent(event: StreamEvent<unknown>): void {
    if (!event || typeof event !== 'object') {
      throw new EventStreamError('INVALID_EVENT', 'Event must be an object', 400);
    }
    if (typeof event.id !== 'string' || event.id.trim().length === 0) {
      throw new EventStreamError('INVALID_EVENT', 'Event id must be a non-empty string', 400);
    }
    if (typeof event.type !== 'string' || event.type.trim().length === 0) {
      throw new EventStreamError('INVALID_EVENT', 'Event type must be a non-empty string', 400);
    }
    if (!Number.isFinite(event.timestamp) || event.timestamp < 0) {
      throw new EventStreamError(
        'INVALID_EVENT',
        'Event timestamp must be a non-negative finite number',
        400,
      );
    }
  }

  private collectCandidateSubscribers(eventType: string): SubscriberRecord[] {
    const typeBucket = this.byType.get(eventType);
    if (!typeBucket || typeBucket.size === 0) {
      return this.wildcardSubscribers.size > 0 ? [...this.wildcardSubscribers] : [];
    }
    if (this.wildcardSubscribers.size === 0) {
      return [...typeBucket];
    }
    return [...typeBucket, ...this.wildcardSubscribers];
  }

  private registerSubscriber(record: SubscriberRecord): void {
    this.subscribers.set(record.id, record);
    if (record.filter.types && record.filter.types.size > 0) {
      for (const type of record.filter.types) {
        let bucket = this.byType.get(type);
        if (!bucket) {
          bucket = new Set();
          this.byType.set(type, bucket);
        }
        bucket.add(record);
      }
    } else {
      this.wildcardSubscribers.add(record);
    }

    this.subscribersTotal += 1;
    this.metrics.increment('event_stream_subscribers_total', 1);
    this.metrics.gauge?.('event_stream_active_subscribers', this.subscribers.size);
    this.logger.info('event_stream.subscribed', {
      subscriberId: record.id,
      activeSubscribers: this.subscribers.size,
      traceId: record.traceId,
    });
  }

  private removeSubscriber(record: SubscriberRecord, reason: string): void {
    if (record.closed) return;
    record.closed = true;
    if (record.flushTimer !== null) {
      clearTimeout(record.flushTimer);
      record.flushTimer = null;
    }

    this.subscribers.delete(record.id);
    if (record.filter.types && record.filter.types.size > 0) {
      for (const type of record.filter.types) {
        const bucket = this.byType.get(type);
        if (!bucket) continue;
        bucket.delete(record);
        if (bucket.size === 0) this.byType.delete(type);
      }
    } else {
      this.wildcardSubscribers.delete(record);
    }

    record.queue.clear();
    const waiters = record.drainWaiters.splice(0);
    for (const resolve of waiters) resolve();

    try {
      const closedResult = record.sink.close?.(reason);
      if (isPromiseLike(closedResult)) {
        void closedResult.catch(() => undefined);
      }
    } catch {
      // Never propagate close hook failures during cleanup.
    }

    this.metrics.gauge?.('event_stream_active_subscribers', this.subscribers.size);
    this.logger.info('event_stream.unsubscribed', {
      subscriberId: record.id,
      reason,
      activeSubscribers: this.subscribers.size,
    });
  }

  private enqueueForSubscriber(
    sub: SubscriberRecord,
    sequenced: StreamSequencedEvent,
    immediate: boolean,
  ): boolean {
    if (sub.closed) return false;

    const outcome = sub.queue.enqueue(sequenced, sub.coalesceByKey);
    if (outcome === 'coalesced') {
      this.eventsCoalescedTotal += 1;
      this.metrics.increment('event_stream_coalesced_total', 1, {
        subscriberId: sub.id,
      });
    } else if (outcome === 'full') {
      if (sub.backpressurePolicy === 'drop_newest') {
        this.eventsDroppedTotal += 1;
        this.metrics.increment('event_stream_dropped_total', 1, {
          policy: 'drop_newest',
        });
        return false;
      }
      if (sub.backpressurePolicy === 'disconnect') {
        this.eventsDroppedTotal += 1;
        this.slowConsumersDisconnectedTotal += 1;
        this.metrics.increment('event_stream_dropped_total', 1, {
          policy: 'disconnect',
        });
        this.metrics.increment('event_stream_slow_consumers_disconnected_total', 1, {
          reason: 'queue_full',
        });
        this.logger.warn('event_stream.slow_consumer_disconnected', {
          subscriberId: sub.id,
          queueCapacity: sub.queue.capacity,
          seq: sequenced.seq,
        });
        const errFrame: StreamServerFrame = {
          kind: 'error',
          code: 'SLOW_CONSUMER',
          message: 'Subscriber outbound queue exceeded capacity',
          retryable: true,
          emittedAt: this.clock.nowMilliseconds(),
        };
        this.writeDirectFrame(sub, errFrame, createFrameSerializationCache(errFrame));
        this.removeSubscriber(sub, 'slow_consumer');
        return false;
      }

      // Default: 'drop_oldest' — evict oldest queued frame to keep freshest state.
      sub.queue.dequeue();
      sub.queue.enqueue(sequenced, sub.coalesceByKey);
      this.eventsDroppedTotal += 1;
      this.metrics.increment('event_stream_dropped_total', 1, {
        policy: 'drop_oldest',
      });
      this.logger.warn('event_stream.backpressure_drop_oldest', {
        subscriberId: sub.id,
        queueCapacity: sub.queue.capacity,
        seq: sequenced.seq,
      });
    }

    if (
      immediate ||
      sub.coalesceWindowMs === 0 ||
      sub.queue.size >= sub.maxBatchSize
    ) {
      if (sub.flushTimer !== null) {
        clearTimeout(sub.flushTimer);
        sub.flushTimer = null;
      }
      void this.drainSubscriber(sub);
    } else if (sub.flushTimer === null && !sub.draining && !sub.backpressured) {
      sub.flushTimer = setTimeout(() => {
        sub.flushTimer = null;
        void this.drainSubscriber(sub);
      }, sub.coalesceWindowMs);
      sub.flushTimer.unref?.();
    }

    return true;
  }

  private handleCursorReplay(sub: SubscriberRecord, afterSeq: number): void {
    const oldest = this.replayBuffer.oldestSeq(this.seq);
    const now = this.clock.nowMilliseconds();

    if (afterSeq > this.seq) {
      this.replayGapsTotal += 1;
      this.metrics.increment('event_stream_replay_gaps_total', 1, { reason: 'cursor_ahead' });
      this.logger.warn('event_stream.replay_gap', {
        subscriberId: sub.id,
        afterSeq,
        oldestAvailableSeq: oldest,
        latestSeq: this.seq,
        reason: 'cursor_ahead',
      });
      const gapFrame: StreamServerFrame = {
        kind: 'resync_required',
        requestedAfterSeq: afterSeq,
        oldestAvailableSeq: oldest,
        latestSeq: this.seq,
        reason: 'cursor_ahead',
        emittedAt: now,
      };
      this.writeDirectFrame(sub, gapFrame, createFrameSerializationCache(gapFrame));
      return;
    }

    if (afterSeq === this.seq) {
      return;
    }

    if (
      this.replayBuffer.capacity === 0 ||
      this.replayBuffer.size === 0 ||
      afterSeq < oldest - 1
    ) {
      this.replayGapsTotal += 1;
      this.metrics.increment('event_stream_replay_gaps_total', 1, { reason: 'cursor_evicted' });
      this.logger.warn('event_stream.replay_gap', {
        subscriberId: sub.id,
        afterSeq,
        oldestAvailableSeq: oldest,
        latestSeq: this.seq,
        reason: 'cursor_evicted',
      });
      const gapFrame: StreamServerFrame = {
        kind: 'resync_required',
        requestedAfterSeq: afterSeq,
        oldestAvailableSeq: oldest,
        latestSeq: this.seq,
        reason: 'cursor_evicted',
        emittedAt: now,
      };
      this.writeDirectFrame(sub, gapFrame, createFrameSerializationCache(gapFrame));
      return;
    }

    const missed = this.replayBuffer.collectAfter(
      afterSeq,
      (ev) => matchesCompiledFilter(ev, sub.filter),
      this.maxReplayEvents,
    );
    if (missed.length === 0) return;

    this.replaysTotal += 1;
    this.replayEventsTotal += missed.length;
    this.metrics.increment('event_stream_replays_total', 1);
    this.metrics.increment('event_stream_replay_events_total', missed.length);
    this.logger.info('event_stream.replay', {
      subscriberId: sub.id,
      afterSeq,
      replayedCount: missed.length,
    });

    this.feedReplayChunks(sub, missed, 0);
  }

  private feedReplayChunks(
    sub: SubscriberRecord,
    missed: StreamSequencedEvent[],
    startIndex: number,
  ): void {
    const chunkLimit = Math.max(1, Math.min(sub.maxBatchSize, sub.queue.capacity));
    let idx = startIndex;

    while (idx < missed.length && !sub.closed) {
      const end = Math.min(missed.length, idx + chunkLimit);
      for (; idx < end; idx += 1) {
        if (sub.closed) return;
        this.enqueueForSubscriber(sub, missed[idx]!, true);
      }

      if (idx < missed.length && sub.draining && !sub.backpressured && !sub.closed) {
        // Async sink is currently writing; resume remaining replay chunks once current drain yields.
        sub.drainWaiters.push(() => {
          if (!sub.closed) {
            this.feedReplayChunks(sub, missed, idx);
          }
        });
        return;
      }
    }
  }

  private async flushSubscriber(sub: SubscriberRecord): Promise<void> {
    if (sub.closed) return;
    if (sub.flushTimer !== null) {
      clearTimeout(sub.flushTimer);
      sub.flushTimer = null;
    }
    await this.drainSubscriber(sub);
  }

  private drainSubscriber(sub: SubscriberRecord): Promise<void> {
    if (sub.closed || sub.backpressured) return Promise.resolve();
    if (sub.draining) {
      return new Promise<void>((resolve) => {
        sub.drainWaiters.push(resolve);
      });
    }

    sub.draining = true;

    const finish = () => {
      sub.draining = false;
      const waiters = sub.drainWaiters.splice(0);
      for (const resolve of waiters) resolve();
    };

    type SequencedBatchFrame = Extract<StreamServerFrame, { kind: 'event' | 'batch' }>;

    const prepareBatch = (): {
      batch: StreamSequencedEvent[];
      frame: SequencedBatchFrame;
      cache: FrameSerializationCache;
    } | null => {
      const batch = sub.queue.drainBatch(sub.maxBatchSize);
      if (batch.length === 0) return null;

      const now = this.clock.nowMilliseconds();
      if (batch.length === 1) {
        const single = batch[0]!;
        const frame: SequencedBatchFrame = {
          kind: 'event',
          seq: single.seq,
          emittedAt: single.emittedAt,
          event: single.event,
        };
        const cache = single._cache ?? createFrameSerializationCache(frame);
        return { batch, frame, cache };
      }

      const last = batch[batch.length - 1]!;
      const frame: SequencedBatchFrame = {
        kind: 'batch',
        seq: last.seq,
        emittedAt: now,
        events: batch.map((item) => ({
          seq: item.seq,
          emittedAt: item.emittedAt,
          event: item.event,
        })),
      };
      const cache = createFrameSerializationCache(frame);
      this.batchesFlushedTotal += 1;
      this.metrics.increment('event_stream_batches_flushed_total', 1);
      return { batch, frame, cache };
    };

    const recordDelivery = (
      batch: StreamSequencedEvent[],
      frame: SequencedBatchFrame,
      ok: boolean,
    ) => {
      const deliveredAt = this.clock.nowMilliseconds();
      sub.lastSentAt = deliveredAt;
      sub.lastDeliveredSeq = frame.seq;
      this.eventsDeliveredTotal += batch.length;
      this.metrics.increment('event_stream_delivered_total', batch.length);

      for (const item of batch) {
        const latencyMs = Math.max(0, deliveredAt - item.emittedAt);
        this.latencyRing.record(latencyMs);
        this.metrics.observe?.('event_stream_dispatch_latency_ms', latencyMs);
      }

      if (!ok && !sub.closed) {
        sub.backpressured = true;
        sub.backpressuredSince = deliveredAt;
      }
    };

    const stepAsync = async (
      pending: Promise<boolean | void>,
      batch: StreamSequencedEvent[],
      frame: SequencedBatchFrame,
    ): Promise<void> => {
      try {
        let ok = true;
        try {
          const resolved = await pending;
          ok = resolved !== false;
        } catch (error) {
          this.handleTransportWriteError(sub, error);
          return;
        }

        recordDelivery(batch, frame, ok);
        if (sub.closed || sub.backpressured) return;

        while (!sub.closed && !sub.backpressured && sub.queue.size > 0) {
          const next = prepareBatch();
          if (!next) break;
          let raw: boolean | void | Promise<boolean | void>;
          try {
            raw = sub.sink.write(next.frame, next.cache);
          } catch (error) {
            this.handleTransportWriteError(sub, error);
            return;
          }
          if (isPromiseLike(raw)) {
            try {
              const res = await raw;
              recordDelivery(next.batch, next.frame, res !== false);
            } catch (error) {
              this.handleTransportWriteError(sub, error);
              return;
            }
          } else {
            recordDelivery(next.batch, next.frame, raw !== false);
          }
        }
      } finally {
        finish();
      }
    };

    while (!sub.closed && !sub.backpressured && sub.queue.size > 0) {
      const next = prepareBatch();
      if (!next) break;

      let raw: boolean | void | Promise<boolean | void>;
      try {
        raw = sub.sink.write(next.frame, next.cache);
      } catch (error) {
        this.handleTransportWriteError(sub, error);
        finish();
        return Promise.resolve();
      }

      if (isPromiseLike(raw)) {
        return stepAsync(raw, next.batch, next.frame);
      }

      recordDelivery(next.batch, next.frame, raw !== false);
    }

    finish();
    return Promise.resolve();
  }

  private writeDirectFrame(
    sub: SubscriberRecord,
    frame: StreamServerFrame,
    cache: FrameSerializationCache,
  ): void {
    if (sub.closed) return;
    try {
      const result = sub.sink.write(frame, cache);
      if (isPromiseLike(result)) {
        void result.then(
          (resolved) => {
            if (!sub.closed) {
              sub.lastSentAt = this.clock.nowMilliseconds();
              if (resolved === false) {
                sub.backpressured = true;
                sub.backpressuredSince = sub.lastSentAt;
              }
            }
          },
          (error: unknown) => {
            this.handleTransportWriteError(sub, error);
          },
        );
      } else {
        sub.lastSentAt = this.clock.nowMilliseconds();
        if (result === false) {
          sub.backpressured = true;
          sub.backpressuredSince = sub.lastSentAt;
        }
      }
    } catch (error) {
      this.handleTransportWriteError(sub, error);
    }
  }

  private handleTransportWriteError(sub: SubscriberRecord, error: unknown): void {
    this.transportErrorsTotal += 1;
    this.metrics.increment('event_stream_transport_errors_total', 1);
    this.logger.error('event_stream.transport_write_error', {
      subscriberId: sub.id,
      error: error instanceof Error ? error.message : String(error),
    });
    this.removeSubscriber(sub, 'transport_error');
  }

  private startHeartbeatLoop(): void {
    this.heartbeatTimer = setInterval(() => {
      this.sendHeartbeats();
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  private parseHttpRequest(req: IncomingMessage): {
    afterSeq?: number;
    filter: StreamFilter;
    traceId?: string;
  } {
    const rawUrl = req.url ?? '/';
    const url = new URL(rawUrl, 'http://localhost');
    const params = url.searchParams;

    const listParam = (key: string): string[] | undefined => {
      const all = params.getAll(key);
      if (all.length === 0) return undefined;
      const expanded: string[] = [];
      for (const entry of all) {
        for (const piece of entry.split(',')) {
          const trimmed = piece.trim();
          if (trimmed.length > 0) expanded.push(trimmed);
        }
      }
      return expanded.length > 0 ? expanded : undefined;
    };

    const rawAfterSeq =
      params.get('afterSeq') ??
      params.get('cursor') ??
      (typeof req.headers['last-event-id'] === 'string'
        ? req.headers['last-event-id']
        : undefined);

    let afterSeq: number | undefined;
    if (rawAfterSeq !== undefined && rawAfterSeq !== '') {
      if (!/^\d+$/.test(rawAfterSeq.trim())) {
        throw new EventStreamError(
          'INVALID_CURSOR',
          'afterSeq / Last-Event-ID must be a non-negative integer',
          400,
        );
      }
      afterSeq = Number(rawAfterSeq.trim());
    }

    const rawMinLedger = params.get('minLedger');
    let minLedger: number | undefined;
    if (rawMinLedger !== null && rawMinLedger !== '') {
      if (!/^\d+$/.test(rawMinLedger.trim())) {
        throw new EventStreamError('INVALID_FILTER', 'minLedger must be a non-negative integer', 400);
      }
      minLedger = Number(rawMinLedger.trim());
    }

    const traceHeader = req.headers['x-trace-id'] ?? req.headers['traceparent'];
    const traceId = Array.isArray(traceHeader) ? traceHeader[0] : traceHeader;

    return {
      afterSeq,
      traceId,
      filter: {
        types: listParam('types') ?? listParam('type'),
        contracts: listParam('contracts') ?? listParam('contract'),
        accounts: listParam('accounts') ?? listParam('account'),
        assets: listParam('assets') ?? listParam('asset'),
        modules: listParam('modules') ?? listParam('module'),
        actions: listParam('actions') ?? listParam('action'),
        severities: (listParam('severities') ?? listParam('severity')) as
          | StreamSeverity[]
          | undefined,
        minLedger,
      },
    };
  }

  private writeHttpJsonError(
    res: ServerResponse,
    status: number,
    code: string,
    message: string,
  ): void {
    if (res.headersSent || res.destroyed || res.writableEnded) return;
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: { code, message } }));
  }
}

export function createEventStreamService(options?: EventStreamOptions): EventStreamService {
  return new EventStreamService(options);
}
