/**
 * packages/keeper-sdk/src/stream.ts
 *
 * Bounded, cursor-resumable, low-latency event streaming client for StellarLend
 * keepers and liquidation bots.
 *
 * Designed to eliminate multi-second REST polling latency and blind WebSocket
 * reconnect loops via:
 *   - Pluggable SSE, WebSocket, and direct in-memory transports.
 *   - Bounded inbound coalescing ring buffer (`coalesceKey`) + explicit overflow policies.
 *   - Bounded deduplication ring across stream reconnects and fallback polls.
 *   - Monotonic cursor checkpointing (`afterSeq`) + automatic `resync_required` hooks.
 *   - Heartbeat staleness watchdog + capped exponential backoff with jitter.
 *   - Bounded fallback polling only while disconnected beyond `activateAfterMs`.
 *   - Structured logging, metrics, and tracing hooks.
 */

export type StreamSeverity = 'info' | 'warning' | 'critical';
export type OverflowPolicy = 'drop_oldest' | 'drop_newest' | 'error';
export type KeeperStreamState =
  | 'idle'
  | 'connecting'
  | 'streaming'
  | 'reconnecting'
  | 'closed';

export type KeeperStreamErrorCode =
  | 'INVALID_OPTIONS'
  | 'TRANSPORT_ERROR'
  | 'HEARTBEAT_TIMEOUT'
  | 'BACKPRESSURE_OVERFLOW'
  | 'MAX_RECONNECTS_EXCEEDED'
  | 'FRAME_TOO_LARGE'
  | 'RESYNC_REQUIRED'
  | 'STREAM_CLOSED';

export class KeeperStreamError extends Error {
  readonly code: KeeperStreamErrorCode;
  readonly retryable: boolean;
  readonly details: Record<string, unknown>;

  constructor(
    code: KeeperStreamErrorCode,
    message: string,
    options: { retryable?: boolean; details?: Record<string, unknown>; cause?: unknown } = {},
  ) {
    super(message);
    this.name = 'KeeperStreamError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.details = options.details ?? {};
    if (options.cause !== undefined) {
      (this as { cause?: unknown }).cause = options.cause;
    }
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
  coalesceKey?: string;
  payload: TPayload;
}

export interface StreamSequencedEvent<TPayload = Record<string, unknown>> {
  seq: number;
  emittedAt: number;
  event: StreamEvent<TPayload>;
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

export interface ReconnectOptions {
  enabled?: boolean;
  /** Maximum consecutive reconnect attempts before giving up (default Infinity). */
  maxAttempts?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  multiplier?: number;
  /** Fractional jitter in [0, 1] applied downward from the capped backoff (default 0.2). */
  jitterFactor?: number;
}

export interface FallbackPollOptions<TPayload = Record<string, unknown>> {
  poll: (
    afterSeq: number | null,
    signal: AbortSignal,
  ) => Promise<ReadonlyArray<StreamSequencedEvent<TPayload> | StreamEvent<TPayload>>>;
  /** Minimum delay between completed poll cycles (default 5000). */
  intervalMs?: number;
  /** Activate fallback polling after remaining disconnected this many ms (default 3000). */
  activateAfterMs?: number;
}

export interface CursorCheckpointStore {
  load(): number | null | Promise<number | null>;
  save(seq: number): void | Promise<void>;
}

export interface ResyncInfo {
  requestedAfterSeq: number;
  oldestAvailableSeq: number;
  latestSeq: number;
  reason: 'cursor_evicted' | 'cursor_ahead';
}

export interface ResyncResult {
  resumeFromSeq?: number;
}

export interface DeliveryMeta {
  seq: number;
  emittedAt: number;
  source: 'stream' | 'fallback_poll';
}

export interface KeeperStreamMessage<TPayload = Record<string, unknown>> {
  event: StreamEvent<TPayload>;
  meta: DeliveryMeta;
}

export type KeeperStreamHandler<TPayload = Record<string, unknown>> = (
  event: StreamEvent<TPayload>,
  meta: DeliveryMeta,
) => void | Promise<void>;

export interface StreamConnectParams {
  filter?: StreamFilter;
  afterSeq?: number | null;
  signal: AbortSignal;
}

export interface StreamTransportConnection<TPayload = Record<string, unknown>> {
  onFrame(listener: (frame: StreamServerFrame<TPayload>) => void): () => void;
  onError(listener: (error: Error) => void): () => void;
  onClose(listener: (reason?: string) => void): () => void;
  close(reason?: string): void | Promise<void>;
}

export interface StreamTransport<TPayload = Record<string, unknown>> {
  readonly name: string;
  connect(params: StreamConnectParams): Promise<StreamTransportConnection<TPayload>>;
}

export interface KeeperStreamClock {
  nowMilliseconds(): number;
}

export interface KeeperStreamLogger {
  debug?(event: string, fields?: Readonly<Record<string, unknown>>): void;
  info(event: string, fields?: Readonly<Record<string, unknown>>): void;
  warn(event: string, fields?: Readonly<Record<string, unknown>>): void;
  error(event: string, fields?: Readonly<Record<string, unknown>>): void;
}

export interface KeeperStreamMetrics {
  increment(name: string, value?: number, labels?: Readonly<Record<string, string>>): void;
  gauge?(name: string, value: number, labels?: Readonly<Record<string, string>>): void;
  observe?(name: string, value: number, labels?: Readonly<Record<string, string>>): void;
}

export interface KeeperStreamSpan {
  end?(status?: 'ok' | 'error', errorMessage?: string): void;
}

export interface KeeperStreamTracer {
  startSpan(
    name: string,
    attributes?: Readonly<Record<string, string | number | boolean | undefined>>,
  ): KeeperStreamSpan;
}

export interface LatencySummary {
  samples: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

export interface KeeperStreamStats {
  state: KeeperStreamState;
  transport: string;
  lastSeq: number | null;
  cursorSeq: number | null;
  queueDepth: number;
  maxQueueSize: number;
  reconnectAttempts: number;
  reconnectsTotal: number;
  eventsReceivedTotal: number;
  eventsProcessedTotal: number;
  eventsDroppedTotal: number;
  eventsCoalescedTotal: number;
  duplicatesSkippedTotal: number;
  batchesReceivedTotal: number;
  heartbeatsReceivedTotal: number;
  heartbeatTimeoutsTotal: number;
  resyncsTotal: number;
  fallbackPollsTotal: number;
  fallbackEventsTotal: number;
  handlerErrorsTotal: number;
  endToEndLatencyMs: LatencySummary;
  handlerLatencyMs: LatencySummary;
}

export interface KeeperStreamOptions<TPayload = Record<string, unknown>> {
  transport: StreamTransport<TPayload>;
  filter?: StreamFilter;
  /** Explicit starting cursor; overrides `checkpoint.load()` when provided. */
  initialAfterSeq?: number | null;
  checkpoint?: CursorCheckpointStore;
  /** Bounded inbound queue size before applying `overflowPolicy` (default 512). */
  maxQueueSize?: number;
  overflowPolicy?: OverflowPolicy;
  /** Collapse queued updates sharing `event.coalesceKey` in O(1) (default true). */
  coalesceByKey?: boolean;
  /** Bounded deduplication window across reconnects/fallback polls (default 4096). */
  dedupeWindowSize?: number;
  /** Reconnect after this many ms without any server frame; 0 disables (default 30000). */
  heartbeatTimeoutMs?: number;
  reconnect?: ReconnectOptions;
  fallbackPoll?: FallbackPollOptions<TPayload>;
  onResync?: (info: ResyncInfo) => void | ResyncResult | Promise<void | ResyncResult>;
  /** Wait in `start()` until the initial stream connection succeeds or retries exhaust (default true). */
  waitForInitialConnect?: boolean;
  /** Bounded sample window for latency percentiles (default 256). */
  latencyWindowSize?: number;
  clock?: KeeperStreamClock;
  logger?: KeeperStreamLogger;
  metrics?: KeeperStreamMetrics;
  tracer?: KeeperStreamTracer;
  random?: () => number;
}

// ── Default Noop Dependencies ─────────────────────────────────────────────────

const defaultClock: KeeperStreamClock = {
  nowMilliseconds: () => Date.now(),
};

const noopLogger: KeeperStreamLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

const noopMetrics: KeeperStreamMetrics = {
  increment: () => undefined,
  gauge: () => undefined,
  observe: () => undefined,
};

// ── Bounded Helper Structures ─────────────────────────────────────────────────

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

