import { describe, expect, it, vi } from 'vitest';
import { TimelockedAccrualCheckpointGovernor } from './per_asset_accrual_checkpoint';

describe('TimelockedAccrualCheckpointGovernor (#1983)', () => {
  it('enforces quorum, timelock delay, monotonicity, and non-replay', () => {
    const onEvent = vi.fn();
    const gov = new TimelockedAccrualCheckpointGovernor({
      signers: ['S1', 'S2', 'S3'],
      quorum: 2,
      minDelaySeconds: 3600,
      onEvent,
    });

    const p1 = gov.propose('S1', { asset: 'USDC', accrualIndex: 1_050_000n, checkpointTimestamp: 1000 }, 1000);
    expect(() => gov.execute(p1.id, 5000)).toThrow(/Insufficient approvals/);
    expect(() => gov.approve(p1.id, 'OUTSIDER')).toThrow(/Unauthorized signer/);

    gov.approve(p1.id, 'S2');
    expect(() => gov.execute(p1.id, 4599)).toThrow(/Timelock not expired/);

    const committed = gov.execute(p1.id, 4600);
    expect(committed.accrualIndex).toBe(1_050_000n);
    expect(() => gov.execute(p1.id, 4700)).toThrow(/already executed/);
    expect(() =>
      gov.propose('S1', { asset: 'USDC', accrualIndex: 1_000_000n, checkpointTimestamp: 2000 }, 5000),
    ).toThrow(/Non-monotonic accrualIndex/);
    expect(onEvent).toHaveBeenCalled();
  });
});
