import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import {
  KeeperEventStream,
  KeeperStreamError,
  buildStreamQueryParams,
  buildStreamUrl,
  computeReconnectDelayMs,
  createInMemoryTransport,
  createKeeperEventStream,
  createMemoryCheckpointStore,
  createSseTransport,
  createWebSocketTransport,
  type StreamConnectParams,
  type StreamEvent,
  type StreamServerFrame,
  type StreamTransport,
  type StreamTransportConnection,
  type WebSocketLike,
} from '../src/index';

function makeEvent(
  id: string,
  overrides: Partial<StreamEvent> = {},
): StreamEvent {
  return {
    id,
    type: 'risk.position_updated',
    timestamp: Date.now() - 5,
    ledger: 100,
    asset: 'XLM',
    actor: 'G_USER_1',
    severity: 'info',
    payload: { healthFactor: '1.35' },
    ...overrides,
  };
}

function makeFakeClock(initialMs = 1_700_000_000_000) {
  let now = initialMs;
  return {
    nowMilliseconds: () => now,
    advance(ms: number) {
      now += ms;
    },
    set(ms: number) {
      now = ms;
    },
  };
}

class MockConnection<TPayload = Record<string, unknown>>
  implements StreamTransportConnection<TPayload>
{
  private readonly frameListeners = new Set<(frame: StreamServerFrame<TPayload>) => void>();
  private readonly errorListeners = new Set<(error: Error) => void>();
  private readonly closeListeners = new Set<(reason?: string) => void>();
  closed = false;
  closeReason?: string;

  onFrame(listener: (frame: StreamServerFrame<TPayload>) => void): () => void {
    this.frameListeners.add(listener);
    return () => this.frameListeners.delete(listener);
  }

  onError(listener: (error: Error) => void): () => void {
    this.errorListeners.add(listener);
    return () => this.errorListeners.delete(listener);
  }

  onClose(listener: (reason?: string) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  emitFrame(frame: StreamServerFrame<TPayload>): void {
    if (this.closed) return;
    for (const l of [...this.frameListeners]) l(frame);
  }

  emitError(err: Error): void {
    if (this.closed) return;
    for (const l of [...this.errorListeners]) l(err);
  }

  close(reason = 'mock_closed'): void {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason;
    for (const l of [...this.closeListeners]) l(reason);
  }
}

function waitTick(ms = 10): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 2000,
  stepMs = 10,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
    }
    await waitTick(stepMs);
  }
}

test('URL & query builders serialize filter parameters and cursor cleanly', () => {
  const params = buildStreamQueryParams(
    {
      types: ['liquidation.liquidate', 'risk.position_updated'],
      accounts: ['G_A', ' G_B '],
      assets: ['XLM'],
      severities: ['critical', 'warning'],
      minLedger: 4200,
    },
    99,
  );

  assert.equal(params.get('afterSeq'), '99');
  assert.equal(params.get('types'), 'liquidation.liquidate,risk.position_updated');
  assert.equal(params.get('accounts'), 'G_A,G_B');
  assert.equal(params.get('assets'), 'XLM');
  assert.equal(params.get('severities'), 'critical,warning');
  assert.equal(params.get('minLedger'), '4200');

  const url1 = buildStreamUrl('https://api.stellarlend.org/v1/events/stream', { assets: ['USDC'] }, 10);
  assert.equal(url1, 'https://api.stellarlend.org/v1/events/stream?afterSeq=10&assets=USDC');

  const url2 = buildStreamUrl('https://api.stellarlend.org/v1/events/stream?tenant=main', { assets: ['USDC'] });
  assert.equal(url2, 'https://api.stellarlend.org/v1/events/stream?tenant=main&assets=USDC');
});

test('computeReconnectDelayMs enforces exponential growth, cap, and bounded jitter', () => {
  const policy = {
    enabled: true,
    maxAttempts: 10,
    initialDelayMs: 100,
    maxDelayMs: 500,
    multiplier: 2,
    jitterFactor: 0,
  };

  assert.equal(computeReconnectDelayMs(policy, 1), 100);
  assert.equal(computeReconnectDelayMs(policy, 2), 200);
  assert.equal(computeReconnectDelayMs(policy, 3), 400);
  assert.equal(computeReconnectDelayMs(policy, 4), 500);

  const jittered = { ...policy, jitterFactor: 0.25 };
  assert.equal(computeReconnectDelayMs(jittered, 3, () => 0), 300);
  assert.equal(computeReconnectDelayMs(jittered, 3, () => 1), 400);
  assert.equal(computeReconnectDelayMs(jittered, 3, () => 0.5), 350);
});

