import { describe, expect, it } from 'vitest';
import { CoalescedKeeperSlashingPath, type KeeperSlashRequest } from './index';

describe('coalesced keeper slashing path (#1943)', () => {
  it('accumulates amounts for duplicate submissionIds', () => {
    const path = new CoalescedKeeperSlashingPath();

    const req1: KeeperSlashRequest = { submissionId: 'sub-1', keeper: 'K1', reason: 'bad attestation' };
    const req2: KeeperSlashRequest = { submissionId: 'sub-1', keeper: 'K1', reason: 'bad attestation' };

    path.addRequest(req1, 100);
    path.addRequest(req2, 50);

    const batch = path['perKeeperBatches']?.get('K1');
    expect(batch).toBeDefined();
    expect(batch?.length).toBe(1);
    expect(batch?.[0]?.accumulatedAmount).toBe(150);
  });

  it('does not double-count different submissionIds', () => {
    const path = new CoalescedKeeperSlashingPath();

    const req1: KeeperSlashRequest = { submissionId: 'sub-A', keeper: 'K2', reason: 'conflict' };
    const req2: KeeperSlashRequest = { submissionId: 'sub-A', keeper: 'K2', reason: 'conflict' };

    path.addRequest(req1, 200);
    path.addRequest(req2, 300);

    const batch = path['perKeeperBatches']?.get('K2');
    expect(batch).toBeDefined();
    expect(batch?.length).toBe(1);
    expect(batch?.[0]?.accumulatedAmount).toBe(500);
  });

  it('flush returns entry count when batch is full', async () => {
    const path = new CoalescedKeeperSlashingPath({ maxBatchSize: 3 });

    const req1: KeeperSlashRequest = { submissionId: 'sub-1', keeper: 'K3', reason: 'reason-1' };
    const req2: KeeperSlashRequest = { submissionId: 'sub-2', keeper: 'K3', reason: 'reason-2' };

    path.addRequest(req1, 10);
    path.addRequest(req2, 20);

    const results = await path.flushAll();
    expect(results).toHaveProperty('K3');
    expect(results['K3']).toBe(2);
  });

  it('canary-style flush with time limit', async () => {
    const path = new CoalescedKeeperSlashingPath({ maxBatchAgeMs: 1 });

    const req1: KeeperSlashRequest = { submissionId: 'sub-1', keeper: 'K4', reason: 'reason-1' };
    path.addRequest(req1, 10);

    const results = await path.flushAll();
    expect(results).toHaveProperty('K4');
    expect(results['K4']).toBe(1);
  });

  it('different reasons result in separate batch entries', () => {
    const path = new CoalescedKeeperSlashingPath();

    const req1: KeeperSlashRequest = { submissionId: 'sub-r1', keeper: 'K5', reason: 'reason-A' };
    const req2: KeeperSlashRequest = { submissionId: 'sub-r2', keeper: 'K5', reason: 'reason-B' };

    path.addRequest(req1, 100);
    path.addRequest(req2, 200);

    const batch = path['perKeeperBatches']?.get('K5');
    expect(batch).toBeDefined();
    expect(batch?.length).toBe(2);
  });
});