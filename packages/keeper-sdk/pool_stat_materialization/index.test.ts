import { describe, expect, it } from 'vitest';
import { materializePoolStats, type PoolStats } from './index';

const report = { id: 'report', pool: 'usdc', ledger: 10, reason: 'incorrect debt' };
const stats: PoolStats = { pool: 'usdc', ledger: 10, supplied: 100n, borrowed: 20n };

describe('pool stat materialization', () => {
  it('uses authoritative stats and refuses duplicate or stale writes', async () => {
    let ledger = -1;
    const store = { loadFinalized: async () => stats, commitIfNewer: async (s: Readonly<PoolStats>) => {
      if (s.ledger <= ledger) return false; ledger = s.ledger; return true;
    } };
    expect(await materializePoolStats(report, store, () => {})).toEqual(stats);
    await expect(materializePoolStats(report, store, () => {})).rejects.toThrow('STALE_OR_DUPLICATE');
  });
  it.each([{ pool: 'other' }, { ledger: 9 }, { borrowed: -1n }, { supplied: -1n }])
    ('rejects inconsistent authoritative snapshots', async patch => {
      await expect(materializePoolStats(report, { loadFinalized: async () => ({ ...stats, ...patch }),
        commitIfNewer: async () => { throw new Error('write reached'); } }, () => {})).rejects.toThrow('INVALID_STATS');
    });
  it('rejects malformed reports and audits storage failures without report content', async () => {
    const outcomes: string[] = [];
    const store = { loadFinalized: async (): Promise<PoolStats> => { throw new Error('SOURCE_UNAVAILABLE'); },
      commitIfNewer: async () => true };
    await expect(materializePoolStats({ ...report, ledger: NaN }, store, e => outcomes.push(e))).rejects.toThrow('INVALID_REPORT');
    await expect(materializePoolStats(report, store, e => outcomes.push(e))).rejects.toThrow('SOURCE_UNAVAILABLE');
    expect(outcomes).toEqual(['INVALID_REPORT', 'SOURCE_UNAVAILABLE']);
  });
});