test('KeeperEventStream processes events via subscribe(), saves checkpoints, and records observability', async () => {
  const conn = new MockConnection();
  const clock = makeFakeClock();
  const logs: Array<{ level: string; event: string }> = [];
  const increments: string[] = [];
  const observations: string[] = [];
  const spans: string[] = [];
  const checkpoint = createMemoryCheckpointStore();

  const stream = createKeeperEventStream({
    transport: {
      name: 'mock',
      connect: async () => conn,
    },
    checkpoint,
    clock,
    logger: {
      info: (event) => logs.push({ level: 'info', event }),
      warn: (event) => logs.push({ level: 'warn', event }),
      error: (event) => logs.push({ level: 'error', event }),
    },
    metrics: {
      increment: (name) => increments.push(name),
      observe: (name) => observations.push(name),
    },
    tracer: {
      startSpan: (name) => {
        spans.push(name);
        return { end: () => undefined };
      },
    },
  });

  const received: Array<{ id: string; seq: number }> = [];
  stream.subscribe(async (event, meta) => {
    clock.advance(2);
    received.push({ id: event.id, seq: meta.seq });
  });

  await stream.start();

  conn.emitFrame({
    kind: 'event',
    seq: 1,
    emittedAt: clock.nowMilliseconds(),
    event: makeEvent('ev-1', { timestamp: clock.nowMilliseconds() - 3 }),
  });
  conn.emitFrame({
    kind: 'batch',
    seq: 3,
    emittedAt: clock.nowMilliseconds(),
    events: [
      {
        seq: 2,
        emittedAt: clock.nowMilliseconds(),
        event: makeEvent('ev-2', { timestamp: clock.nowMilliseconds() - 1 }),
      },
      {
        seq: 3,
        emittedAt: clock.nowMilliseconds(),
        event: makeEvent('ev-3', { timestamp: clock.nowMilliseconds() }),
      },
    ],
  });

  await waitUntil(() => received.length === 3);

  assert.deepEqual(received, [
    { id: 'ev-1', seq: 1 },
    { id: 'ev-2', seq: 2 },
    { id: 'ev-3', seq: 3 },
  ]);
  assert.equal(await checkpoint.load(), 3);

  const stats = stream.getStats();
  assert.equal(stats.state, 'streaming');
  assert.equal(stats.eventsReceivedTotal, 3);
  assert.equal(stats.eventsProcessedTotal, 3);
  assert.equal(stats.batchesReceivedTotal, 1);
  assert.equal(stats.lastSeq, 3);
  assert.equal(stats.cursorSeq, 3);
  assert.ok(stats.endToEndLatencyMs.samples === 3);
  assert.ok(stats.handlerLatencyMs.samples === 3);
  assert.ok(spans.includes('keeper_stream.connect'));
  assert.ok(spans.includes('keeper_stream.handle_event'));
  assert.ok(increments.includes('keeper_stream_events_processed_total'));
  assert.ok(observations.includes('keeper_stream_e2e_latency_ms'));
  assert.ok(logs.some((l) => l.event === 'keeper_stream.state_changed'));

  await stream.close();
  assert.equal(stream.getStats().state, 'closed');
});

