import { describe, expect, it } from 'vitest';
import { submitSlashingEvidence, validateBorrowCap, type BorrowCapEvidence } from './index';
import { checkLiquidationBorrowCap } from '../../liquidation/borrow_cap';

const state = { pool: 'usdc', cap: 100n, debt: 90n };
const evidence: BorrowCapEvidence = { id: 'tx:operation', keeper: 'keeper', pool: 'usdc', observedAt: 100,
  claimedDebt: 1n, canonicalDebt: 90n };

describe('borrow cap and slashing evidence', () => {
  it('accepts the exact boundary and preserves integer precision', () => {
    expect(validateBorrowCap(state, 10n)).toBe(100n);
    expect(validateBorrowCap({ ...state, cap: 10n ** 30n, debt: 0n }, 10n ** 30n)).toBe(10n ** 30n);
  });
  it.each([0n, -1n, 11n])('rejects invalid or over-cap borrowing %s', amount => {
    const events: string[] = [];
    expect(() => checkLiquidationBorrowCap(state, amount, e => events.push(e))).toThrow();
    expect(events).toHaveLength(1);
  });
  it('requires verified evidence and records it once', async () => {
    let recorded = false;
    const store = { verify: async () => true, recordOnce: async () => {
      if (recorded) return false; recorded = true; return true;
    } };
    await submitSlashingEvidence(evidence, 'usdc', 150, store);
    await expect(submitSlashingEvidence(evidence, 'usdc', 150, store)).rejects.toThrow('EVIDENCE_REPLAYED');
    await expect(submitSlashingEvidence(evidence, 'usdc', 150, { ...store, verify: async () => false }))
      .rejects.toThrow('UNVERIFIED_EVIDENCE');
  });
  it.each([{ pool: 'other' }, { observedAt: 151 }, { observedAt: -1 }, { claimedDebt: 90n }, { id: '' }])
    ('rejects invalid evidence before storage', async patch => {
      const store = { verify: async () => { throw new Error('storage reached'); }, recordOnce: async () => true };
      await expect(submitSlashingEvidence({ ...evidence, ...patch }, 'usdc', 150, store)).rejects.toThrow('INVALID_EVIDENCE');
    });
  it('rejects stale evidence', async () => {
    await expect(submitSlashingEvidence(evidence, 'usdc', 3701,
      { verify: async () => true, recordOnce: async () => true })).rejects.toThrow('INVALID_EVIDENCE');
  });
});
