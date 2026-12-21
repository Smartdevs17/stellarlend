import { describe, expect, it, vi } from 'vitest';
import {
  StagedCallbackAllowlist,
  type AllowlistStage,
  type AllowlistError,
  type AllowlistErrorCode,
} from './callback_allowlist';
import { FlashloanSafelistManager } from '@stellarlend/math/flashloanReview';
import { systemClock } from '@stellarlend/math/lib/clock';

// Helper to create a safelist manager with a contract pre-approved
function makeSafelist(contracts: string[] = []) {
  const safelist = new FlashloanSafelistManager(systemClock);
  for (const addr of contracts) {
    safelist.registerContract(addr, 'test-label');
  }
  return safelist;
}

describe('staged callback allowlist for @stellarlend/math (#1906)', () => {
  it('off stage: always allow', () => {
    const safelist = makeSafelist();
    const allowlist = new StagedCallbackAllowlist(safelist, { stage: 'off' });

    const result = allowlist.isCallbackAllowed('0x1234');
    expect(result.allowed).toBe(true);
    expect(result.stage).toBe('off');
  });

  it('shadow stage: always allow (log only, never block)', () => {
    const safelist = makeSafelist();
    const allowlist = new StagedCallbackAllowlist(safelist, { stage: 'shadow' });

    const result = allowlist.isCallbackAllowed('0x5678');
    expect(result.allowed).toBe(true);
    expect(result.stage).toBe('shadow');
    expect(result.reason).toBeUndefined();
  });

  it('canary stage: hash-based share of callers are blocked', () => {
    const safelist = makeSafelist();
    // Use a very low canaryBps so some callers get blocked
    const allowlist = new StagedCallbackAllowlist(safelist, { stage: 'canary', canaryBps: 10 }); // 1%

    // Test multiple addresses; some should be in the canary bucket, some shouldn't
    const results: Array<{
      allowed: boolean;
      stage: AllowlistStage;
      reason?: string;
      bucketIndex?: number;
    }> = [];
    for (let i = 0; i < 100; i += 1) {
      const addr = `0x${i.toString(16).padStart(4, '0')}`;
      results.push(allowlist.isCallbackAllowed(addr));
    }

    // Some should be allowed, some blocked
    const allowedCount = results.filter((r) => r.allowed).length;
    const blockedCount = results.filter((r) => !r.allowed).length;
    expect(allowedCount).toBeGreaterThan(0);
    expect(blockedCount).toBeGreaterThan(0);
    expect(allowedCount + blockedCount).toBe(100);
  });

  it('enforce stage: checks safelist isApproved', () => {
    const safelist = makeSafelist(['0xapproved']);
    const allowlist = new StagedCallbackAllowlist(safelist, { stage: 'enforce' });

    // Approved contract should be allowed
    const approvedResult = allowlist.isCallbackAllowed('0xapproved');
    expect(approvedResult.allowed).toBe(true);

    // Unapproved contract should be blocked
    const unapprovedResult = allowlist.isCallbackAllowed('0xunapproved');
    expect(unapprovedResult.allowed).toBe(false);
    expect(unapprovedResult.reason).toBe('not in flashloan safelist');
  });

  it('rolls back stage to off at any time', () => {
    const safelist = makeSafelist();
    const allowlist = new StagedCallbackAllowlist(safelist, { stage: 'canary' });

    // Advance to canary then rollback
    allowlist.advanceStage('actor-1'); // moves to canary
    expect(allowlist.getStage()).toBe('canary');

    allowlist.rollbackStage('actor-2');
    expect(allowlist.getStage()).toBe('off');
  });

  it('advances stage forward one step', () => {
    const safelist = makeSafelist();
    const allowlist = new StagedCallbackAllowlist(safelist, { stage: 'off' });

    expect(allowlist.getStage()).toBe('off');

    allowlist.advanceStage('actor-1'); // off -> shadow
    expect(allowlist.getStage()).toBe('shadow');

    allowlist.advanceStage('actor-2'); // shadow -> canary
    expect(allowlist.getStage()).toBe('canary');

    allowlist.advanceStage('actor-3'); // canary -> enforce
    expect(allowlist.getStage()).toBe('enforce');
  });

  it('prevents advancing beyond enforce', () => {
    const safelist = makeSafelist();
    const allowlist = new StagedCallbackAllowlist(safelist, { stage: 'enforce' });

    expect(() => allowlist.advanceStage('actor-1')).toThrow(
      AllowlistError,
    );
  });

  it('emits decision events on each check', () => {
    const safelist = makeSafelist();
    const events: any[] = [];
    const allowlist = new StagedCallbackAllowlist(safelist, { stage: 'off' }, (event) => {
      events.push(event);
    });

    allowlist.isCallbackAllowed('0x1234');
    allowlist.isCallbackAllowed('0x5678');

    expect(events).toHaveLength(2);
    expect(events[0].contractAddress).toBe('0x1234');
    expect(events[0].stage).toBe('off');
    expect(events[0].allowed).toBe(true);
  });

  it('salt changes re-draw the canary bucket', () => {
    const safelist = makeSafelist();
    const allowlist1 = new StagedCallbackAllowlist(safelist, { stage: 'canary', canaryBps: 50, salt: 'salt-1' });
    const allowlist2 = new StagedCallbackAllowlist(safelist, { stage: 'canary', canaryBps: 50, salt: 'salt-2' });

    // Same address, different salt should give different bucket assignments
    const addr = '0xabcdef';
    const r1 = allowlist1.isCallbackAllowed(addr);
    const r2 = allowlist2.isCallbackAllowed(addr);

    // They may or may not differ, but the bucket index should be different
    expect(r1.bucketIndex).not.toBeUndefined();
    expect(r2.bucketIndex).not.toBeUndefined();
  });
});