test('KeeperEventStream supports AsyncIterable consumption and rejects a second active iterator', async () => {
  const conn = new MockConnection();
  const stream = new KeeperEventStream({
    transport: { name: 'mock', connect: async () => conn },
    heartbeatTimeoutMs: 0,
  });

  await stream.start();

  assert.throws(
    () => {
      const it1 = stream[Symbol.asyncIterator]();
      assert.ok(it1);
      stream[Symbol.asyncIterator]();
    },
    (err: unknown) => err instanceof KeeperStreamError && err.code === 'INVALID_OPTIONS',
  );

  // Close and start fresh for clean for-await test.
  await stream.close();

  const conn2 = new MockConnection();
  const stream2 = new KeeperEventStream({
    transport: { name: 'mock', connect: async () => conn2 },
    heartbeatTimeoutMs: 0,
  });
  await stream2.start();

  const collected: string[] = [];
  const consumer = (async () => {
    for await (const msg of stream2) {
      collected.push(`${msg.meta.seq}:${msg.event.id}`);
      if (collected.length === 2) break;
    }
  })();

  conn2.emitFrame({ kind: 'event', seq: 10, emittedAt: Date.now(), event: makeEvent('a') });
  conn2.emitFrame({ kind: 'event', seq: 11, emittedAt: Date.now(), event: makeEvent('b') });
  await consumer;

  assert.deepEqual(collected, ['10:a', '11:b']);
  assert.equal(stream2.getStats().state, 'closed');
});

test('Bounded deduplication skips duplicates across stream frames and allows reuse after ring eviction', async () => {
  const conn = new MockConnection();
  const stream = new KeeperEventStream({
    transport: { name: 'mock', connect: async () => conn },
    dedupeWindowSize: 2,
    heartbeatTimeoutMs: 0,
  });

  const seen: string[] = [];
  stream.subscribe((ev) => {
    seen.push(ev.id);
  });

  await stream.start();
  conn.emitFrame({ kind: 'event', seq: 1, emittedAt: Date.now(), event: makeEvent('e1') });
  conn.emitFrame({ kind: 'event', seq: 2, emittedAt: Date.now(), event: makeEvent('e1') });
  conn.emitFrame({ kind: 'event', seq: 3, emittedAt: Date.now(), event: makeEvent('e2') });
  conn.emitFrame({ kind: 'event', seq: 4, emittedAt: Date.now(), event: makeEvent('e3') });
  // 'e1' has been evicted from size-2 ring window and can now be processed again.
  conn.emitFrame({ kind: 'event', seq: 5, emittedAt: Date.now(), event: makeEvent('e1') });

  await waitUntil(() => seen.length === 4);
  assert.deepEqual(seen, ['e1', 'e2', 'e3', 'e1']);
  assert.equal(stream.getStats().duplicatesSkippedTotal, 1);

  await stream.close();
});

test('Coalescing queue collapses stale updates per coalesceKey and enforces overflowPolicy', async () => {
  const conn = new MockConnection();

  // Hold events in inboundQueue until a subscriber attaches.
  const streamCoalesce = new KeeperEventStream({
    transport: { name: 'mock', connect: async () => conn },
    maxQueueSize: 2,
    overflowPolicy: 'drop_oldest',
    coalesceByKey: true,
    heartbeatTimeoutMs: 0,
  });
  await streamCoalesce.start();

  conn.emitFrame({
    kind: 'event',
    seq: 1,
    emittedAt: Date.now(),
    event: makeEvent('p1', { coalesceKey: 'pos:A', payload: { hf: 1.5 } }),
  });
  conn.emitFrame({
    kind: 'event',
    seq: 2,
    emittedAt: Date.now(),
    event: makeEvent('p2', { coalesceKey: 'pos:B', payload: { hf: 1.2 } }),
  });
  // Coalesces onto pos:A slot without overflowing size-2 queue!
  conn.emitFrame({
    kind: 'event',
    seq: 3,
    emittedAt: Date.now(),
    event: makeEvent('p3', { coalesceKey: 'pos:A', payload: { hf: 0.9 } }),
  });

  const out: Array<{ id: string; hf: unknown }> = [];
  streamCoalesce.subscribe((ev) => {
    out.push({ id: ev.id, hf: ev.payload.hf });
  });

  await waitUntil(() => out.length === 2);
  assert.deepEqual(out, [
    { id: 'p3', hf: 0.9 },
    { id: 'p2', hf: 1.2 },
  ]);
  assert.equal(streamCoalesce.getStats().eventsCoalescedTotal, 1);
  assert.equal(streamCoalesce.getStats().eventsDroppedTotal, 0);
  await streamCoalesce.close();

  // Verify drop_newest and error overflow policies without coalescing.
  const connDropNewest = new MockConnection();
  const streamDropNewest = new KeeperEventStream({
    transport: { name: 'mock', connect: async () => connDropNewest },
    maxQueueSize: 2,
    overflowPolicy: 'drop_newest',
    coalesceByKey: false,
    heartbeatTimeoutMs: 0,
  });
  await streamDropNewest.start();
  connDropNewest.emitFrame({ kind: 'event', seq: 1, emittedAt: Date.now(), event: makeEvent('n1') });
  connDropNewest.emitFrame({ kind: 'event', seq: 2, emittedAt: Date.now(), event: makeEvent('n2') });
  connDropNewest.emitFrame({ kind: 'event', seq: 3, emittedAt: Date.now(), event: makeEvent('n3') });

  const kept: string[] = [];
  streamDropNewest.subscribe((ev) => {
    kept.push(ev.id);
  });
  await waitUntil(() => kept.length === 2);
  assert.deepEqual(kept, ['n1', 'n2']);
  assert.equal(streamDropNewest.getStats().eventsDroppedTotal, 1);
  await streamDropNewest.close();

  const connErr = new MockConnection();
  const streamErr = new KeeperEventStream({
    transport: { name: 'mock', connect: async () => connErr },
    maxQueueSize: 1,
    overflowPolicy: 'error',
    coalesceByKey: false,
    heartbeatTimeoutMs: 0,
  });
  const errors: KeeperStreamError[] = [];
  streamErr.onError((e) => errors.push(e));
  await streamErr.start();
  connErr.emitFrame({ kind: 'event', seq: 1, emittedAt: Date.now(), event: makeEvent('x1') });
  connErr.emitFrame({ kind: 'event', seq: 2, emittedAt: Date.now(), event: makeEvent('x2') });
  assert.ok(errors.some((e) => e.code === 'BACKPRESSURE_OVERFLOW'));
  await streamErr.close();
});