  summary(): LatencySummary {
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
  private readonly seen = new Set<string>();
  private readonly ring: Array<string | undefined>;
  private head = 0;
  private count = 0;

  constructor(private readonly capacity: number) {
    this.ring = new Array<string | undefined>(capacity);
  }

  hasOrAdd(key: string): boolean {
    if (this.capacity === 0) return false;
    if (this.seen.has(key)) return true;

    if (this.count < this.capacity) {
      const tail = (this.head + this.count) % this.capacity;
      this.ring[tail] = key;
      this.count += 1;
    } else {
      const evicted = this.ring[this.head];
      if (evicted !== undefined) this.seen.delete(evicted);
      this.ring[this.head] = key;
      this.head = (this.head + 1) % this.capacity;
    }
    this.seen.add(key);
    return false;
  }

  clear(): void {
    this.seen.clear();
    this.ring.fill(undefined);
    this.head = 0;
    this.count = 0;
  }
}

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

  enqueue(item: T, coalesce: boolean): 'enqueued' | 'coalesced' | 'full' {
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

  clear(): void {
    this.slots.fill(undefined);
    this.keySlots.clear();
    this.head = 0;
    this.count = 0;
  }
}

// ── URL, Backoff & Checkpoint Helpers ─────────────────────────────────────────

export function buildStreamQueryParams(
  filter?: StreamFilter,
  afterSeq?: number | null,
): URLSearchParams {
  const params = new URLSearchParams();
  if (afterSeq !== undefined && afterSeq !== null) {
    params.set('afterSeq', String(afterSeq));
  }
  if (!filter) return params;

  const setList = (key: string, values?: readonly string[]) => {
    if (!values || values.length === 0) return;
    const cleaned = values.map((v) => v.trim()).filter((v) => v.length > 0);
    if (cleaned.length > 0) {
      params.set(key, cleaned.join(','));
    }
  };

  setList('types', filter.types);
  setList('contracts', filter.contracts);
  setList('accounts', filter.accounts);
  setList('assets', filter.assets);
  setList('modules', filter.modules);
  setList('actions', filter.actions);
  setList('severities', filter.severities);
  if (filter.minLedger !== undefined) {
    params.set('minLedger', String(filter.minLedger));
  }
  return params;
}

export function buildStreamUrl(
  baseUrl: string,
  filter?: StreamFilter,
  afterSeq?: number | null,
): string {
  const params = buildStreamQueryParams(filter, afterSeq);
  const query = params.toString();
  if (query.length === 0) return baseUrl;
  const sep = baseUrl.includes('?') ? (baseUrl.endsWith('?') || baseUrl.endsWith('&') ? '' : '&') : '?';
  return `${baseUrl}${sep}${query}`;
}

export interface NormalizedReconnectOptions {
  enabled: boolean;
  maxAttempts: number;
  initialDelayMs: number;
  maxDelayMs: number;
  multiplier: number;
  jitterFactor: number;
}

export function computeReconnectDelayMs(
  policy: NormalizedReconnectOptions,
  attempt: number,
  random: () => number = Math.random,
): number {
  const safeAttempt = Math.max(1, attempt);
  const uncapped = policy.initialDelayMs * Math.pow(policy.multiplier, safeAttempt - 1);
  const capped = Math.min(policy.maxDelayMs, Number.isFinite(uncapped) ? uncapped : policy.maxDelayMs);
  if (policy.jitterFactor <= 0) return Math.round(capped);
  const minDelay = capped * (1 - policy.jitterFactor);
  const r = Math.min(1, Math.max(0, random()));
  return Math.round(minDelay + (capped - minDelay) * r);
}

export function createMemoryCheckpointStore(
  initialSeq: number | null = null,
): CursorCheckpointStore {
  let savedSeq: number | null = initialSeq;
  return {
    load: () => savedSeq,
    save: (seq: number) => {
      savedSeq = seq;
    },
  };
}

// ── Connection Event Multiplexer Helper ───────────────────────────────────────

function createBufferedConnection<TPayload = Record<string, unknown>>(): {
  connection: StreamTransportConnection<TPayload>;
  emitFrame: (frame: StreamServerFrame<TPayload>) => void;
  emitError: (error: Error) => void;
  emitClose: (reason?: string) => void;
  setTeardown: (fn: (reason?: string) => void | Promise<void>) => void;
} {
  const frameListeners = new Set<(frame: StreamServerFrame<TPayload>) => void>();
  const errorListeners = new Set<(error: Error) => void>();
  const closeListeners = new Set<(reason?: string) => void>();
  const pendingFrames: Array<StreamServerFrame<TPayload>> = [];
  let closed = false;
  let closeReason: string | undefined;
  let teardownFn: ((reason?: string) => void | Promise<void>) | undefined;

  const connection: StreamTransportConnection<TPayload> = {
    onFrame(listener) {
      frameListeners.add(listener);
      if (pendingFrames.length > 0) {
        const flushed = pendingFrames.splice(0);
        for (const frame of flushed) {
          listener(frame);
        }
      }
      return () => {
        frameListeners.delete(listener);
      };
    },
    onError(listener) {
      errorListeners.add(listener);
      return () => {
        errorListeners.delete(listener);
      };
    },
    onClose(listener) {
      if (closed) {
        listener(closeReason);
        return () => undefined;
      }
      closeListeners.add(listener);
      return () => {
        closeListeners.delete(listener);
      };
    },
    close(reason?: string) {
      if (closed) return;
      closed = true;
      closeReason = reason;
      const fn = teardownFn;
      teardownFn = undefined;
      const result = fn ? fn(reason) : undefined;
      for (const listener of [...closeListeners]) {
        listener(reason);
      }
      frameListeners.clear();
      errorListeners.clear();
      closeListeners.clear();
      pendingFrames.length = 0;
      return result;
    },
  };

  return {
    connection,
    setTeardown: (fn) => {
      teardownFn = fn;
    },
    emitFrame: (frame) => {
      if (closed) return;
      if (frameListeners.size === 0) {
        pendingFrames.push(frame);
        return;
      }
      for (const listener of [...frameListeners]) {
        listener(frame);
      }
    },
    emitError: (error) => {
      if (closed) return;
      for (const listener of [...errorListeners]) {
        listener(error);
      }
    },
    emitClose: (reason?: string) => {
      if (closed) return;
      closed = true;
      closeReason = reason;
      for (const listener of [...closeListeners]) {
        listener(reason);
      }
      frameListeners.clear();
      errorListeners.clear();
      closeListeners.clear();
      pendingFrames.length = 0;
    },
  };
}

// ── SSE Transport ─────────────────────────────────────────────────────────────

export interface SseTransportOptions {
  url: string;
  headers?: Record<string, string>;
  fetch?: typeof globalThis.fetch;
  /** Maximum bytes buffered for a single SSE frame before aborting (default 1 MiB). */
  maxFrameBytes?: number;
}

export function createSseTransport<TPayload = Record<string, unknown>>(
  options: SseTransportOptions,
): StreamTransport<TPayload> {
  if (!options || typeof options.url !== 'string' || options.url.trim().length === 0) {
    throw new KeeperStreamError('INVALID_OPTIONS', 'SSE transport requires a non-empty url');
  }
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new KeeperStreamError(
      'INVALID_OPTIONS',
      'No fetch implementation available for SSE transport',
    );
  }
  const maxFrameBytes = options.maxFrameBytes ?? 1_048_576;
  if (!Number.isInteger(maxFrameBytes) || maxFrameBytes < 256) {
    throw new RangeError('maxFrameBytes must be an integer >= 256');
  }

