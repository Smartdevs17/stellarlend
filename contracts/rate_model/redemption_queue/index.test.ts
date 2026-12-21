import { describe, expect, it, vi } from 'vitest';
import {
  RedemptionQueueError,
  RedemptionQueueService,
  type RedemptionQueueEvent,
} from './index';
import { RedemptionQueueAdminController } from '../../admin/redemption_queue';

const request = (overrides: Partial<{
  userAddress: string; assetAddress: string; amount: bigint;
  cooldownSeconds: number; idempotencyKey: string;
}> = {}) => ({
  userAddress: 'GUSER123',
  assetAddress: 'C_BOND',
  amount: 5_000n,
  cooldownSeconds: 10,
  idempotencyKey: 'redeem-request-0001',
  ...overrides,
});

function setup(deliver?: (deliveryKey: string) => Promise<string>) {
  let now = 1_700_000_000_000;
  const events: RedemptionQueueEvent[] = [];
  const service = new RedemptionQueueService(
    { maxDeliveryAttempts: 2 },
    {
      nowMs: () => now,
      deliver: deliver ? async (_item, key) => deliver(key) : async (_item, key) => `receipt:${key}`,
      onEvent: (event) => events.push(event),
    },
  );
  return { service, events, advance: (ms: number) => { now += ms; } };
}

function expectQueueError(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(RedemptionQueueError);
    expect((error as RedemptionQueueError).code).toBe(code);
    return;
  }
  throw new Error(`expected RedemptionQueueError ${code}`);
}

describe('redemption queue with idempotent delivery (#1904)', () => {
  it('enqueues a redemption and deduplicates an identical idempotency key', () => {
    const { service, events } = setup();
    const first = service.enqueue(request());
    const duplicate = service.enqueue(request());
    expect(duplicate.id).toBe(first.id);
    expect(duplicate.amount).toBe('5000');
    expect(service.list()).toHaveLength(1);
    expect(events.map((event) => event.type)).toEqual(['enqueued', 'deduplicated']);
  });

  it('rejects an invalid clock before accepting a request', () => {
    const service = new RedemptionQueueService({}, { nowMs: () => -1 });
    expectQueueError(() => service.enqueue(request()), 'INVALID_CLOCK');
    expect(service.list()).toHaveLength(0);
  });

  it('rejects reuse of an idempotency key for a different payload', () => {
    const { service } = setup();
    service.enqueue(request());
    expectQueueError(() => service.enqueue(request({ amount: 6_000n })), 'IDEMPOTENCY_CONFLICT');
    expect(service.list()).toHaveLength(1);
  });

  it('scopes idempotency keys to the user and validates requests', () => {
    const { service } = setup();
    const first = service.enqueue(request());
    const otherUser = service.enqueue(request({ userAddress: 'GUSER456' }));
    expect(otherUser.id).not.toBe(first.id);
    expectQueueError(() => service.enqueue(request({ amount: 0n })), 'INVALID_REQUEST');
    expectQueueError(() => service.enqueue(request({ idempotencyKey: 'short' })), 'INVALID_REQUEST');
  });

  it('does not deliver before unlock and returns a stable receipt after delivery', async () => {
    const { service, advance } = setup();
    const item = service.enqueue(request());
    await expect(service.deliver(item.id)).rejects.toMatchObject({ code: 'NOT_UNLOCKED' });
    advance(10_000);
    const delivered = await service.deliver(item.id);
    expect(delivered.status).toBe('delivered');
    expect(delivered.receipt).toBe(`receipt:${item.deliveryKey}`);
    expect(delivered.attempts).toBe(1);
    expect(await service.deliver(item.id)).toEqual(delivered);
  });

  it('coalesces concurrent deliveries into one downstream call', async () => {
    let resolveDelivery: ((receipt: string) => void) | undefined;
    const downstream = vi.fn(() => new Promise<string>((resolve) => { resolveDelivery = resolve; }));
    const { service, advance } = setup(() => downstream());
    const item = service.enqueue(request());
    advance(10_000);
    const first = service.deliver(item.id);
    const second = service.deliver(item.id);
    expect(downstream).toHaveBeenCalledTimes(1);
    resolveDelivery?.('shared-receipt');
    const [a, b] = await Promise.all([first, second]);
    expect(a.receipt).toBe('shared-receipt');
    expect(b.receipt).toBe('shared-receipt');
    expect(a.attempts).toBe(1);
  });

  it('retries a failed delivery with the same downstream idempotency key', async () => {
    const keys: string[] = [];
    let calls = 0;
    const { service, advance } = setup(async (key) => {
      keys.push(key);
      calls += 1;
      if (calls === 1) throw new Error('temporary downstream failure');
      return 'final-receipt';
    });
    const item = service.enqueue(request());
    advance(10_000);
    await expect(service.deliver(item.id)).rejects.toMatchObject({ code: 'DELIVERY_FAILED' });
    expect(service.get(item.id)?.status).toBe('failed');
    const delivered = await service.retry(item.id);
    expect(delivered.status).toBe('delivered');
    expect(keys).toEqual([item.deliveryKey, item.deliveryKey]);
    expect(delivered.attempts).toBe(2);
  });

  it('enforces attempt limits and allows failed items to be cancelled', async () => {
    let calls = 0;
    const { service, advance } = setup(async () => {
      calls += 1;
      throw new Error('downstream unavailable');
    });
    const item = service.enqueue(request());
    advance(10_000);
    await expect(service.deliver(item.id)).rejects.toMatchObject({ code: 'DELIVERY_FAILED' });
    await expect(service.retry(item.id)).rejects.toMatchObject({ code: 'DELIVERY_FAILED' });
    expect(calls).toBe(2);
    await expect(service.retry(item.id)).rejects.toMatchObject({ code: 'ATTEMPTS_EXHAUSTED' });
    expect(service.cancel(item.id)).toBe(true);
    expect(service.get(item.id)?.status).toBe('cancelled');
    expect(service.cancel(item.id)).toBe(false);
  });

  it('exposes metrics and emits delivery lifecycle events', async () => {
    const { service, events, advance } = setup();
    const item = service.enqueue(request());
    advance(10_000);
    await service.deliver(item.id);
    expect(service.getMetrics()).toEqual({
      queued: 0, processing: 0, delivered: 1, failed: 0, cancelled: 0,
    });
    expect(events.map((event) => event.type)).toEqual(['enqueued', 'delivery_started', 'delivered']);
  });

  it('requires an authorised administrator for delivery and inspection', async () => {
    const { service, advance } = setup();
    const item = service.enqueue(request());
    const admin = new RedemptionQueueAdminController({ service, admins: ['GADMIN'] });
    expectQueueError(() => admin.get('GOTHER', item.id), 'UNAUTHORIZED');
    advance(10_000);
    const delivered = await admin.deliver('GADMIN', item.id);
    expect(delivered.status).toBe('delivered');
    expect(admin.get('GADMIN', item.id)?.receipt).toBe(delivered.receipt);
    expect(admin.getMetrics('GADMIN').delivered).toBe(1);
  });
});