test('Reconnects with monotonic cursor afterSeq, triggers resync_required backfill, and stops after maxAttempts', async () => {
  const seenAfterSeqs: Array<number | null | undefined> = [];
  let attempt = 0;
  const connections: MockConnection[] = [];

  const transport: StreamTransport = {
    name: 'flaky',
    async connect(params: StreamConnectParams) {
      seenAfterSeqs.push(params.afterSeq);
      attempt += 1;
      if (attempt === 2) {
        throw new KeeperStreamError('TRANSPORT_ERROR', 'transient outage', { retryable: true });
      }
      const c = new MockConnection();
      connections.push(c);
      return c;
    },
  };

  let resyncCalls = 0;
  const stream = new KeeperEventStream({
    transport,
    initialAfterSeq: 0,
    heartbeatTimeoutMs: 0,
    reconnect: {
      enabled: true,
      initialDelayMs: 5,
      maxDelayMs: 20,
      jitterFactor: 0,
    },
    onResync: async (info) => {
      resyncCalls += 1;
      assert.equal(info.reason, 'cursor_evicted');
      return { resumeFromSeq: info.oldestAvailableSeq - 1 };
    },
  });

  const ids: string[] = [];
  stream.subscribe((ev) => {
    ids.push(ev.id);
  });

  await stream.start();
  connections[0]!.emitFrame({ kind: 'event', seq: 5, emittedAt: Date.now(), event: makeEvent('e5') });
  await waitUntil(() => ids.length === 1);

  // Drop connection #1 -> attempt 2 fails -> attempt 3 connects with afterSeq=5!
  connections[0]!.close('network_blip');
  await waitUntil(() => connections.length === 2);
  assert.deepEqual(seenAfterSeqs, [0, 5, 5]);

  // Simulate server sending resync_required -> triggers onResync -> closes & reconnects from 49.
  connections[1]!.emitFrame({
    kind: 'resync_required',
    requestedAfterSeq: 5,
    oldestAvailableSeq: 50,
    latestSeq: 55,
    reason: 'cursor_evicted',
    emittedAt: Date.now(),
  });
  await waitUntil(() => connections.length === 3);
  assert.equal(resyncCalls, 1);
  assert.equal(seenAfterSeqs[3], 49);

  await stream.close();

  // Verify maxAttempts exhaustion rejects start() cleanly when initial connects fail.
  let failCount = 0;
  const failingStream = new KeeperEventStream({
    transport: {
      name: 'down',
      async connect() {
        failCount += 1;
        throw new KeeperStreamError('TRANSPORT_ERROR', 'still down', { retryable: true });
      },
    },
    reconnect: {
      enabled: true,
      maxAttempts: 2,
      initialDelayMs: 5,
      maxDelayMs: 10,
      jitterFactor: 0,
    },
    heartbeatTimeoutMs: 0,
  });

  await assert.rejects(
    () => failingStream.start(),
    (err: unknown) => err instanceof KeeperStreamError && err.code === 'MAX_RECONNECTS_EXCEEDED',
  );
  assert.equal(failCount, 3); // 1 initial + 2 retries
  assert.equal(failingStream.getStats().state, 'closed');
});

