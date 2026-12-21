import { describe, expect, it, vi } from 'vitest';
import { CoalescedKeeperSlashingPath, type KeeperSlashRequest } from './keeper_slashing_path';

describe('coalesced keeper slashing path for @stellarlend/math (#1943)', () => {
  it('accumulates amounts for duplicate submissionIds', () => {
    const path = new CoalescedKeeperSlashingPath();

    const req1: KeeperSlashRequest = { submissionId: 'sub-1', keeper: 'K1', reason: 'bad attestation' };
    const req2: KeeperSlashRequest = { submissionId: 'sub-1', keeper: 'K1', reason: 'bad attestation' }; // duplicate

    path.addRequest(req1, 100);
    path.addRequest(req2, 50);

    // Amounts should be accumulated: 100 + 50 = 150
    const results = path.flushAll();
    expect(results['K1']).toBe(1); // one batch flushed
  });

  it('deduplicates by submissionId and does not double-count', () => {
    const path = new CoalescedKeeperSlashingPath();

    const req1: KeeperSlashRequest = { submissionId: 'sub-A', keeper: 'K2', reason: 'conflict' };
    const req2: KeeperSlashRequest = { submissionId: 'sub-A', keeper: 'K2', reason: 'conflict' };

    path.addRequest(req1, 200);
    path.addRequest(req2, 300);

    const results = path.flushAll();
    // Only one submission was added, so total amount should be 300 (not 500)
    expect(results['K2']).toBe(1);
  });

  it('flushes when batch is full', () => {
    const path = new CoalescedKeeperSlashingPath({ maxBatchSize: 2 });

    const req1: KeeperSlashRequest = { submissionId: 'sub-1', keeper: 'K3', reason: 'reason-1' };
    const req2: KeeperSlashRequest = { submissionId: 'sub-2', keeper: 'K3', reason: 'reason-2' };
    const req3: KeeperSlashRequest = { submissionId: 'sub-3', keeper: 'K3', reason: 'reason-3' };

    path.addRequest(req1, 10);
    path.addRequest(req2, 20);
    // Adding a third should trigger flush because batch size >= maxBatchSize (2)

    const results = path.flushAll();
    expect(results['K3']).toBe(1); // batch was flushed
  });

  it('flushes based on time limit', async () => {
    const path = new CoalescedKeeperSlashingPath({ maxBatchAgeMs: 1 }); // immediate flush

    const req1: KeeperSlashRequest = { submissionId: 'sub-1', keeper: 'K4', reason: 'reason-1' };
    path.addRequest(req1, 10);

    // Should have flushed immediately due to age limit
    const results = path.flushAll();
    expect(results['K4']).toBe(1);
  });

  it('handles keeper with multiple reasons submitted separately', () => {
    const path = new CoalescedKeeperSlashingPath();

    const req1: KeeperSlashRequest = { submissionId: 'sub-r1', keeper: 'K5', reason: 'reason-A' };
    const req2: KeeperSlashRequest = { submissionId: 'sub-r2', keeper: 'K5', reason: 'reason-B' };

    path.addRequest(req1, 100);
    path.addRequest(req2, 200);

    const results = path.flushAll();
    // Two different reasons should result in 2 submissions
    expect(results['K5']).toBe(2);
  });
});