import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  EVENT_ID_HEADER,
  InsolvencyFlagError,
  InsolvencyFlagRegistry,
  isRetryableStatus,
  shortfallOf,
  SIGNATURE_HEADER,
  WebhookFanout,
  type InsolvencyEvent,
  type WebhookRequest,
} from './index';

const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return (e as InsolvencyFlagError).code;
  }
  return 'OK';
};

const pos = (collateral: bigint, debt: bigint, account = 'GA') => ({ account, collateralValue: collateral, debtValue: debt });
const SECRET = 'x'.repeat(32);

describe('insolvency flag (#1885)', () => {
  it('computes shortfall only when debt exceeds collateral', () => {
    expect(shortfallOf(pos(100n, 120n))).toBe(20n);
    expect(shortfallOf(pos(100n, 100n))).toBe(0n);
  });

  it('raises once, tracks shortfall, and clears only past the buffer', () => {
    const events: InsolvencyEvent[] = [];
    const registry = new InsolvencyFlagRegistry({ clearBufferBps: 500, onEvent: (e) => void events.push(e) });
    expect(registry.evaluate(pos(100n, 100n), 1)).toBeNull();
    expect(registry.evaluate(pos(100n, 120n), 2)).toMatchObject({ type: 'insolvency.flagged', id: 'GA:insolvency.flagged:2', shortfall: '20' });
    expect(registry.evaluate(pos(100n, 150n), 3)).toBeNull();
    expect(registry.get('GA')).toMatchObject({ flaggedAt: 2, shortfall: 50n });
    // Solvent but within 5% of debt: stays flagged so it does not flap.
    expect(registry.evaluate(pos(104n, 100n), 4)).toBeNull();
    expect(registry.get('GA')).toBeDefined();
    expect(registry.evaluate(pos(105n, 100n), 5)).toMatchObject({ type: 'insolvency.cleared', shortfall: '0' });
    expect(registry.get('GA')).toBeUndefined();
    expect(events.map((e) => e.type)).toEqual(['insolvency.flagged', 'insolvency.cleared']);
  });

  it('clears a zero-debt position immediately', () => {
    const registry = new InsolvencyFlagRegistry();
    registry.evaluate(pos(0n, 1n), 1);
    expect(registry.evaluate(pos(0n, 0n), 2)?.type).toBe('insolvency.cleared');
  });

  it.each([[{ account: '', collateralValue: 1n, debtValue: 1n }], [pos(-1n, 1n)], [{ account: 'a', collateralValue: 1, debtValue: 1n }]])(
    'rejects invalid valuation %#',
    (p) => {
      expect(code(() => new InsolvencyFlagRegistry().evaluate(p as never, 1))).toBe('INVALID_POSITION');
    },
  );

  it('rejects an out-of-range buffer and survives a throwing hook', () => {
    expect(() => new InsolvencyFlagRegistry({ clearBufferBps: -1 })).toThrow(RangeError);
    const registry = new InsolvencyFlagRegistry({ onEvent: () => { throw new Error('hook'); } });
    expect(registry.evaluate(pos(1n, 2n), 1)?.type).toBe('insolvency.flagged');
  });
});