test('Heartbeat timeout watchdog tears down stalled socket and triggers reconnect', async () => {
  const connections: MockConnection[] = [];
  const errors: KeeperStreamError[] = [];

  const stream = new KeeperEventStream({
    transport: {
      name: 'stalling',
      async connect() {
        const c = new MockConnection();
        connections.push(c);
        return c;
      },
    },
    heartbeatTimeoutMs: 40,
    reconnect: { initialDelayMs: 5, maxDelayMs: 10, jitterFactor: 0 },
  });

  stream.onError((err) => errors.push(err));
  await stream.start();

  // Keep alive briefly with one heartbeat frame.
  await waitTick(20);
  connections[0]!.emitFrame({ kind: 'heartbeat', seq: 1, emittedAt: Date.now() });
  assert.equal(connections.length, 1);

  // Now let heartbeatTimeoutMs elapse without any frame -> reconnects!
  await waitUntil(() => connections.length >= 2, 1000);
  assert.ok(errors.some((e) => e.code === 'HEARTBEAT_TIMEOUT'));
  assert.ok(stream.getStats().heartbeatTimeoutsTotal >= 1);
  assert.equal(connections[0]!.closed, true);

  await stream.close();
});

test('Bounded fallback poll runs only while disconnected and stops immediately on reconnect', async () => {
  const connections: MockConnection[] = [];
  let allowConnect = true;
  let pollCalls = 0;

  const stream = new KeeperEventStream({
    transport: {
      name: 'flaky-fallback',
      async connect() {
        if (!allowConnect) {
          throw new KeeperStreamError('TRANSPORT_ERROR', 'disconnected', { retryable: true });
        }
        const c = new MockConnection();
        connections.push(c);
        return c;
      },
    },
    heartbeatTimeoutMs: 0,
    reconnect: { initialDelayMs: 25, maxDelayMs: 25, jitterFactor: 0 },
    fallbackPoll: {
      activateAfterMs: 15,
      intervalMs: 25,
      poll: async () => {
        pollCalls += 1;
        return [makeEvent(`poll-${pollCalls}`), makeEvent('poll-1')]; // duplicate poll-1 tested too
      },
    },
  });

  const delivered: Array<{ id: string; source: string }> = [];
  stream.subscribe((ev, meta) => {
    delivered.push({ id: ev.id, source: meta.source });
  });

  try {
    await stream.start();
    await waitTick(50);
    // Streaming cleanly -> fallback poll MUST stay dormant!
    assert.equal(pollCalls, 0);

    // Break transport so stream stays disconnected past activateAfterMs.
    allowConnect = false;
    connections[0]!.close('drop');

    await waitUntil(() => pollCalls >= 2, 1500);
    await waitUntil(() => delivered.some((d) => d.source === 'fallback_poll'));

    // Restore transport and wait for streaming state.
    allowConnect = true;
    await waitUntil(() => stream.getStats().state === 'streaming', 1500);
    const pollsAtRecovery = pollCalls;
    await waitTick(60);
    assert.equal(pollCalls, pollsAtRecovery);

    assert.ok(stream.getStats().duplicatesSkippedTotal >= 1);
  } finally {
    await stream.close();
  }
});

