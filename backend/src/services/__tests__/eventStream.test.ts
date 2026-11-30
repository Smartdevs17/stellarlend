import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import type { Clock } from '../../lib/clock';
import {
  EventStreamError,
  EventStreamService,
  compactEventToStreamEvent,
  createEventStreamService,
  createFrameSerializationCache,
  domainEventToStreamEvent,
  formatSseFrame,
  type CompactDecodedEventLike,
  type DomainEventLike,
  type StreamEvent,
  type StreamServerFrame,
  type SubscribableEventBus,
} from '../eventStream';
import {
  KeeperEventStream,
  createInMemoryTransport,
  createMemoryCheckpointStore,
  createSseTransport,
} from '../../../../packages/keeper-sdk/src/index';

function fakeClock(initialMs = 1_700_000_000_000): Clock & { advance(ms: number): void } {
  let now = initialMs;
  return {
    nowMilliseconds: () => now,
    nowSeconds: () => Math.floor(now / 1000),
    nowDate: () => new Date(now),
    advance(ms: number) {
      now += ms;
    },
  };
}

function makeEvent(id: string, overrides: Partial<StreamEvent> = {}): StreamEvent {
  return {
    id,
    type: 'risk.position_updated',
    contract: 'C_POOL_1',
    ledger: 500,
    timestamp: 1_700_000_000_000,
    module: 'risk',
    action: 'position_updated',
    asset: 'XLM',
    actor: 'G_USER_1',
    accounts: ['G_USER_1'],
    severity: 'info',
    payload: { healthFactor: '1.40' },
    ...overrides,
  };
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

test('Topic-indexed routing, compiled filter matching, and input validation', () => {
  const clock = fakeClock();
  const service = createEventStreamService({
    clock,
    heartbeatIntervalMs: 0,
    maxSubscribers: 3,
    maxFilterValues: 2,
  });

  const liqFrames: StreamServerFrame[] = [];
  const accountFrames: StreamServerFrame[] = [];
  const allFrames: StreamServerFrame[] = [];

  const sub1 = service.subscribe(
    { write: (f) => { liqFrames.push(f); } },
    { id: 's-liq', filter: { types: ['liquidation.liquidate'], assets: ['USDC'] } },
  );
  const sub2 = service.subscribe(
    { write: (f) => { accountFrames.push(f); } },
    { id: 's-acct', filter: { accounts: ['G_TARGET'], minLedger: 600, severities: ['warning', 'critical'] } },
  );
  const sub3 = service.subscribe(
    { write: (f) => { allFrames.push(f); } },
    { id: 's-all' },
  );

  // Exceeding maxSubscribers throws MAX_SUBSCRIBERS_EXCEEDED.
  assert.throws(
    () => service.subscribe({ write: () => true }),
    (err: unknown) => err instanceof EventStreamError && err.code === 'MAX_SUBSCRIBERS_EXCEEDED',
  );

  // Oversized filter throws INVALID_FILTER.
  sub3.unsubscribe();
  assert.throws(
    () => service.subscribe({ write: () => true }, { filter: { types: ['a', 'b', 'c'] } }),
    (err: unknown) => err instanceof EventStreamError && err.code === 'INVALID_FILTER',
  );
  assert.throws(
    () => service.subscribe({ write: () => true }, { afterSeq: -1 }),
    (err: unknown) => err instanceof EventStreamError && err.code === 'INVALID_CURSOR',
  );

  const sub3b = service.subscribe({ write: (f) => { allFrames.push(f); } }, { id: 's-all-2' });

  // Publish non-matching event for s-liq and s-acct.
  const r1 = service.publish(makeEvent('e1'));
  assert.equal(r1.accepted, true);
  assert.equal(r1.matchedSubscribers, 1); // only wildcard s-all-2
  assert.equal(liqFrames.length, 0);
  assert.equal(accountFrames.length, 0);
  assert.equal(allFrames.length, 1);

  // Publish liquidation matching s-liq and s-acct (via accounts[]) and wildcard.
  const r2 = service.publish(
    makeEvent('e2', {
      type: 'liquidation.liquidate',
      asset: 'USDC',
      ledger: 650,
      severity: 'critical',
      actor: 'G_KEEPER',
      accounts: ['G_KEEPER', 'G_TARGET'],
    }),
  );
  assert.equal(r2.matchedSubscribers, 3);
  assert.equal(liqFrames.length, 1);
  assert.equal(accountFrames.length, 1);
  assert.equal(allFrames.length, 2);

  // Invalid event rejected explicitly.
  assert.throws(
    () => service.publish({ id: '', type: 'x', timestamp: 1, payload: {} }),
    (err: unknown) => err instanceof EventStreamError && err.code === 'INVALID_EVENT',
  );

  sub1.unsubscribe();
  sub2.unsubscribe();
  sub3b.unsubscribe();
  service.close();

  assert.throws(
    () => service.publish(makeEvent('after-close')),
    (err: unknown) => err instanceof EventStreamError && err.code === 'STREAM_CLOSED',
  );
});

test('Shared FrameSerializationCache serializes once across subscribers and deduplication ring suppresses repeats', () => {
  const service = new EventStreamService({
    heartbeatIntervalMs: 0,
    dedupeWindowSize: 2,
  });

  const sseOutputs: string[] = [];
  const jsonOutputs: string[] = [];
  const seenCaches = new Set<object>();

  for (let i = 0; i < 3; i += 1) {
    service.subscribe({
      write: (_frame, cache) => {
        seenCaches.add(cache);
        sseOutputs.push(cache.getSse());
        jsonOutputs.push(cache.getJson());
      },
    });
  }

  const cacheStandalone = createFrameSerializationCache({
    kind: 'heartbeat',
    seq: 9,
    emittedAt: 1000,
  });
  assert.equal(
    cacheStandalone.getSse(),
    formatSseFrame({ kind: 'heartbeat', seq: 9, emittedAt: 1000 }),
  );

  const first = service.publish(makeEvent('dup-1'));
  assert.equal(first.accepted, true);
  assert.equal(first.seq, 1);
  // All 3 subscribers shared the exact same FrameSerializationCache instance!
  assert.equal(seenCaches.size, 1);
  assert.equal(new Set(sseOutputs).size, 1);
  assert.equal(new Set(jsonOutputs).size, 1);

  const dup = service.publish(makeEvent('dup-1'));
  assert.equal(dup.accepted, false);
  assert.equal(dup.deduplicated, true);
  assert.equal(dup.seq, null);

  service.publish(makeEvent('other-2'));
  service.publish(makeEvent('other-3'));
  // 'dup-1' has been evicted from size-2 dedupe window.
  const reaccepted = service.publish(makeEvent('dup-1'));
  assert.equal(reaccepted.accepted, true);
  assert.equal(reaccepted.seq, 4);

  assert.equal(service.getStats().eventsDeduplicatedTotal, 1);
  service.close();
});

test('Replay ring delivers missed filtered events, chunks large replays across sync/async sinks, and emits resync_required gaps', async () => {
  const service = new EventStreamService({
    heartbeatIntervalMs: 0,
    replayBufferSize: 16,
    defaultMaxQueueSize: 4,
    maxBatchSize: 3,
  });

  // Publish 10 events while no subscriber is connected (mixing types).
  for (let i = 1; i <= 10; i += 1) {
    service.publish(
      makeEvent(`ev-${i}`, {
        type: i % 2 === 0 ? 'pool.deposit' : 'risk.position_updated',
      }),
    );
  }

  // Reconnect with afterSeq=2 -> 4 matching 'pool.deposit' events (4, 6, 8, 10) or more than queueSize (4)!
  // Test all 8 events afterSeq=2 into maxQueueSize=3 on BOTH sync and async sinks.
  const syncReceived: number[] = [];
  service.subscribe(
    {
      write: (frame) => {
        if (frame.kind === 'event') syncReceived.push(frame.seq);
        if (frame.kind === 'batch') syncReceived.push(...frame.events.map((e) => e.seq));
      },
    },
    { afterSeq: 2, maxQueueSize: 3, maxBatchSize: 2, backpressurePolicy: 'disconnect' },
  );
  assert.deepEqual(syncReceived, [3, 4, 5, 6, 7, 8, 9, 10]);

  const asyncReceived: number[] = [];
  const asyncSub = service.subscribe(
    {
      write: async (frame) => {
        await waitTick(2);
        if (frame.kind === 'event') asyncReceived.push(frame.seq);
        if (frame.kind === 'batch') asyncReceived.push(...frame.events.map((e) => e.seq));
        return true;
      },
    },
    { afterSeq: 2, maxQueueSize: 3, maxBatchSize: 2, backpressurePolicy: 'disconnect' },
  );
  await waitUntil(() => asyncReceived.length === 8);
  assert.deepEqual(asyncReceived, [3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(asyncSub.closed, false);

  // Fill replayBuffer past capacity (16) so seq 1..10 are evicted.
  for (let i = 11; i <= 26; i += 1) {
    service.publish(makeEvent(`ev-${i}`));
  }

  const gapFrames: StreamServerFrame[] = [];
  service.subscribe(
    { write: (f) => { gapFrames.push(f); } },
    { afterSeq: 5 },
  );
  assert.equal(gapFrames.length, 1);
  assert.equal(gapFrames[0]!.kind, 'resync_required');
  if (gapFrames[0]!.kind === 'resync_required') {
    assert.equal(gapFrames[0]!.reason, 'cursor_evicted');
    assert.equal(gapFrames[0]!.oldestAvailableSeq, 11);
    assert.equal(gapFrames[0]!.latestSeq, 26);
  }

  const aheadFrames: StreamServerFrame[] = [];
  service.subscribe(
    { write: (f) => { aheadFrames.push(f); } },
    { afterSeq: 999 },
  );
  assert.equal(aheadFrames.length, 1);
  assert.equal(aheadFrames[0]!.kind, 'resync_required');
  if (aheadFrames[0]!.kind === 'resync_required') {
    assert.equal(aheadFrames[0]!.reason, 'cursor_ahead');
  }

  assert.equal(service.getStats().replayGapsTotal, 2);
  service.close();
});

test('Micro-batching coalesces normal events while critical/priority events bypass window immediately', async () => {
  const service = new EventStreamService({
    heartbeatIntervalMs: 0,
    coalesceWindowMs: 40,
    maxBatchSize: 5,
    flushPriorityImmediately: true,
    priorityTypes: ['liquidation.liquidate'],
  });

  const frames: StreamServerFrame[] = [];
  service.subscribe({ write: (f) => { frames.push(f); } });

  // Two normal events stay buffered for coalesceWindowMs, then emit as 1 batch frame.
  service.publish(makeEvent('n1', { type: 'pool.deposit' }));
  service.publish(makeEvent('n2', { type: 'pool.withdraw' }));
  assert.equal(frames.length, 0);

  // Critical priority event flushes immediately along with queued items!
  service.publish(makeEvent('c1', { type: 'liquidation.liquidate', severity: 'critical' }));
  assert.equal(frames.length, 1);
  assert.equal(frames[0]!.kind, 'batch');
  if (frames[0]!.kind === 'batch') {
    assert.deepEqual(
      frames[0]!.events.map((e) => e.event.id),
      ['n1', 'n2', 'c1'],
    );
  }

  // Two more normal events flush via timer as a single batch.
  service.publish(makeEvent('n3', { type: 'pool.deposit' }));
  service.publish(makeEvent('n4', { type: 'pool.repay' }));
  assert.equal(frames.length, 1);
  await waitUntil(() => frames.length === 2);
  assert.equal(frames[1]!.kind, 'batch');

  service.close();
});

test('Bounded per-subscriber CoalescingRingQueue enforces coalesceKey, backpressure policies, and notifyDrain()', () => {
  const service = new EventStreamService({
    heartbeatIntervalMs: 0,
  });

  // 1. Backpressured sink with coalesceByKey + drop_oldest
  let acceptWrites = false;
  const deliveredDropOldest: StreamServerFrame[] = [];
  const subDropOldest = service.subscribe(
    {
      write: (frame) => {
        deliveredDropOldest.push(frame);
        return acceptWrites;
      },
    },
    { maxQueueSize: 2, coalesceByKey: true, backpressurePolicy: 'drop_oldest', maxBatchSize: 10 },
  );

  // Trigger downstream backpressure on first write.
  service.publish(makeEvent('init', { type: 't' }));
  assert.equal(deliveredDropOldest.length, 1);

  // Now sink is backpressured; queue capacity is 2.
  service.publish(makeEvent('k1-v1', { coalesceKey: 'pos:1', payload: { hf: 1.3 } }));
  service.publish(makeEvent('k2-v1', { coalesceKey: 'pos:2', payload: { hf: 1.2 } }));
  // Coalesce pos:1 in place without drop!
  service.publish(makeEvent('k1-v2', { coalesceKey: 'pos:1', payload: { hf: 0.95 } }));
  assert.equal(subDropOldest.queueDepth(), 2);
  assert.equal(service.getStats().eventsCoalescedTotal, 1);
  assert.equal(service.getStats().eventsDroppedTotal, 0);

  // Pushing a 3rd distinct key overflows -> drops oldest (k1-v2) and retains [k2-v1, k3-v1].
  service.publish(makeEvent('k3-v1', { coalesceKey: 'pos:3' }));
  assert.equal(service.getStats().eventsDroppedTotal, 1);

  // Drain resumes delivery cleanly!
  acceptWrites = true;
  subDropOldest.notifyDrain();
  assert.equal(subDropOldest.queueDepth(), 0);
  assert.equal(deliveredDropOldest.length, 2);
  const flushedBatch = deliveredDropOldest[1]!;
  assert.equal(flushedBatch.kind, 'batch');
  if (flushedBatch.kind === 'batch') {
    assert.deepEqual(
      flushedBatch.events.map((e) => e.event.id),
      ['k2-v1', 'k3-v1'],
    );
  }

  // 2. Backpressured sink with disconnect policy receives SLOW_CONSUMER frame and closes.
  const disconnectFrames: StreamServerFrame[] = [];
  const subDisconnect = service.subscribe(
    {
      write: (frame) => {
        disconnectFrames.push(frame);
        return false;
      },
    },
    { maxQueueSize: 1, coalesceByKey: false, backpressurePolicy: 'disconnect' },
  );
  service.publish(makeEvent('d1')); // backpressures sink
  service.publish(makeEvent('d2')); // occupies queue slot 1
  service.publish(makeEvent('d3')); // overflows -> disconnect!
  assert.equal(subDisconnect.closed, true);
  assert.ok(
    disconnectFrames.some((f) => f.kind === 'error' && f.code === 'SLOW_CONSUMER'),
  );
  assert.equal(service.getStats().slowConsumersDisconnectedTotal, 1);

  service.close();
});

test('Idle-only heartbeats and stale-backpressure eviction use injected Clock cleanly', () => {
  const clock = fakeClock();
  const service = new EventStreamService({
    clock,
    heartbeatIntervalMs: 0, // manual sendHeartbeats() sweep under deterministic fake clock
    staleBackpressureTimeoutMs: 500,
  });

  // Override heartbeat threshold behavior via explicit sweep test:
  // Note when heartbeatIntervalMs === 0, sendHeartbeats() sends idle heartbeats immediately.
  // Test non-zero heartbeatIntervalMs by creating a second service where timer is unref'd & swept cleanly.
  service.close();

  const hbService = new EventStreamService({
    clock,
    heartbeatIntervalMs: 1000,
    staleBackpressureTimeoutMs: 2500,
  });

  const activeFrames: StreamServerFrame[] = [];
  const stalledFrames: StreamServerFrame[] = [];

  const activeSub = hbService.subscribe({ write: (f) => { activeFrames.push(f); return true; } });
  const stalledSub = hbService.subscribe({ write: (f) => { stalledFrames.push(f); return false; } });

  // Deliver an event at t=0 -> stalledSub enters backpressure at t=0; activeSub gets event at t=0.
  hbService.publish(makeEvent('hb-0'));
  assert.equal(activeFrames.length, 1);
  assert.equal(stalledFrames.length, 1);

  // At t=500ms: neither heartbeatIntervalMs (1000) nor staleBackpressureTimeoutMs (2500) elapsed.
  clock.advance(500);
  assert.deepEqual(hbService.sendHeartbeats(), { heartbeatsSent: 0, staleDisconnected: 0 });

  // At t=1000ms: activeSub gets 1 heartbeat, stalledSub is skipped because it is backpressured.
  clock.advance(500);
  assert.deepEqual(hbService.sendHeartbeats(), { heartbeatsSent: 1, staleDisconnected: 0 });
  assert.equal(activeFrames.at(-1)?.kind, 'heartbeat');

  // At t=2600ms: stalledSub evicted for stale backpressure!
  clock.advance(1600);
  const sweep = hbService.sendHeartbeats();
  assert.equal(sweep.staleDisconnected, 1);
  assert.equal(sweep.heartbeatsSent, 1);
  assert.equal(stalledSub.closed, true);
  assert.equal(activeSub.closed, false);

  hbService.close();
});

test('Bridges DomainEventBus + compact events and formats Prometheus & observability telemetry', () => {
  const clock = fakeClock();
  const logs: string[] = [];
  const metricsRecorded: string[] = [];
  const spansStarted: string[] = [];

  const service = new EventStreamService({
    clock,
    heartbeatIntervalMs: 0,
    logger: {
      info: (ev) => logs.push(ev),
      warn: (ev) => logs.push(ev),
      error: (ev) => logs.push(ev),
    },
    metrics: {
      increment: (name) => metricsRecorded.push(name),
      gauge: (name) => metricsRecorded.push(name),
      observe: (name) => metricsRecorded.push(name),
    },
    tracer: {
      startSpan: (name) => {
        spansStarted.push(name);
        return { end: () => undefined };
      },
    },
  });

  const busListeners = new Set<(e: DomainEventLike) => void>();
  const mockBus: SubscribableEventBus = {
    subscribeAll(handler) {
      busListeners.add(handler);
      return { unsubscribe: () => busListeners.delete(handler) };
    },
  };

  const detach = service.attachBus(mockBus);
  const got: StreamEvent[] = [];
  service.subscribe({
    write: (f) => {
      if (f.kind === 'event') got.push(f.event);
    },
  });

  const domainEvent: DomainEventLike = {
    id: 'dom-1',
    name: 'liquidation.liquidate',
    occurredAt: clock.nowMilliseconds(),
    ledger: 1234,
    contract: 'C_LENDING',
    source: {
      actor: 'G_LIQ',
      accounts: ['G_LIQ', 'G_BORROWER'],
      module: 'liquidation',
      action: 'liquidate',
      asset: 'XLM',
    },
    payload: { repaidAmount: '5000' },
  };
  for (const listener of busListeners) listener(domainEvent);

  const compact: CompactDecodedEventLike = {
    schema_version: 1,
    topic: 'risk_alert',
    module: 'risk',
    action: 'hf_low',
    severity: 'warning',
    actor: 'G_BORROWER',
    asset: 'USDC',
    counterparty: 'G_POOL',
    trace_id: 'tr-99',
    timestamp: 1_700_000_005, // seconds -> normalized to ms!
    amount: '1000',
    health_factor_bps: '10500',
    payload: { reason: 'volatility' },
  };
  service.publish(compactEventToStreamEvent(compact, { ledger: 1235 }));

  assert.equal(got.length, 2);
  assert.deepEqual(domainEventToStreamEvent(domainEvent).severity, 'critical');
  assert.equal(got[0]!.type, 'liquidation.liquidate');
  assert.equal(got[1]!.timestamp, 1_700_000_005_000);
  assert.deepEqual(got[1]!.accounts, ['G_BORROWER', 'G_POOL']);
  assert.equal(got[1]!.payload.healthFactorBps, '10500');

  const prom = service.formatPrometheusMetrics();
  assert.ok(prom.includes('stellarlend_event_stream_published_total 2'));
  assert.ok(prom.includes('stellarlend_event_stream_delivered_total 2'));
  assert.ok(prom.includes('stellarlend_event_stream_dispatch_latency_ms{quantile="0.99"}'));
  assert.ok(spansStarted.includes('event_stream.publish'));
  assert.ok(metricsRecorded.includes('event_stream_published_total'));
  assert.ok(logs.includes('event_stream.subscribed'));

  detach();
  assert.equal(busListeners.size, 0);
  service.close();
});

test('E2E integration: EventStreamService <-> KeeperEventStream over InMemory and real HTTP SSE with reconnect & cursor replay', async () => {
  const service = new EventStreamService({
    heartbeatIntervalMs: 0,
    replayBufferSize: 128,
    coalesceWindowMs: 0,
  });

  // 1. In-memory zero-overhead E2E
  const memCheckpoint = createMemoryCheckpointStore();
  const memKeeper = new KeeperEventStream({
    transport: createInMemoryTransport(service),
    filter: { assets: ['XLM'] },
    checkpoint: memCheckpoint,
    heartbeatTimeoutMs: 0,
  });

  const memGot: string[] = [];
  memKeeper.subscribe((ev) => {
    memGot.push(ev.id);
  });

  await memKeeper.start();
  service.publish(makeEvent('m1', { asset: 'XLM' }));
  service.publish(makeEvent('m2', { asset: 'USDC' })); // filtered out
  service.publish(makeEvent('m3', { asset: 'XLM' }));
  await waitUntil(() => memGot.length === 2);
  assert.deepEqual(memGot, ['m1', 'm3']);
  assert.equal(await memCheckpoint.load(), 3);
  await memKeeper.close();

  // 2. Real HTTP SSE server E2E with query filtering, forced socket drop, and Last-Event-ID replay!
  const activeSockets = new Set<import('stream').Duplex>();
  const server = http.createServer((req, res) => {
    if (req.url?.startsWith('/v1/events/metrics')) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/plain; version=0.0.4');
      res.end(service.formatPrometheusMetrics());
      return;
    }
    service.handleHttpStream(req, res);
  });
  server.on('connection', (socket) => {
    activeSockets.add(socket);
    socket.on('close', () => activeSockets.delete(socket));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const streamUrl = `http://127.0.0.1:${port}/v1/events/stream`;

  const sseCheckpoint = createMemoryCheckpointStore();
  const sseKeeper = new KeeperEventStream({
    transport: createSseTransport({ url: streamUrl }),
    filter: { types: ['liquidation.liquidate'] },
    checkpoint: sseCheckpoint,
    heartbeatTimeoutMs: 0,
    reconnect: { initialDelayMs: 20, maxDelayMs: 40, jitterFactor: 0 },
  });

  const sseReceived: Array<{ id: string; seq: number }> = [];
  sseKeeper.subscribe((ev, meta) => {
    sseReceived.push({ id: ev.id, seq: meta.seq });
  });

  try {
    // Verify bad HTTP cursor returns 400 JSON error cleanly.
    const badRes = await fetch(`${streamUrl}?afterSeq=not-a-number`);
    assert.equal(badRes.status, 400);

    await sseKeeper.start();
    service.publish(makeEvent('sse-1', { type: 'liquidation.liquidate', severity: 'critical' }));
    service.publish(makeEvent('sse-ignored', { type: 'pool.deposit' }));
    await waitUntil(() => sseReceived.length === 1);

    // Force-destroy live HTTP sockets to simulate mid-stream network drop.
    for (const sock of activeSockets) sock.destroy();

    // Publish events while disconnected!
    service.publish(makeEvent('sse-missed-2', { type: 'liquidation.liquidate', severity: 'critical' }));
    service.publish(makeEvent('sse-missed-3', { type: 'liquidation.liquidate', severity: 'critical' }));

    // Keeper reconnects automatically with Last-Event-ID / afterSeq and replays missed events!
    await waitUntil(() => sseReceived.length === 3, 2500);
    assert.deepEqual(
      sseReceived.map((x) => x.id),
      ['sse-1', 'sse-missed-2', 'sse-missed-3'],
    );
    assert.equal(sseKeeper.getStats().duplicatesSkippedTotal, 0);
    assert.ok(sseKeeper.getStats().reconnectsTotal >= 1);
    assert.equal(await sseCheckpoint.load(), sseReceived[2]!.seq);

    // Verify Prometheus metrics endpoint returns live telemetry.
    const promRes = await fetch(`http://127.0.0.1:${port}/v1/events/metrics`);
    assert.equal(promRes.status, 200);
    const promBody = await promRes.text();
    assert.ok(promBody.includes('stellarlend_event_stream_replays_total') || promBody.includes('stellarlend_event_stream_published_total'));
  } finally {
    await sseKeeper.close();
    await waitUntil(() => service.getStats().activeSubscribers === 0, 1000);
    // Closed service returns 503 JSON error cleanly on handleHttpStream.
    service.close();
    const closedRes = await fetch(streamUrl);
    assert.equal(closedRes.status, 503);
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Broken subscriber sinks are isolated and bounded fanout keeps memory & latency within caps', async () => {
  const service = new EventStreamService({
    heartbeatIntervalMs: 0,
    replayBufferSize: 64,
    defaultMaxQueueSize: 16,
    maxSubscribers: 120,
    dedupeWindowSize: 128,
    latencyWindowSize: 64,
  });

  // Throwing sync sink and rejecting async sink must be evicted without blocking healthy subscribers.
  const healthyEvents: string[] = [];
  const brokenSync = service.subscribe({
    write: () => {
      throw new Error('broken pipe');
    },
  });
  const brokenAsync = service.subscribe({
    write: async () => {
      throw new Error('async socket reset');
    },
  });
  const healthy = service.subscribe({
    write: (f) => {
      if (f.kind === 'event') healthyEvents.push(f.event.id);
      return true;
    },
  });

  service.publish(makeEvent('fault-1'));
  await waitUntil(() => brokenAsync.closed);

  assert.equal(brokenSync.closed, true);
  assert.equal(brokenAsync.closed, true);
  assert.equal(healthy.closed, false);
  assert.deepEqual(healthyEvents, ['fault-1']);
  assert.equal(service.getStats().transportErrorsTotal, 2);

  // Fanout stress check: 100 topic-indexed subscribers x 400 events
  healthy.unsubscribe();
  let totalFrames = 0;
  for (let i = 0; i < 100; i += 1) {
    const topic = `topic.${i % 10}`;
    service.subscribe(
      {
        write: () => {
          totalFrames += 1;
          return true;
        },
      },
      { filter: { types: [topic] } },
    );
  }

  for (let n = 0; n < 400; n += 1) {
    service.publish(
      makeEvent(`burst-${n}`, {
        type: `topic.${n % 10}`,
        coalesceKey: `k-${n % 5}`,
      }),
    );
  }

  const stats = service.getStats();
  assert.equal(totalFrames, 4000); // 40 events per topic * 10 subscribers per topic
  assert.equal(stats.replayBufferUsage, 64); // strictly capped at replayBufferSize
  assert.ok(stats.dispatchLatencyMs.p99Ms < 50);

  // Also test HTTP 503 on handleHttpStream when maxSubscribers is full.
  for (let i = 0; i < 20; i += 1) {
    service.subscribe({ write: () => true });
  }
  const server = http.createServer((req, res) => {
    service.handleHttpStream(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const fullRes = await fetch(`http://127.0.0.1:${port}/stream`);
    assert.equal(fullRes.status, 503);
    assert.equal(fullRes.headers.get('retry-after'), '5');
  } finally {
    service.close();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