describe('insolvency webhook fan-out (#1885)', () => {
  const event = new InsolvencyFlagRegistry().evaluate(pos(1n, 2n), 7)!;
  const noSleep = { sleep: async () => undefined };

  it('signs every payload and sends the event id for deduplication', async () => {
    const sent: WebhookRequest[] = [];
    const fanout = new WebhookFanout({ transport: async (r) => (sent.push(r), 204), ...noSleep });
    fanout.subscribe({ id: 'ops', url: 'https://hooks.example.com/insolvency', secret: SECRET });
    expect(await fanout.dispatch(event)).toEqual([{ subscriberId: 'ops', status: 'delivered', attempts: 1, httpStatus: 204 }]);
    const [req] = sent;
    expect(JSON.parse(req!.body)).toEqual(event);
    expect(req!.headers[EVENT_ID_HEADER]).toBe(event.id);
    expect(req!.headers[SIGNATURE_HEADER]).toBe(`sha256=${createHmac('sha256', SECRET).update(req!.body).digest('hex')}`);
  });

  it('retries transient failures with exponential backoff', async () => {
    const delays: number[] = [];
    const statuses = [503, 429];
    const counters: string[] = [];
    const fanout = new WebhookFanout({
      transport: async () => statuses.shift() ?? 200,
      sleep: async (ms) => void delays.push(ms),
      baseDelayMs: 100,
      metrics: { increment: (n) => void counters.push(n) },
    });
    fanout.subscribe({ id: 'a', url: 'https://a.example.com', secret: SECRET });
    expect((await fanout.dispatch(event))[0]).toMatchObject({ status: 'delivered', attempts: 3 });
    expect(delays).toEqual([100, 200]);
    expect(counters).toEqual(['insolvency_webhook.retry', 'insolvency_webhook.retry', 'insolvency_webhook.delivered']);
  });

  it('gives up immediately on a permanent 4xx and after max attempts on network errors', async () => {
    let calls = 0;
    const fanout = new WebhookFanout({
      transport: async (r) => {
        calls += 1;
        if (r.url.includes('gone')) return 410;
        throw new Error('ECONNRESET');
      },
      maxAttempts: 2,
      ...noSleep,
    });
    fanout.subscribe({ id: 'gone', url: 'https://gone.example.com', secret: SECRET });
    fanout.subscribe({ id: 'down', url: 'https://down.example.com', secret: SECRET });
    const results = await fanout.dispatch(event);
    expect(results).toEqual([
      { subscriberId: 'gone', status: 'failed', attempts: 1, httpStatus: 410, error: 'HTTP 410' },
      { subscriberId: 'down', status: 'failed', attempts: 2, error: 'ECONNRESET' },
    ]);
    expect(calls).toBe(3);
    expect(isRetryableStatus(400)).toBe(false);
  });

  it('isolates a broken subscriber from a healthy one and honours event filters', async () => {
    const fanout = new WebhookFanout({
      transport: async (r) => (r.url.includes('bad') ? 500 : 200),
      maxAttempts: 1,
      ...noSleep,
    });
    fanout.subscribe({ id: 'bad', url: 'https://bad.example.com', secret: SECRET });
    fanout.subscribe({ id: 'good', url: 'https://good.example.com', secret: SECRET });
    fanout.subscribe({ id: 'clears', url: 'https://c.example.com', secret: SECRET, events: ['insolvency.cleared'] });
    expect((await fanout.dispatch(event)).map((d) => [d.subscriberId, d.status])).toEqual([
      ['bad', 'failed'],
      ['good', 'delivered'],
      ['clears', 'skipped'],
    ]);
    expect(fanout.unsubscribe('bad')).toBe(true);
  });

  it.each([
    ['http://hooks.example.com', SECRET],
    ['https://127.0.0.1/hook', SECRET],
    ['https://user:pw@hooks.example.com', SECRET],
    ['not a url', SECRET],
    ['https://hooks.example.com', 'short'],
  ])('refuses subscriber %s', (url, secret) => {
    const fanout = new WebhookFanout({ transport: async () => 200 });
    expect(code(() => fanout.subscribe({ id: 's', url, secret }))).toBe('INVALID_SUBSCRIBER');
  });

  it('refuses duplicate subscribers and bad retry settings', () => {
    const fanout = new WebhookFanout({ transport: async () => 200 });
    fanout.subscribe({ id: 's', url: 'https://h.example.com', secret: SECRET });
    expect(code(() => fanout.subscribe({ id: 's', url: 'https://h.example.com', secret: SECRET }))).toBe('DUPLICATE_SUBSCRIBER');
    expect(() => new WebhookFanout({ transport: async () => 200, maxAttempts: 0 })).toThrow(RangeError);
  });
});