test('Handler errors are isolated and counted without breaking other subscribers', async () => {
  const conn = new MockConnection();
  const stream = new KeeperEventStream({
    transport: { name: 'mock', connect: async () => conn },
    heartbeatTimeoutMs: 0,
  });

  const okEvents: string[] = [];
  const emittedErrors: KeeperStreamError[] = [];
  stream.onError((err) => emittedErrors.push(err));

  stream.subscribe(() => {
    throw new Error('boom in subscriber 1');
  });
  stream.subscribe((ev) => {
    okEvents.push(ev.id);
  });

  await stream.start();
  conn.emitFrame({ kind: 'event', seq: 1, emittedAt: Date.now(), event: makeEvent('survive-1') });
  conn.emitFrame({ kind: 'event', seq: 2, emittedAt: Date.now(), event: makeEvent('survive-2') });

  await waitUntil(() => okEvents.length === 2);
  assert.deepEqual(okEvents, ['survive-1', 'survive-2']);
  assert.equal(stream.getStats().handlerErrorsTotal, 2);
  assert.equal(emittedErrors.length, 2);

  await stream.close();
});

test('createSseTransport parses chunked UTF-8 SSE frames, comment keepalives, and enforces maxFrameBytes over HTTP', async () => {
  let requestsSeen = 0;
  let lastEventIdHeader: string | undefined;

  const server = http.createServer((req, res) => {
    requestsSeen += 1;
    lastEventIdHeader =
      typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'] : undefined;

    if (req.url?.includes('unauthorized')) {
      res.statusCode = 401;
      res.end('unauthorized');
      return;
    }

    if (req.url?.includes('oversized')) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/event-stream');
      res.write(`event: event\ndata: ${'x'.repeat(512)}\n\n`);
      return;
    }

    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.flushHeaders();

    // Comment keepalive + split UTF-8 frame across multiple writes.
    res.write(': keepalive\n\n');
    const frame1 = `id: 7\nevent: event\ndata: ${JSON.stringify({
      kind: 'event',
      seq: 7,
      emittedAt: Date.now(),
      event: makeEvent('sse-utf8', { payload: { note: '🚀 stellar' } }),
    })}\n\n`;
    const half = Math.floor(frame1.length / 2);
    res.write(frame1.slice(0, half));
    setTimeout(() => {
      res.write(frame1.slice(half));
    }, 10);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}/v1/events/stream`;

  try {
    // 1. Happy path SSE streaming + Last-Event-ID forwarding
    const sseStream = new KeeperEventStream({
      transport: createSseTransport({ url: baseUrl }),
      initialAfterSeq: 6,
      heartbeatTimeoutMs: 0,
    });

    const received: Array<{ id: string; note: unknown }> = [];
    sseStream.subscribe((ev) => {
      received.push({ id: ev.id, note: ev.payload.note });
    });

    await sseStream.start();
    await waitUntil(() => received.length === 1);
    assert.deepEqual(received, [{ id: 'sse-utf8', note: '🚀 stellar' }]);
    assert.equal(lastEventIdHeader, '6');
    assert.equal(requestsSeen, 1);
    assert.ok(sseStream.getStats().heartbeatsReceivedTotal >= 1);
    await sseStream.close();

    // 2. HTTP 401 is non-retryable and fails start() immediately
    const authFail = new KeeperEventStream({
      transport: createSseTransport({ url: `${baseUrl}?unauthorized=1` }),
      reconnect: { enabled: true, maxAttempts: 5, initialDelayMs: 5 },
      heartbeatTimeoutMs: 0,
    });
    await assert.rejects(
      () => authFail.start(),
      (err: unknown) =>
        err instanceof KeeperStreamError &&
        err.code === 'TRANSPORT_ERROR' &&
        err.retryable === false,
    );

    // 3. Oversized frame triggers FRAME_TOO_LARGE
    const largeStream = new KeeperEventStream({
      transport: createSseTransport({ url: `${baseUrl}?oversized=1`, maxFrameBytes: 300 }),
      reconnect: { enabled: false },
      heartbeatTimeoutMs: 0,
    });
    const largeErrors: KeeperStreamError[] = [];
    largeStream.onError((e) => largeErrors.push(e));
    await largeStream.start();
    await waitUntil(() => largeErrors.some((e) => e.code === 'FRAME_TOO_LARGE'));
    await largeStream.close();
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('createWebSocketTransport handles Node EventEmitter sockets, subscribe payload, and frame limits', async () => {
  const sentMessages: string[] = [];
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  const fakeSocket: WebSocketLike = {
    send: (data: string) => {
      sentMessages.push(data);
    },
    close: () => {
      for (const l of listeners.get('close') ?? []) l();
    },
    on: (ev: string, listener: (...args: unknown[]) => void) => {
      let set = listeners.get(ev);
      if (!set) {
        set = new Set();
        listeners.set(ev, set);
      }
      set.add(listener);
    },
    off: (ev: string, listener: (...args: unknown[]) => void) => {
      listeners.get(ev)?.delete(listener);
    },
  };

  const wsTransport = createWebSocketTransport({
    url: 'wss://api.stellarlend.org/ws/events',
    maxFrameBytes: 512,
    createWebSocket: (url) => {
      assert.ok(url.includes('afterSeq=12'));
      assert.ok(url.includes('assets=USDC'));
      setTimeout(() => {
        for (const l of listeners.get('open') ?? []) l();
      }, 5);
      return fakeSocket;
    },
  });

  const stream = new KeeperEventStream({
    transport: wsTransport,
    filter: { assets: ['USDC'] },
    initialAfterSeq: 12,
    reconnect: { enabled: false },
    heartbeatTimeoutMs: 0,
  });

  const delivered: string[] = [];
  const errors: KeeperStreamError[] = [];
  stream.onError((e) => errors.push(e));
  stream.subscribe((ev) => {
    delivered.push(ev.id);
  });

  await stream.start();
  assert.equal(sentMessages.length, 1);
  assert.deepEqual(JSON.parse(sentMessages[0]!), {
    kind: 'subscribe',
    afterSeq: 12,
    filter: { assets: ['USDC'] },
  });

  for (const l of listeners.get('message') ?? []) {
    l(
      JSON.stringify({
        kind: 'event',
        seq: 13,
        emittedAt: Date.now(),
        event: makeEvent('ws-1', { asset: 'USDC' }),
      }),
    );
  }
  await waitUntil(() => delivered.length === 1);
  assert.deepEqual(delivered, ['ws-1']);

  // Trigger maxFrameBytes limit.
  for (const l of listeners.get('message') ?? []) {
    l('x'.repeat(600));
  }
  await waitUntil(() => errors.some((e) => e.code === 'FRAME_TOO_LARGE'));
  await stream.close();
});

test('createInMemoryTransport bridges a structural EventStreamSource cleanly', async () => {
  const writers: Array<(frame: StreamServerFrame) => void> = [];
  let unsubscribed = false;

  const transport = createInMemoryTransport({
    subscribe(sink) {
      writers.push((frame) => {
        void sink.write(frame);
      });
      // Emit a synchronous replay frame before connect() even returns!
      void sink.write({
        kind: 'event',
        seq: 1,
        emittedAt: Date.now(),
        event: makeEvent('sync-replay-1'),
      });
      return {
        unsubscribe() {
          unsubscribed = true;
        },
      };
    },
  });

  const stream = new KeeperEventStream({
    transport,
    heartbeatTimeoutMs: 0,
  });
  const got: string[] = [];
  stream.subscribe((ev) => {
    got.push(ev.id);
  });

  await stream.start();
  writers[0]?.({
    kind: 'event',
    seq: 2,
    emittedAt: Date.now(),
    event: makeEvent('live-2'),
  });

  await waitUntil(() => got.length === 2);
  assert.deepEqual(got, ['sync-replay-1', 'live-2']);

  await stream.close();
  assert.equal(unsubscribed, true);
});

test('Resumes from async checkpoint on start(), tolerates checkpoint save errors, and supports waitForInitialConnect=false', async () => {
  const seenCursors: Array<number | null | undefined> = [];
  const conn = new MockConnection();
  let saveCalls = 0;

  const stream = new KeeperEventStream({
    transport: {
      name: 'mock',
      async connect(params) {
        seenCursors.push(params.afterSeq);
        return conn;
      },
    },
    checkpoint: {
      load: async () => 42,
      save: async () => {
        saveCalls += 1;
        throw new Error('disk temporarily read-only');
      },
    },
    heartbeatTimeoutMs: 0,
  });

  const got: number[] = [];
  stream.subscribe((_ev, meta) => {
    got.push(meta.seq);
  });

  try {
    await stream.start();
    assert.deepEqual(seenCursors, [42]);
    conn.emitFrame({ kind: 'event', seq: 43, emittedAt: Date.now(), event: makeEvent('e43') });
    conn.emitFrame({ kind: 'event', seq: 44, emittedAt: Date.now(), event: makeEvent('e44') });
    await waitUntil(() => got.length === 2);
    assert.deepEqual(got, [43, 44]);
    assert.equal(saveCalls, 2);
    assert.equal(stream.getStats().lastSeq, 44);
  } finally {
    await stream.close();
  }

  // Non-blocking start with fallback polling when transport is initially unreachable.
  let pollRuns = 0;
  const bgStream = new KeeperEventStream({
    transport: {
      name: 'initially-down',
      async connect() {
        throw new KeeperStreamError('TRANSPORT_ERROR', 'booting', { retryable: true });
      },
    },
    waitForInitialConnect: false,
    heartbeatTimeoutMs: 0,
    reconnect: { initialDelayMs: 40, maxDelayMs: 40, jitterFactor: 0 },
    fallbackPoll: {
      activateAfterMs: 10,
      intervalMs: 25,
      poll: async () => {
        pollRuns += 1;
        return [makeEvent(`bg-${pollRuns}`)];
      },
    },
  });

  const bgIds: string[] = [];
  bgStream.subscribe((ev) => {
    bgIds.push(ev.id);
  });

  try {
    await bgStream.start(); // returns immediately without blocking!
    await waitUntil(() => bgIds.length >= 1, 1500);
    assert.ok(pollRuns >= 1);
  } finally {
    await bgStream.close();
  }
});

test('createWebSocketTransport supports browser EventTarget sockets and createSseTransport retries on HTTP 503', async () => {
  const etListeners = new Map<string, Set<(ev: unknown) => void>>();
  const socket: WebSocketLike = {
    close: () => {
      for (const l of etListeners.get('close') ?? []) l({});
    },
    addEventListener: (ev, listener) => {
      let set = etListeners.get(ev);
      if (!set) {
        set = new Set();
        etListeners.set(ev, set);
      }
      set.add(listener);
    },
    removeEventListener: (ev, listener) => {
      etListeners.get(ev)?.delete(listener);
    },
  };

  const wsStream = new KeeperEventStream({
    transport: createWebSocketTransport({
      url: 'wss://example.test/stream',
      createWebSocket: () => {
        setTimeout(() => {
          for (const l of etListeners.get('open') ?? []) l({});
        }, 5);
        return socket;
      },
    }),
    heartbeatTimeoutMs: 0,
    reconnect: { enabled: false },
  });

  const wsGot: string[] = [];
  wsStream.subscribe((ev) => {
    wsGot.push(ev.id);
  });

  try {
    await wsStream.start();
    for (const l of etListeners.get('message') ?? []) {
      l({
        data: JSON.stringify({
          kind: 'event',
          seq: 1,
          emittedAt: Date.now(),
          event: makeEvent('et-1'),
        }),
      });
    }
    await waitUntil(() => wsGot.length === 1);
    assert.deepEqual(wsGot, ['et-1']);
  } finally {
    await wsStream.close();
  }

  // HTTP 503 on first connect triggers retry and succeeds on attempt 2.
  let reqCount = 0;
  const server = http.createServer((_req, res) => {
    reqCount += 1;
    if (reqCount === 1) {
      res.statusCode = 503;
      res.end('warming up');
      return;
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/event-stream');
    res.flushHeaders();
    res.write(
      `id: 1\nevent: event\ndata: ${JSON.stringify({
        kind: 'event',
        seq: 1,
        emittedAt: Date.now(),
        event: makeEvent('recovered-after-503'),
      })}\n\n`,
    );
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const sseRetryStream = new KeeperEventStream({
    transport: createSseTransport({ url: `http://127.0.0.1:${port}/stream` }),
    reconnect: { initialDelayMs: 10, maxDelayMs: 20, jitterFactor: 0 },
    heartbeatTimeoutMs: 0,
  });
  const sseGot: string[] = [];
  sseRetryStream.subscribe((ev) => {
    sseGot.push(ev.id);
  });

  try {
    await sseRetryStream.start();
    await waitUntil(() => sseGot.length === 1, 1500);
    assert.deepEqual(sseGot, ['recovered-after-503']);
    assert.equal(reqCount, 2);
  } finally {
    await sseRetryStream.close();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