  return {
    name: 'sse',
    async connect(params: StreamConnectParams): Promise<StreamTransportConnection<TPayload>> {
      const requestUrl = buildStreamUrl(options.url, params.filter, params.afterSeq);
      const headers: Record<string, string> = {
        Accept: 'text/event-stream',
        'Cache-Control': 'no-cache',
        ...(options.headers ?? {}),
      };
      if (params.afterSeq !== undefined && params.afterSeq !== null) {
        headers['Last-Event-ID'] = String(params.afterSeq);
      }

      const abortController = new AbortController();
      const onExternalAbort = () => abortController.abort();
      if (params.signal.aborted) {
        abortController.abort();
      } else {
        params.signal.addEventListener('abort', onExternalAbort, { once: true });
      }

      let response: Response;
      try {
        response = await fetchImpl(requestUrl, {
          method: 'GET',
          headers,
          signal: abortController.signal,
        });
      } catch (error) {
        params.signal.removeEventListener('abort', onExternalAbort);
        throw new KeeperStreamError('TRANSPORT_ERROR', 'SSE fetch connection failed', {
          retryable: !params.signal.aborted,
          cause: error,
        });
      }

      if (!response.ok) {
        params.signal.removeEventListener('abort', onExternalAbort);
        const retryable = response.status === 429 || response.status >= 500;
        try {
          await response.body?.cancel();
        } catch {
          // Ignore body cancel failure on error response.
        }
        throw new KeeperStreamError(
          'TRANSPORT_ERROR',
          `SSE endpoint returned HTTP ${response.status}`,
          {
            retryable,
            details: { status: response.status, url: requestUrl },
          },
        );
      }

      if (!response.body) {
        params.signal.removeEventListener('abort', onExternalAbort);
        throw new KeeperStreamError('TRANSPORT_ERROR', 'SSE response missing readable body', {
          retryable: true,
        });
      }

      const reader = response.body.getReader();
      const mux = createBufferedConnection<TPayload>();
      let stopped = false;

      mux.setTeardown(async () => {
        stopped = true;
        params.signal.removeEventListener('abort', onExternalAbort);
        abortController.abort();
        try {
          await reader.cancel();
        } catch {
          // Ignore cancel errors during teardown.
        }
      });

      const pump = async () => {
        const decoder = new TextDecoder('utf-8');
        let lineBuffer = '';
        let dataLines: string[] = [];
        let dataBytes = 0;
        let eventName = '';
        let eventId = '';

        const dispatchEvent = () => {
          if (dataLines.length === 0 && eventName.length === 0) {
            eventId = '';
            dataBytes = 0;
            return;
          }
          const rawData = dataLines.join('\n');
          const curEvent = eventName;
          const curId = eventId;
          dataLines = [];
          dataBytes = 0;
          eventName = '';
          eventId = '';

          if (rawData.length === 0) {
            return;
          }

          let parsed: StreamServerFrame<TPayload>;
          try {
            const payload = JSON.parse(rawData) as Record<string, unknown>;
            if (typeof payload.kind === 'string') {
              parsed = payload as unknown as StreamServerFrame<TPayload>;
            } else if (curEvent === 'heartbeat') {
              parsed = {
                kind: 'heartbeat',
                seq: Number(curId || payload.seq || 0),
                emittedAt: Number(payload.emittedAt || Date.now()),
              };
            } else {
              parsed = {
                kind: 'event',
                seq: Number(curId || payload.seq || 0),
                emittedAt: Number(payload.emittedAt || Date.now()),
                event: payload as unknown as StreamEvent<TPayload>,
              };
            }
          } catch (error) {
            mux.emitError(
              new KeeperStreamError('TRANSPORT_ERROR', 'Malformed JSON in SSE frame', {
                retryable: true,
                cause: error,
              }),
            );
            return;
          }

          mux.emitFrame(parsed);
        };

        const processLine = (rawLine: string) => {
          const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
          if (line.length === 0) {
            dispatchEvent();
            return;
          }
          if (line.startsWith(':')) {
            // Comment keepalive line — surface synthetic heartbeat so watchdog stays fresh.
            mux.emitFrame({
              kind: 'heartbeat',
              seq: params.afterSeq ?? 0,
              emittedAt: Date.now(),
            });
            return;
          }
          const colonIdx = line.indexOf(':');
          const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
          let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
          if (value.startsWith(' ')) value = value.slice(1);

          if (field === 'data') {
            dataLines.push(value);
            dataBytes += value.length + 1;
            if (dataBytes > maxFrameBytes) {
              throw new KeeperStreamError(
                'FRAME_TOO_LARGE',
                `SSE frame exceeded maxFrameBytes (${maxFrameBytes})`,
                { retryable: false, details: { maxFrameBytes } },
              );
            }
          } else if (field === 'event') {
            eventName = value;
          } else if (field === 'id') {
            eventId = value;
          }
        };

        try {
          while (!stopped) {
            const { done, value } = await reader.read();
            if (done) {
              lineBuffer += decoder.decode();
              if (lineBuffer.length > 0) {
                processLine(lineBuffer);
                lineBuffer = '';
              }
              dispatchEvent();
              break;
            }

            const textChunk = decoder.decode(value, { stream: true });
            lineBuffer += textChunk;
            let nlIndex = lineBuffer.indexOf('\n');
            while (nlIndex !== -1) {
              const line = lineBuffer.slice(0, nlIndex);
              lineBuffer = lineBuffer.slice(nlIndex + 1);
              processLine(line);
              nlIndex = lineBuffer.indexOf('\n');
            }

            if (lineBuffer.length + dataBytes > maxFrameBytes) {
              throw new KeeperStreamError(
                'FRAME_TOO_LARGE',
                `SSE frame exceeded maxFrameBytes (${maxFrameBytes})`,
                { retryable: false, details: { maxFrameBytes } },
              );
            }
          }
        } catch (error) {
          if (error instanceof KeeperStreamError && error.code === 'FRAME_TOO_LARGE') {
            mux.emitError(error);
          } else if (!stopped && !abortController.signal.aborted) {
            mux.emitError(
              new KeeperStreamError('TRANSPORT_ERROR', 'SSE stream read error', {
                retryable: true,
                cause: error,
              }),
            );
          }
        } finally {
          params.signal.removeEventListener('abort', onExternalAbort);
          if (!stopped) {
            mux.emitClose('sse_ended');
          }
        }
      };

      // Schedule reader pump after returning connection so caller listeners attach first.
      queueMicrotask(() => {
        if (!stopped) void pump();
      });

      return mux.connection;
    },
  };
}

// ── WebSocket Transport ───────────────────────────────────────────────────────

export interface WebSocketLike {
  send?(data: string): void;
  close(code?: number, reason?: string): void;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
  addEventListener?(event: string, listener: (ev: unknown) => void): void;
  removeEventListener?(event: string, listener: (ev: unknown) => void): void;
  readyState?: number;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface WebSocketTransportOptions {
  url: string;
  /** Optional custom factory (e.g. `new WebSocket(url, { headers })` from `ws`). */
  createWebSocket?: WebSocketFactory;
  maxFrameBytes?: number;
}

export function createWebSocketTransport<TPayload = Record<string, unknown>>(
  options: WebSocketTransportOptions,
): StreamTransport<TPayload> {
  if (!options || typeof options.url !== 'string' || options.url.trim().length === 0) {
    throw new KeeperStreamError('INVALID_OPTIONS', 'WebSocket transport requires a non-empty url');
  }
  const maxFrameBytes = options.maxFrameBytes ?? 1_048_576;

  return {
    name: 'websocket',
    connect(params: StreamConnectParams): Promise<StreamTransportConnection<TPayload>> {
      const targetUrl = buildStreamUrl(options.url, params.filter, params.afterSeq);
      const factory: WebSocketFactory =
        options.createWebSocket ??
        ((u: string) => {
          const GlobalWs = (globalThis as { WebSocket?: new (url: string) => WebSocketLike })
            .WebSocket;
          if (!GlobalWs) {
            throw new KeeperStreamError(
              'INVALID_OPTIONS',
              'No global WebSocket constructor found; provide createWebSocket',
            );
          }
          return new GlobalWs(u);
        });

      const ws = factory(targetUrl);
      const mux = createBufferedConnection<TPayload>();

      return new Promise<StreamTransportConnection<TPayload>>((resolve, reject) => {
        let opened = false;
        let settled = false;

        const parseAndDispatch = (raw: unknown) => {
          let text: string;
          if (typeof raw === 'string') {
            text = raw;
          } else if (raw && typeof raw === 'object' && 'data' in raw) {
            const inner = (raw as { data: unknown }).data;
            text = typeof inner === 'string' ? inner : String(inner);
          } else if (raw instanceof Uint8Array) {
            text = new TextDecoder('utf-8').decode(raw);
          } else {
            text = String(raw);
          }

          if (text.length > maxFrameBytes) {
            mux.emitError(
              new KeeperStreamError(
                'FRAME_TOO_LARGE',
                `WebSocket frame exceeded maxFrameBytes (${maxFrameBytes})`,
                { retryable: false, details: { maxFrameBytes } },
              ),
            );
            ws.close(1009, 'frame_too_large');
            return;
          }

          try {
            const frame = JSON.parse(text) as StreamServerFrame<TPayload>;
            mux.emitFrame(frame);
          } catch (error) {
            mux.emitError(
              new KeeperStreamError('TRANSPORT_ERROR', 'Malformed JSON WebSocket frame', {
                retryable: true,
                cause: error,
              }),
            );
          }
        };

        const cleanupListeners = () => {
          params.signal.removeEventListener('abort', onAbort);
          if (typeof ws.off === 'function') {
            ws.off('open', onOpen);
            ws.off('message', parseAndDispatch);
            ws.off('error', onWsError);
            ws.off('close', onWsClose);
          } else if (typeof ws.removeListener === 'function') {
            ws.removeListener('open', onOpen);
            ws.removeListener('message', parseAndDispatch);
            ws.removeListener('error', onWsError);
            ws.removeListener('close', onWsClose);
          } else if (typeof ws.removeEventListener === 'function') {
            ws.removeEventListener('open', onOpen);
            ws.removeEventListener('message', parseAndDispatch);
            ws.removeEventListener('error', onWsError);
            ws.removeEventListener('close', onWsClose);
          }
        };

        const onOpen = () => {
          opened = true;
          if (params.filter || params.afterSeq !== undefined) {
            try {
              ws.send?.(
                JSON.stringify({
                  kind: 'subscribe',
                  afterSeq: params.afterSeq ?? null,
                  filter: params.filter ?? {},
                }),
              );
            } catch {
              // Ignore optional subscribe ack if server already read query params.
            }
          }
          if (!settled) {
            settled = true;
            resolve(mux.connection);
          }
        };

        const onWsError = (err: unknown) => {
          const wrapped = new KeeperStreamError('TRANSPORT_ERROR', 'WebSocket error', {
            retryable: !params.signal.aborted,
            cause: err,
          });
          if (!opened && !settled) {
            settled = true;
            cleanupListeners();
            reject(wrapped);
            return;
          }
          mux.emitError(wrapped);
        };

        const onWsClose = () => {
          cleanupListeners();
          if (!opened && !settled) {
            settled = true;
            reject(
              new KeeperStreamError('TRANSPORT_ERROR', 'WebSocket closed before opening', {
                retryable: !params.signal.aborted,
              }),
            );
            return;
          }
          mux.emitClose('websocket_closed');
        };

        const onAbort = () => {
          cleanupListeners();
          try {
            ws.close(1000, 'aborted');
          } catch {
            // Ignore close error on abort.
          }
          if (!settled) {
            settled = true;
            reject(
              new KeeperStreamError('TRANSPORT_ERROR', 'WebSocket connect aborted', {
                retryable: false,
              }),
            );
          } else {
            mux.emitClose('aborted');
          }
        };

        mux.setTeardown(() => {
          cleanupListeners();
          try {
            ws.close(1000, 'client_closed');
          } catch {
            // Ignore close errors during teardown.
          }
        });

        if (params.signal.aborted) {
          onAbort();
          return;
        }
        params.signal.addEventListener('abort', onAbort, { once: true });

        if (typeof ws.on === 'function') {
          ws.on('open', onOpen);
          ws.on('message', parseAndDispatch);
          ws.on('error', onWsError);
          ws.on('close', onWsClose);
        } else if (typeof ws.addEventListener === 'function') {
          ws.addEventListener('open', onOpen);
          ws.addEventListener('message', parseAndDispatch);
          ws.addEventListener('error', onWsError);
          ws.addEventListener('close', onWsClose);
        } else {
          settled = true;
          reject(
            new KeeperStreamError(
              'INVALID_OPTIONS',
              'WebSocket instance must support on() or addEventListener()',
            ),
          );
          return;
        }

        // If factory returned an already-open socket (readyState === 1).
        if (ws.readyState === 1) {
          onOpen();
        }
      });
    },
  };
}

// ── In-Memory Transport (Zero-Overhead Bridge to EventStreamService) ──────────

export interface InMemoryStreamSubscription {
  readonly closed?: boolean;
  unsubscribe(reason?: string): void;
}

export interface InMemoryStreamSink<TPayload = Record<string, unknown>> {
  write(frame: StreamServerFrame<TPayload>): boolean | void | Promise<boolean | void>;
  close?(reason?: string): void | Promise<void>;
}

export interface InMemoryStreamSource<TPayload = Record<string, unknown>> {
  subscribe(
    sink: InMemoryStreamSink<TPayload>,
    options?: {
      filter?: StreamFilter;
      afterSeq?: number | null;
      maxQueueSize?: number;
      coalesceByKey?: boolean;
      coalesceWindowMs?: number;
      maxBatchSize?: number;
    },
  ): InMemoryStreamSubscription;
}

export function createInMemoryTransport<TPayload = Record<string, unknown>>(
  source: InMemoryStreamSource<TPayload>,
  subscribeOptions: {
    maxQueueSize?: number;
    coalesceByKey?: boolean;
    coalesceWindowMs?: number;
    maxBatchSize?: number;
  } = {},
): StreamTransport<TPayload> {
  return {
    name: 'in_memory',
    connect(params: StreamConnectParams): Promise<StreamTransportConnection<TPayload>> {
      if (params.signal.aborted) {
        return Promise.reject(
          new KeeperStreamError('TRANSPORT_ERROR', 'In-memory connect aborted', {
            retryable: false,
          }),
        );
      }

      const mux = createBufferedConnection<TPayload>();
      let sub: InMemoryStreamSubscription;

      const onAbort = () => {
        sub?.unsubscribe('aborted');
        mux.emitClose('aborted');
      };

      try {
        sub = source.subscribe(
          {
            write: (frame) => {
              mux.emitFrame(frame);
              return true;
            },
            close: (reason) => {
              params.signal.removeEventListener('abort', onAbort);
              mux.emitClose(reason ?? 'source_closed');
            },
          },
          {
            filter: params.filter,
            afterSeq: params.afterSeq,
            ...subscribeOptions,
          },
        );
      } catch (error) {
        return Promise.reject(
          new KeeperStreamError(
            'TRANSPORT_ERROR',
            error instanceof Error ? error.message : 'In-memory subscribe failed',
            { retryable: true, cause: error },
          ),
        );
      }

      params.signal.addEventListener('abort', onAbort, { once: true });
      mux.setTeardown((reason) => {
        params.signal.removeEventListener('abort', onAbort);
        sub.unsubscribe(reason ?? 'client_closed');
      });

      return Promise.resolve(mux.connection);
    },
  };
}

// ── KeeperEventStream Client ──────────────────────────────────────────────────

interface QueuedInboundItem<TPayload> {
  event: StreamEvent<TPayload>;
  meta: DeliveryMeta;
}

interface IteratorWaiter<TPayload> {
  resolve: (result: IteratorResult<KeeperStreamMessage<TPayload>>) => void;
  reject: (error: Error) => void;
}

export class KeeperEventStream<TPayload = Record<string, unknown>>
  implements AsyncIterable<KeeperStreamMessage<TPayload>>
{
  private readonly transport: StreamTransport<TPayload>;
  private readonly filter?: StreamFilter;
  private readonly initialAfterSeq?: number | null;
  private readonly checkpoint?: CursorCheckpointStore;
  private readonly overflowPolicy: OverflowPolicy;
  private readonly coalesceByKey: boolean;
  private readonly heartbeatTimeoutMs: number;
  private readonly reconnect: NormalizedReconnectOptions;
  private readonly fallbackPoll?: {
    poll: FallbackPollOptions<TPayload>['poll'];
    intervalMs: number;
    activateAfterMs: number;
  };
  private readonly onResync?: KeeperStreamOptions<TPayload>['onResync'];
  private readonly waitForInitialConnect: boolean;
  private readonly clock: KeeperStreamClock;
  private readonly logger: KeeperStreamLogger;
  private readonly metrics: KeeperStreamMetrics;
  private readonly tracer?: KeeperStreamTracer;
  private readonly random: () => number;

  private readonly inboundQueue: CoalescingRingQueue<QueuedInboundItem<TPayload>>;
  private readonly dedupeRing: DedupeRing;
  private readonly endToEndLatencyRing: LatencyRing;
  private readonly handlerLatencyRing: LatencyRing;

  private readonly handlers = new Set<KeeperStreamHandler<TPayload>>();
  private readonly errorListeners = new Set<(error: KeeperStreamError) => void>();
  private readonly stateListeners = new Set<(state: KeeperStreamState) => void>();
  private readonly iteratorWaiters: Array<IteratorWaiter<TPayload>> = [];

  private state: KeeperStreamState = 'idle';
  private started = false;
  private iteratorActive = false;
  private iteratorTerminalError: Error | null = null;
  private activeAbortController: AbortController | null = null;
  private activeConnection: StreamTransportConnection<TPayload> | null = null;
  private connectionCloseResolve: ((reason?: string) => void) | null = null;
  private supervisorPromise: Promise<void> | null = null;
  private consumerRunning = false;
  private consumerScheduled = false;

  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  private fallbackActivateTimer: ReturnType<typeof setTimeout> | null = null;
  private fallbackPollTimer: ReturnType<typeof setTimeout> | null = null;
  private fallbackAbortController: AbortController | null = null;
  private sleepCancel: (() => void) | null = null;

  private cursorSeq: number | null = null;
  private lastProcessedSeq: number | null = null;
  private lastFrameAt = 0;
  private disconnectedSince: number | null = null;

  // Counters
  private reconnectAttempts = 0;
  private reconnectsTotal = 0;
  private eventsReceivedTotal = 0;
  private eventsProcessedTotal = 0;
  private eventsDroppedTotal = 0;
  private eventsCoalescedTotal = 0;
  private duplicatesSkippedTotal = 0;
  private batchesReceivedTotal = 0;
  private heartbeatsReceivedTotal = 0;
  private heartbeatTimeoutsTotal = 0;
  private resyncsTotal = 0;
  private fallbackPollsTotal = 0;
  private fallbackEventsTotal = 0;
  private handlerErrorsTotal = 0;

  constructor(options: KeeperStreamOptions<TPayload>) {
    if (!options || !options.transport || typeof options.transport.connect !== 'function') {
      throw new KeeperStreamError(
        'INVALID_OPTIONS',
        'KeeperEventStream requires a valid transport with connect()',
      );
    }

    const maxQueueSize = options.maxQueueSize ?? 512;
    if (!Number.isInteger(maxQueueSize) || maxQueueSize < 1) {
      throw new RangeError('maxQueueSize must be a positive integer');
    }

    const dedupeWindowSize = options.dedupeWindowSize ?? 4096;
    if (!Number.isInteger(dedupeWindowSize) || dedupeWindowSize < 0) {
      throw new RangeError('dedupeWindowSize must be a non-negative integer');
    }

    const heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 30_000;
    if (!Number.isFinite(heartbeatTimeoutMs) || heartbeatTimeoutMs < 0) {
      throw new RangeError('heartbeatTimeoutMs must be a non-negative number');
    }

    const latencyWindowSize = options.latencyWindowSize ?? 256;
    if (!Number.isInteger(latencyWindowSize) || latencyWindowSize < 0) {
      throw new RangeError('latencyWindowSize must be a non-negative integer');
    }

    this.transport = options.transport;
    this.filter = options.filter;
    this.initialAfterSeq = options.initialAfterSeq;
    this.checkpoint = options.checkpoint;
    this.overflowPolicy = options.overflowPolicy ?? 'drop_oldest';
    this.coalesceByKey = options.coalesceByKey ?? true;
    this.heartbeatTimeoutMs = heartbeatTimeoutMs;
    this.onResync = options.onResync;
    this.waitForInitialConnect = options.waitForInitialConnect ?? true;
    this.clock = options.clock ?? defaultClock;
    this.logger = options.logger ?? noopLogger;
    this.metrics = options.metrics ?? noopMetrics;
    this.tracer = options.tracer;
    this.random = options.random ?? Math.random;

    const r = options.reconnect ?? {};
    const initialDelayMs = r.initialDelayMs ?? 150;
    const maxDelayMs = r.maxDelayMs ?? 15_000;
    const multiplier = r.multiplier ?? 2;
    const jitterFactor = r.jitterFactor ?? 0.2;
    const maxAttempts = r.maxAttempts ?? Number.POSITIVE_INFINITY;

    if (initialDelayMs < 0 || maxDelayMs < 0 || multiplier < 1 || jitterFactor < 0 || jitterFactor > 1) {
      throw new RangeError('Invalid reconnect backoff configuration');
    }
    if (maxAttempts < 0) {
      throw new RangeError('reconnect.maxAttempts must be >= 0');
    }

    this.reconnect = {
      enabled: r.enabled ?? true,
      maxAttempts,
      initialDelayMs,
      maxDelayMs,
      multiplier,
      jitterFactor,
    };

    if (options.fallbackPoll) {
      if (typeof options.fallbackPoll.poll !== 'function') {
        throw new KeeperStreamError('INVALID_OPTIONS', 'fallbackPoll.poll must be a function');
      }
      this.fallbackPoll = {
        poll: options.fallbackPoll.poll,
        intervalMs: options.fallbackPoll.intervalMs ?? 5000,
        activateAfterMs: options.fallbackPoll.activateAfterMs ?? 3000,
      };
    }

    this.inboundQueue = new CoalescingRingQueue<QueuedInboundItem<TPayload>>(
      maxQueueSize,
      (item) => item.event.coalesceKey,
    );
    this.dedupeRing = new DedupeRing(dedupeWindowSize);
    this.endToEndLatencyRing = new LatencyRing(latencyWindowSize);
    this.handlerLatencyRing = new LatencyRing(latencyWindowSize);
  }

  subscribe(handler: KeeperStreamHandler<TPayload>): () => void {
    if (typeof handler !== 'function') {
      throw new TypeError('handler must be a function');
    }
    this.handlers.add(handler);
    this.scheduleConsumer();
    return () => {
      this.handlers.delete(handler);
    };
  }

  onError(listener: (error: KeeperStreamError) => void): () => void {
    this.errorListeners.add(listener);
    return () => {
      this.errorListeners.delete(listener);
    };
  }

  onStateChange(listener: (state: KeeperStreamState) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  async start(): Promise<void> {
    if (this.state === 'closed') {
      throw new KeeperStreamError('STREAM_CLOSED', 'KeeperEventStream is closed');
    }
    if (this.started) {
      return;
    }
    this.started = true;

    if (this.initialAfterSeq !== undefined) {
      this.cursorSeq = this.initialAfterSeq;
    } else if (this.checkpoint) {
      const loaded = await this.checkpoint.load();
      if (loaded !== null && loaded !== undefined) {
        this.cursorSeq = loaded;
      }
    }

    let resolveInitial!: () => void;
    let rejectInitial!: (err: unknown) => void;
    const initialReady = new Promise<void>((res, rej) => {
      resolveInitial = res;
      rejectInitial = rej;
    });

    this.supervisorPromise = this.runSupervisor(resolveInitial, rejectInitial);

    if (this.waitForInitialConnect) {
      await initialReady;
    } else {
      // Prevent unhandled rejection when caller opts into non-blocking background start.
      void initialReady.catch(() => undefined);
    }
  }

  async close(reason = 'client_closed'): Promise<void> {
    if (this.state === 'closed') return;
    this.transitionState('closed');

    this.clearHeartbeatTimer();
    this.stopFallbackPolling();
    this.sleepCancel?.();
    this.sleepCancel = null;

    this.activeAbortController?.abort();
    if (this.activeConnection) {
      try {
        await this.activeConnection.close(reason);
      } catch {
        // Ignore close failures during shutdown.
      }
      this.activeConnection = null;
    }
    this.connectionCloseResolve?.(reason);
    this.connectionCloseResolve = null;

    if (this.supervisorPromise) {
      try {
        await this.supervisorPromise;
      } catch {
        // Errors are already handled by start() / onError().
      }
      this.supervisorPromise = null;
    }

    this.inboundQueue.clear();
    this.dedupeRing.clear();

    // Resolve any active AsyncIterator waiters cleanly.
    const waiters = this.iteratorWaiters.splice(0);
    for (const waiter of waiters) {
      waiter.resolve({ value: undefined, done: true });
    }
    this.iteratorActive = false;

    this.logger.info('keeper_stream.closed', {
      reason,
      lastSeq: this.lastProcessedSeq,
      cursorSeq: this.cursorSeq,
    });
  }

  getStats(): KeeperStreamStats {
    return {
      state: this.state,
      transport: this.transport.name,
      lastSeq: this.lastProcessedSeq,
      cursorSeq: this.cursorSeq,
      queueDepth: this.inboundQueue.size,
      maxQueueSize: this.inboundQueue.capacity,
      reconnectAttempts: this.reconnectAttempts,
      reconnectsTotal: this.reconnectsTotal,
      eventsReceivedTotal: this.eventsReceivedTotal,
      eventsProcessedTotal: this.eventsProcessedTotal,
      eventsDroppedTotal: this.eventsDroppedTotal,
      eventsCoalescedTotal: this.eventsCoalescedTotal,
      duplicatesSkippedTotal: this.duplicatesSkippedTotal,
      batchesReceivedTotal: this.batchesReceivedTotal,
      heartbeatsReceivedTotal: this.heartbeatsReceivedTotal,
      heartbeatTimeoutsTotal: this.heartbeatTimeoutsTotal,
      resyncsTotal: this.resyncsTotal,
      fallbackPollsTotal: this.fallbackPollsTotal,
      fallbackEventsTotal: this.fallbackEventsTotal,
      handlerErrorsTotal: this.handlerErrorsTotal,
      endToEndLatencyMs: this.endToEndLatencyRing.summary(),
      handlerLatencyMs: this.handlerLatencyRing.summary(),
    };
  }

  [Symbol.asyncIterator](): AsyncIterator<KeeperStreamMessage<TPayload>> {
    if (this.iteratorActive) {
      throw new KeeperStreamError(
        'INVALID_OPTIONS',
        'KeeperEventStream supports a single active AsyncIterator consumer at a time',
      );
    }
    this.iteratorActive = true;
    this.iteratorTerminalError = null;

    return {
      next: (): Promise<IteratorResult<KeeperStreamMessage<TPayload>>> => {
        if (this.iteratorTerminalError) {
          const err = this.iteratorTerminalError;
          this.iteratorTerminalError = null;
          this.iteratorActive = false;
          return Promise.reject(err);
        }
        if (this.inboundQueue.size > 0) {
          const next = this.inboundQueue.dequeue()!;
          this.metrics.gauge?.('keeper_stream_queue_depth', this.inboundQueue.size);
          this.eventsProcessedTotal += 1;
          this.metrics.increment('keeper_stream_events_processed_total', 1);
          void this.commitProcessedSeq(next.meta.seq);
          return Promise.resolve({ value: next, done: false });
        }
        if (this.state === 'closed') {
          this.iteratorActive = false;
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise<IteratorResult<KeeperStreamMessage<TPayload>>>((resolve, reject) => {
          this.iteratorWaiters.push({ resolve, reject });
        });
      },
      return: async (): Promise<IteratorResult<KeeperStreamMessage<TPayload>>> => {
        this.iteratorActive = false;
        const waiters = this.iteratorWaiters.splice(0);
        for (const waiter of waiters) {
          waiter.resolve({ value: undefined, done: true });
        }
        await this.close('iterator_returned');
        return { value: undefined, done: true };
      },
    };
  }

  // ── Connection Supervisor Loop ──────────────────────────────────────────────

  private async runSupervisor(
    resolveInitial: () => void,
    rejectInitial: (err: unknown) => void,
  ): Promise<void> {
    let initialSettled = false;
    let consecutiveFailures = 0;

    const settleInitialSuccess = () => {
      if (!initialSettled) {
        initialSettled = true;
        resolveInitial();
      }
    };
    const settleInitialFailure = (err: unknown) => {
      if (!initialSettled) {
        initialSettled = true;
        rejectInitial(err);
      }
    };

    while (!this.isClosed()) {
      const isReconnect = consecutiveFailures > 0 || this.reconnectsTotal > 0;
      this.transitionState(isReconnect ? 'reconnecting' : 'connecting');

      if (this.disconnectedSince === null && isReconnect) {
        this.disconnectedSince = this.clock.nowMilliseconds();
        this.scheduleFallbackPolling();
      }

      const abortController = new AbortController();
      this.activeAbortController = abortController;

      const span = this.tracer?.startSpan('keeper_stream.connect', {
        transport: this.transport.name,
        afterSeq: this.cursorSeq ?? undefined,
        attempt: consecutiveFailures + 1,
      });

      let connection: StreamTransportConnection<TPayload>;
      try {
        connection = await this.transport.connect({
          filter: this.filter,
          afterSeq: this.cursorSeq,
          signal: abortController.signal,
        });
        span?.end?.('ok');
      } catch (error) {
        span?.end?.('error', error instanceof Error ? error.message : String(error));
        if (this.isClosed()) {
          settleInitialFailure(new KeeperStreamError('STREAM_CLOSED', 'Stream closed'));
          return;
        }

        const streamErr = this.toStreamError(error, 'TRANSPORT_ERROR');
        this.emitError(streamErr);

        if (!streamErr.retryable || !this.reconnect.enabled) {
          settleInitialFailure(streamErr);
          this.failIterator(streamErr);
          this.transitionState('closed');
          return;
        }

        consecutiveFailures += 1;
        this.reconnectAttempts = consecutiveFailures;
        if (consecutiveFailures > this.reconnect.maxAttempts) {
          const exhausted = new KeeperStreamError(
            'MAX_RECONNECTS_EXCEEDED',
            `Exceeded max reconnect attempts (${this.reconnect.maxAttempts})`,
            { retryable: false, cause: streamErr },
          );
          this.emitError(exhausted);
          settleInitialFailure(exhausted);
          this.failIterator(exhausted);
          this.transitionState('closed');
          return;
        }

        if (this.disconnectedSince === null) {
          this.disconnectedSince = this.clock.nowMilliseconds();
          this.scheduleFallbackPolling();
        }
        this.transitionState('reconnecting');

        const delayMs = computeReconnectDelayMs(this.reconnect, consecutiveFailures, this.random);
        this.reconnectsTotal += 1;
        this.metrics.increment('keeper_stream_reconnects_total', 1, {
          reason: streamErr.code,
        });
        this.logger.warn('keeper_stream.reconnect_scheduled', {
          attempt: consecutiveFailures,
          delayMs,
          cursorSeq: this.cursorSeq,
          error: streamErr.message,
        });

        const slept = await this.cancellableSleep(delayMs);
        if (!slept || this.isClosed()) {
          settleInitialFailure(new KeeperStreamError('STREAM_CLOSED', 'Stream closed'));
          return;
        }
        continue;
      }

      if (this.isClosed()) {
        try {
          await connection.close('stream_closed');
        } catch {
          // Ignore close error on closed stream.
        }
        settleInitialFailure(new KeeperStreamError('STREAM_CLOSED', 'Stream closed'));
        return;
      }

      // Connected!
      this.activeConnection = connection;
      consecutiveFailures = 0;
      this.reconnectAttempts = 0;
      this.disconnectedSince = null;
      this.stopFallbackPolling();
      this.lastFrameAt = this.clock.nowMilliseconds();
      this.transitionState('streaming');
      settleInitialSuccess();
      this.resetHeartbeatTimer();

      const closeReason = await this.consumeConnection(connection);

      this.clearHeartbeatTimer();
      this.activeConnection = null;

      if (this.isClosed()) {
        return;
      }

      if (!this.reconnect.enabled) {
        const closedErr = new KeeperStreamError(
          'TRANSPORT_ERROR',
          `Stream connection ended (${closeReason ?? 'unknown'})`,
          { retryable: false },
        );
        this.emitError(closedErr);
        this.failIterator(closedErr);
        this.transitionState('closed');
        return;
      }

      consecutiveFailures += 1;
      this.reconnectAttempts = consecutiveFailures;
      if (consecutiveFailures > this.reconnect.maxAttempts) {
        const exhausted = new KeeperStreamError(
          'MAX_RECONNECTS_EXCEEDED',
          `Exceeded max reconnect attempts (${this.reconnect.maxAttempts})`,
          { retryable: false },
        );
        this.emitError(exhausted);
        this.failIterator(exhausted);
        this.transitionState('closed');
        return;
      }

      this.transitionState('reconnecting');
      this.disconnectedSince = this.clock.nowMilliseconds();
      this.scheduleFallbackPolling();
      const delayMs = computeReconnectDelayMs(this.reconnect, consecutiveFailures, this.random);
      this.reconnectsTotal += 1;
      this.metrics.increment('keeper_stream_reconnects_total', 1, {
        reason: closeReason ?? 'disconnect',
      });
      this.logger.warn('keeper_stream.connection_lost_reconnecting', {
        reason: closeReason,
        attempt: consecutiveFailures,
        delayMs,
        cursorSeq: this.cursorSeq,
      });

      const slept = await this.cancellableSleep(delayMs);
      if (!slept || this.isClosed()) {
        return;
      }
    }
  }

  private consumeConnection(
    connection: StreamTransportConnection<TPayload>,
  ): Promise<string | undefined> {
    return new Promise<string | undefined>((resolve) => {
      let finished = false;
      const finish = (reason?: string) => {
        if (finished) return;
        finished = true;
        this.connectionCloseResolve = null;
        offFrame();
        offError();
        offClose();
        resolve(reason);
      };

      this.connectionCloseResolve = finish;

      const offFrame = connection.onFrame((frame) => {
        this.lastFrameAt = this.clock.nowMilliseconds();
        this.resetHeartbeatTimer();
        void this.handleServerFrame(frame, connection);
      });

      const offError = connection.onError((err) => {
        const streamErr = this.toStreamError(err, 'TRANSPORT_ERROR');
        this.emitError(streamErr);
        if (!streamErr.retryable) {
          void connection.close('non_retryable_error');
          finish('non_retryable_error');
        }
      });

      const offClose = connection.onClose((reason) => {
        finish(reason);
      });
    });
  }

  // ── Inbound Frame Handling ──────────────────────────────────────────────────

  private async handleServerFrame(
    frame: StreamServerFrame<TPayload>,
    connection: StreamTransportConnection<TPayload>,
  ): Promise<void> {
    if (this.state === 'closed') return;

    switch (frame.kind) {
      case 'event': {
        this.acceptEvent(frame.seq, frame.emittedAt, frame.event, 'stream');
        break;
      }
      case 'batch': {
        this.batchesReceivedTotal += 1;
        this.metrics.increment('keeper_stream_batches_received_total', 1);
        for (const item of frame.events) {
          this.acceptEvent(item.seq, item.emittedAt, item.event, 'stream');
        }
        break;
      }
      case 'heartbeat': {
        this.heartbeatsReceivedTotal += 1;
        this.metrics.increment('keeper_stream_heartbeats_received_total', 1);
        if (typeof frame.seq === 'number' && frame.seq > (this.cursorSeq ?? 0)) {
          // Only advance cursor on heartbeat if we have no pending unread events behind it;
          // if the client already started at 0 or caught up, keep cursor fresh.
          if (this.cursorSeq !== null) {
            this.cursorSeq = Math.max(this.cursorSeq, frame.seq);
          }
        }
        break;
      }
      case 'resync_required': {
        this.resyncsTotal += 1;
        this.metrics.increment('keeper_stream_resyncs_total', 1, { reason: frame.reason });
        this.logger.warn('keeper_stream.resync_required', {
          requestedAfterSeq: frame.requestedAfterSeq,
          oldestAvailableSeq: frame.oldestAvailableSeq,
          latestSeq: frame.latestSeq,
          reason: frame.reason,
        });

        let nextCursor =
          frame.reason === 'cursor_ahead'
            ? frame.latestSeq
            : Math.max(0, frame.oldestAvailableSeq - 1);
        let needsReplayReconnect = false;

        if (this.onResync) {
          try {
            const res = await this.onResync({
              requestedAfterSeq: frame.requestedAfterSeq,
              oldestAvailableSeq: frame.oldestAvailableSeq,
              latestSeq: frame.latestSeq,
              reason: frame.reason,
            });
            if (res && typeof res.resumeFromSeq === 'number') {
              nextCursor = res.resumeFromSeq;
              if (res.resumeFromSeq < frame.latestSeq) {
                needsReplayReconnect = true;
              }
            }
          } catch (error) {
            this.emitError(this.toStreamError(error, 'RESYNC_REQUIRED'));
          }
        } else {
          this.emitError(
            new KeeperStreamError(
              'RESYNC_REQUIRED',
              `Server requested cursor resync (${frame.reason})`,
              {
                retryable: true,
                details: {
                  requestedAfterSeq: frame.requestedAfterSeq,
                  oldestAvailableSeq: frame.oldestAvailableSeq,
                  latestSeq: frame.latestSeq,
                  reason: frame.reason,
                },
              },
            ),
          );
        }

        this.cursorSeq = nextCursor;
        if (needsReplayReconnect) {
          await connection.close('resync_replay');
        }
        break;
      }
      case 'error': {
        const streamErr = new KeeperStreamError('TRANSPORT_ERROR', frame.message, {
          retryable: frame.retryable,
          details: { serverCode: frame.code },
        });
        this.emitError(streamErr);
        if (frame.retryable) {
          await connection.close('server_error_frame');
        }
        break;
      }
    }
  }

  private acceptEvent(
    seq: number,
    emittedAt: number,
    event: StreamEvent<TPayload>,
    source: 'stream' | 'fallback_poll',
  ): void {
    const now = this.clock.nowMilliseconds();
    const dedupeKey = event.id;

    if (this.dedupeRing.hasOrAdd(dedupeKey)) {
      this.duplicatesSkippedTotal += 1;
      this.metrics.increment('keeper_stream_duplicates_skipped_total', 1, { source });
      if (source === 'stream') {
        this.cursorSeq = this.cursorSeq === null ? seq : Math.max(this.cursorSeq, seq);
      }
      return;
    }

    this.eventsReceivedTotal += 1;
    if (source === 'fallback_poll') {
      this.fallbackEventsTotal += 1;
    }
    this.metrics.increment('keeper_stream_events_received_total', 1, { source });

    if (Number.isFinite(event.timestamp) && event.timestamp >= 0) {
      const e2eMs = Math.max(0, now - event.timestamp);
      this.endToEndLatencyRing.record(e2eMs);
      this.metrics.observe?.('keeper_stream_e2e_latency_ms', e2eMs);
    }

    if (source === 'stream' || seq > (this.cursorSeq ?? -1)) {
      this.cursorSeq = this.cursorSeq === null ? seq : Math.max(this.cursorSeq, seq);
    }

    const message: QueuedInboundItem<TPayload> = {
      event,
      meta: { seq, emittedAt, source },
    };

    // Fast-path direct handoff to a waiting AsyncIterator when no callback handlers exist.
    if (this.handlers.size === 0 && this.iteratorWaiters.length > 0 && this.inboundQueue.size === 0) {
      const waiter = this.iteratorWaiters.shift()!;
      this.eventsProcessedTotal += 1;
      this.metrics.increment('keeper_stream_events_processed_total', 1);
      void this.commitProcessedSeq(seq);
      waiter.resolve({ value: message, done: false });
      return;
    }

    const outcome = this.inboundQueue.enqueue(message, this.coalesceByKey);
    if (outcome === 'coalesced') {
      this.eventsCoalescedTotal += 1;
      this.metrics.increment('keeper_stream_events_coalesced_total', 1);
    } else if (outcome === 'full') {
      if (this.overflowPolicy === 'drop_newest') {
        this.eventsDroppedTotal += 1;
        this.metrics.increment('keeper_stream_events_dropped_total', 1, {
          policy: 'drop_newest',
        });
        this.logger.warn('keeper_stream.queue_overflow_drop_newest', {
          queueCapacity: this.inboundQueue.capacity,
          seq,
        });
        return;
      }

      if (this.overflowPolicy === 'error') {
        this.eventsDroppedTotal += 1;
        this.metrics.increment('keeper_stream_events_dropped_total', 1, {
          policy: 'error',
        });
        const overflowErr = new KeeperStreamError(
          'BACKPRESSURE_OVERFLOW',
          `Inbound keeper queue capacity (${this.inboundQueue.capacity}) exceeded`,
          { retryable: false, details: { capacity: this.inboundQueue.capacity, seq } },
        );
        this.emitError(overflowErr);
        this.failIterator(overflowErr);
        return;
      }

      // Default 'drop_oldest': evict stalest item to keep freshest ledger state.
      this.inboundQueue.dequeue();
      this.inboundQueue.enqueue(message, this.coalesceByKey);
      this.eventsDroppedTotal += 1;
      this.metrics.increment('keeper_stream_events_dropped_total', 1, {
        policy: 'drop_oldest',
      });
      this.logger.warn('keeper_stream.queue_overflow_drop_oldest', {
        queueCapacity: this.inboundQueue.capacity,
        seq,
      });
    }

    this.metrics.gauge?.('keeper_stream_queue_depth', this.inboundQueue.size);
    this.scheduleConsumer();
  }

  // ── Consumer Dispatch Pump ──────────────────────────────────────────────────

  private scheduleConsumer(): void {
    if (this.consumerRunning || this.consumerScheduled || this.handlers.size === 0) {
      return;
    }
    this.consumerScheduled = true;
    queueMicrotask(() => {
      this.consumerScheduled = false;
      void this.pumpConsumer();
    });
  }

  private async pumpConsumer(): Promise<void> {
    if (this.consumerRunning || this.isClosed()) return;
    this.consumerRunning = true;
    try {
      while (!this.isClosed() && this.handlers.size > 0 && this.inboundQueue.size > 0) {
        const item = this.inboundQueue.dequeue()!;
        this.metrics.gauge?.('keeper_stream_queue_depth', this.inboundQueue.size);

        const startedAt = this.clock.nowMilliseconds();
        const span = this.tracer?.startSpan('keeper_stream.handle_event', {
          eventId: item.event.id,
          eventType: item.event.type,
          seq: item.meta.seq,
          traceId: item.event.traceId ?? item.event.id,
        });

        let hadError = false;
        for (const handler of [...this.handlers]) {
          try {
            await handler(item.event, item.meta);
          } catch (error) {
            hadError = true;
            this.handlerErrorsTotal += 1;
            this.metrics.increment('keeper_stream_handler_errors_total', 1, {
              eventType: item.event.type,
            });
            this.logger.error('keeper_stream.handler_error', {
              eventId: item.event.id,
              eventType: item.event.type,
              seq: item.meta.seq,
              error: error instanceof Error ? error.message : String(error),
            });
            this.emitError(
              new KeeperStreamError('TRANSPORT_ERROR', 'Event handler threw an error', {
                retryable: true,
                cause: error,
                details: { eventId: item.event.id, seq: item.meta.seq },
              }),
            );
          }
        }

        const durationMs = Math.max(0, this.clock.nowMilliseconds() - startedAt);
        this.handlerLatencyRing.record(durationMs);
        this.metrics.observe?.('keeper_stream_handler_latency_ms', durationMs);
        span?.end?.(hadError ? 'error' : 'ok');

        this.eventsProcessedTotal += 1;
        this.metrics.increment('keeper_stream_events_processed_total', 1);
        await this.commitProcessedSeq(item.meta.seq);
      }
    } finally {
      this.consumerRunning = false;
      if (!this.isClosed() && this.handlers.size > 0 && this.inboundQueue.size > 0) {
        this.scheduleConsumer();
      }
    }
  }

  private async commitProcessedSeq(seq: number): Promise<void> {
    if (this.lastProcessedSeq === null || seq > this.lastProcessedSeq) {
      this.lastProcessedSeq = seq;
      if (this.checkpoint) {
        try {
          await this.checkpoint.save(seq);
        } catch (error) {
          this.logger.warn('keeper_stream.checkpoint_save_failed', {
            seq,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }

  // ── Heartbeat Watchdog ──────────────────────────────────────────────────────

  private resetHeartbeatTimer(): void {
    this.clearHeartbeatTimer();
    if (this.heartbeatTimeoutMs <= 0 || this.state !== 'streaming') {
      return;
    }
    this.heartbeatTimer = setTimeout(() => {
      this.heartbeatTimer = null;
      if (this.state !== 'streaming' || !this.activeConnection) return;

      const elapsed = this.clock.nowMilliseconds() - this.lastFrameAt;
      if (elapsed >= this.heartbeatTimeoutMs) {
        this.heartbeatTimeoutsTotal += 1;
        this.metrics.increment('keeper_stream_heartbeat_timeouts_total', 1);
        this.logger.warn('keeper_stream.heartbeat_timeout', {
          elapsedMs: elapsed,
          timeoutMs: this.heartbeatTimeoutMs,
          cursorSeq: this.cursorSeq,
        });
        this.emitError(
          new KeeperStreamError(
            'HEARTBEAT_TIMEOUT',
            `No stream frame received within ${this.heartbeatTimeoutMs}ms`,
            { retryable: true, details: { elapsedMs: elapsed, timeoutMs: this.heartbeatTimeoutMs } },
          ),
        );
        const conn = this.activeConnection;
        void conn.close('heartbeat_timeout');
        this.connectionCloseResolve?.('heartbeat_timeout');
      } else {
        this.resetHeartbeatTimer();
      }
    }, this.heartbeatTimeoutMs);
    this.heartbeatTimer.unref?.();
  }

  private clearHeartbeatTimer(): void {
    if (this.heartbeatTimer !== null) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  // ── Bounded Fallback Polling (Only When Disconnected) ───────────────────────

  private scheduleFallbackPolling(): void {
    if (!this.fallbackPoll || this.isClosed() || this.isStreaming()) {
      return;
    }
    if (this.fallbackActivateTimer !== null || this.fallbackPollTimer !== null) {
      return;
    }
    const elapsed =
      this.disconnectedSince !== null
        ? this.clock.nowMilliseconds() - this.disconnectedSince
        : 0;
    const waitMs = Math.max(0, this.fallbackPoll.activateAfterMs - elapsed);
    this.fallbackActivateTimer = setTimeout(() => {
      this.fallbackActivateTimer = null;
      void this.runFallbackPollCycle();
    }, waitMs);
    this.fallbackActivateTimer.unref?.();
  }

  private async runFallbackPollCycle(): Promise<void> {
    if (!this.fallbackPoll || this.isClosed() || this.isStreaming()) {
      return;
    }

    this.fallbackAbortController = new AbortController();
    const signal = this.fallbackAbortController.signal;
    this.fallbackPollsTotal += 1;
    this.metrics.increment('keeper_stream_fallback_polls_total', 1);

    try {
      const items = await this.fallbackPoll.poll(this.cursorSeq, signal);
      if (this.isClosed() || this.isStreaming() || signal.aborted) {
        return;
      }
      const now = this.clock.nowMilliseconds();
      let syntheticSeq = this.cursorSeq ?? 0;
      for (const raw of items) {
        if ('event' in raw && typeof raw.seq === 'number') {
          this.acceptEvent(raw.seq, raw.emittedAt ?? now, raw.event, 'fallback_poll');
        } else {
          const ev = raw as StreamEvent<TPayload>;
          syntheticSeq += 1;
          this.acceptEvent(syntheticSeq, now, ev, 'fallback_poll');
        }
      }
    } catch (error) {
      if (!signal.aborted && !this.isClosed()) {
        this.logger.warn('keeper_stream.fallback_poll_error', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (!this.isClosed() && !this.isStreaming()) {
      this.fallbackPollTimer = setTimeout(() => {
        this.fallbackPollTimer = null;
        void this.runFallbackPollCycle();
      }, this.fallbackPoll.intervalMs);
      this.fallbackPollTimer.unref?.();
    }
  }

  private stopFallbackPolling(): void {
    if (this.fallbackActivateTimer !== null) {
      clearTimeout(this.fallbackActivateTimer);
      this.fallbackActivateTimer = null;
    }
    if (this.fallbackPollTimer !== null) {
      clearTimeout(this.fallbackPollTimer);
      this.fallbackPollTimer = null;
    }
    if (this.fallbackAbortController) {
      this.fallbackAbortController.abort();
      this.fallbackAbortController = null;
    }
  }

  // ── Internal Utilities ──────────────────────────────────────────────────────

  private isClosed(): boolean {
    return this.state === 'closed';
  }

  private isStreaming(): boolean {
    return this.state === 'streaming';
  }

  private transitionState(next: KeeperStreamState): void {
    if (this.state === next) return;
    const prev = this.state;
    this.state = next;
    this.logger.info('keeper_stream.state_changed', { from: prev, to: next });
    for (const listener of [...this.stateListeners]) {
      try {
        listener(next);
      } catch {
        // Ignore state listener failures.
      }
    }
  }

  private emitError(error: KeeperStreamError): void {
    for (const listener of [...this.errorListeners]) {
      try {
        listener(error);
      } catch {
        // Ignore error listener failures.
      }
    }
  }

  private failIterator(error: Error): void {
    if (this.iteratorWaiters.length > 0) {
      const waiters = this.iteratorWaiters.splice(0);
      for (const waiter of waiters) {
        waiter.reject(error);
      }
      this.iteratorActive = false;
    } else if (this.iteratorActive) {
      this.iteratorTerminalError = error;
    }
  }

  private toStreamError(err: unknown, fallbackCode: KeeperStreamErrorCode): KeeperStreamError {
    if (err instanceof KeeperStreamError) return err;
    const message = err instanceof Error ? err.message : String(err);
    return new KeeperStreamError(fallbackCode, message, { retryable: true, cause: err });
  }

  private cancellableSleep(ms: number): Promise<boolean> {
    if (ms <= 0) return Promise.resolve(this.state !== 'closed');
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.sleepCancel = null;
        resolve(!this.isClosed());
      }, ms);
      this.sleepCancel = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.sleepCancel = null;
        resolve(false);
      };
    });
  }
}

export function createKeeperEventStream<TPayload = Record<string, unknown>>(
  options: KeeperStreamOptions<TPayload>,
): KeeperEventStream<TPayload> {
  return new KeeperEventStream<TPayload>(options);
}
