import { describe, expect, it, vi } from 'vitest';
import { AdminRedemptionQueueController, RedemptionQueueError } from './redemption_queue';

const input = {
  idempotencyKey: 'admin-redeem-1',
  userAddress: 'GUSER123',
  assetAddress: 'CASSET123',
  amount: 2500n,
  cooldownSeconds: 30,
  nowSeconds: 500,
};

describe('admin redemption queue controller (#1904)', () => {
  it('requires a configured operator and audits enqueue and delivery', async () => {
    const events: unknown[] = [];
    const controller = new AdminRedemptionQueueController({
      operators: ['admin-1'],
      onEvent: (event) => events.push(event),
    });

    await expect(controller.enqueue('outsider', input)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    const queued = await controller.enqueue('admin-1', input);
    const deliver = vi.fn(async () => 'tx-123');
    const completed = await controller.deliver('admin-1', queued.id, 530, deliver);

    expect(completed.status).toBe('delivered');
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(events).toContainEqual({
      type: 'admin_action',
      action: 'enqueue',
      actor: 'admin-1',
      redemptionId: queued.id,
    });
    expect(events).toContainEqual({
      type: 'admin_action',
      action: 'deliver',
      actor: 'admin-1',
      redemptionId: queued.id,
    });
  });

  it('authorizes and audits queue reads', async () => {
    const events: unknown[] = [];
    const controller = new AdminRedemptionQueueController({
      operators: ['admin-1'],
      onEvent: (event) => events.push(event),
    });
    const queued = await controller.enqueue('admin-1', input);

    await expect(controller.get('outsider', queued.id)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(controller.list('outsider')).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(controller.get('admin-1', queued.id)).resolves.toEqual(queued);
    await expect(controller.list('admin-1')).resolves.toEqual([queued]);
    await expect(controller.getMetrics('outsider')).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(controller.getMetrics('admin-1')).resolves.toEqual({
      queued: 1, delivered: 0, deliveryAttempts: 0, deliveryFailures: 0, rejected: 0,
    });
    expect(events).toContainEqual({
      type: 'admin_action',
      action: 'metrics',
      actor: 'admin-1',
    });
    expect(events).toContainEqual({
      type: 'admin_action',
      action: 'get',
      actor: 'admin-1',
      redemptionId: queued.id,
    });
    expect(events).toContainEqual({
      type: 'admin_action',
      action: 'list',
      actor: 'admin-1',
    });
  });

  it('audits an authorized delivery attempt even when the adapter fails', async () => {
    const events: unknown[] = [];
    const controller = new AdminRedemptionQueueController({
      operators: ['admin-1'],
      onEvent: (event) => events.push(event),
    });
    const queued = await controller.enqueue('admin-1', input);

    await expect(
      controller.deliver('admin-1', queued.id, 530, async () => {
        throw new Error('delivery provider unavailable');
      }),
    ).rejects.toMatchObject({ code: 'DELIVERY_FAILED' });

    expect(events).toContainEqual({
      type: 'admin_action',
      action: 'deliver',
      actor: 'admin-1',
      redemptionId: queued.id,
    });
    expect(events).toContainEqual(expect.objectContaining({
      type: 'delivery_failed',
      id: queued.id,
    }));
  });

  it('rejects empty or malformed operator rosters', () => {
    expect(() => new AdminRedemptionQueueController({ operators: [] })).toThrow(RedemptionQueueError);
    expect(() => new AdminRedemptionQueueController({ operators: ['not an id'] })).toThrow(RedemptionQueueError);
  });
});
