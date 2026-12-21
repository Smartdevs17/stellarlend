import { describe, expect, it } from 'vitest';
import {
  boostedWeight,
  canaryBucket,
  legacyWeight,
  VotingWeightError,
  VotingWeightRollout,
  type RolloutConfig,
  type RolloutEvent,
} from './voting_weight';

const params = { maxLockSeconds: 1_000, maxBoostBps: 25_000 };
const config: RolloutConfig = { params, canaryBps: 5_000, salt: 'v1', maxDivergenceBps: 20_000 };
const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return (e as VotingWeightError).code;
  }
  return 'OK';
};
const voter = (id: string, staked: bigint, lockedUntil = 0) => ({ voter: id, staked, lockedUntil });

describe('voting weight maths (#1886)', () => {
  it('boosts linearly with remaining lock and never below legacy', () => {
    expect(boostedWeight(voter('a', 100n), params, 0)).toBe(100n);
    expect(boostedWeight(voter('a', 100n, 500), params, 0)).toBe(175n);
    expect(boostedWeight(voter('a', 100n, 1_000), params, 0)).toBe(250n);
    expect(boostedWeight(voter('a', 100n, 9_999), params, 0)).toBe(250n);
    expect(boostedWeight(voter('a', 100n, 500), params, 600)).toBe(100n);
    expect(legacyWeight(voter('a', 100n, 1_000))).toBe(100n);
  });

  it.each([
    [() => boostedWeight(voter('', 1n), params, 0)],
    [() => boostedWeight(voter('a', -1n), params, 0)],
    [() => boostedWeight(voter('a', 1n, -5), params, 0)],
    [() => boostedWeight(voter('a', 1n), { maxLockSeconds: 0, maxBoostBps: 20_000 }, 0)],
    [() => boostedWeight(voter('a', 1n), { maxLockSeconds: 10, maxBoostBps: 9_999 }, 0)],
    [() => new VotingWeightRollout({ ...config, canaryBps: 0 })],
    [() => new VotingWeightRollout({ ...config, maxDivergenceBps: -1 })],
  ])('rejects invalid input %#', (fn) => {
    expect(code(fn)).toBe('INVALID_INPUT');
  });

  it('buckets voters deterministically and roughly to the canary share', () => {
    expect(canaryBucket('alice', 'v1')).toBe(canaryBucket('alice', 'v1'));
    const inCanary = Array.from({ length: 2_000 }, (_, i) => canaryBucket(`G${i}`, 'v1')).filter((b) => b < 5_000).length;
    expect(inCanary).toBeGreaterThan(900);
    expect(inCanary).toBeLessThan(1_100);
  });
});

describe('voting weight staged rollout (#1886)', () => {
  it('walks legacy -> shadow -> canary -> full one step at a time', () => {
    const events: RolloutEvent[] = [];
    const rollout = new VotingWeightRollout(config, (e) => void events.push(e));
    expect(rollout.stage).toBe('legacy');
    expect(rollout.advance('ops')).toBe('shadow');
    expect(rollout.advance('ops')).toBe('canary');
    expect(rollout.advance('ops')).toBe('full');
    expect(code(() => rollout.advance('ops'))).toBe('INVALID_STAGE_CHANGE');
    expect(events.filter((e) => e.type === 'stage_changed').map((e) => (e as { to: string }).to)).toEqual([
      'shadow',
      'canary',
      'full',
    ]);
  });

  it('uses legacy weight in shadow while recording divergence', () => {
    const events: RolloutEvent[] = [];
    const rollout = new VotingWeightRollout(config, (e) => void events.push(e));
    rollout.advance('ops');
    const result = rollout.weightAtStage('shadow', voter('a', 100n, 1_000), 0);
    expect(result).toMatchObject({ weight: 100n, source: 'legacy', boosted: 250n });
    expect(rollout.observedDivergenceBps).toBe(15_000);
    expect(events.at(-1)).toMatchObject({ type: 'divergence', voter: 'a', divergenceBps: 15_000 });
    expect(rollout.weightAtStage('shadow', voter('z', 0n, 1_000), 0).weight).toBe(0n);
  });

  it('refuses to leave shadow while divergence is above the limit', () => {
    const rollout = new VotingWeightRollout({ ...config, maxDivergenceBps: 10_000 });
    rollout.advance('ops');
    rollout.weightAtStage('shadow', voter('a', 100n, 1_000), 0);
    expect(code(() => rollout.advance('ops'))).toBe('DIVERGENCE_TOO_HIGH');
    expect(rollout.stage).toBe('shadow');
  });

  it('gives the canary slice boosted weight and everyone else legacy', () => {
    const rollout = new VotingWeightRollout(config);
    const voters = Array.from({ length: 50 }, (_, i) => voter(`G${i}`, 100n, 1_000));
    for (const v of voters) {
      const r = rollout.weightAtStage('canary', v, 0);
      const inCanary = canaryBucket(v.voter, 'v1') < 5_000;
      expect(r).toMatchObject({ source: inCanary ? 'boosted' : 'legacy', weight: inCanary ? 250n : 100n });
    }
    expect(rollout.weightAtStage('full', voters[0]!, 0)).toMatchObject({ source: 'boosted', weight: 250n });
  });

  it('pins the stage per proposal so a stage change never moves an open vote', () => {
    const rollout = new VotingWeightRollout(config);
    expect(rollout.openProposal('p1')).toBe('legacy');
    rollout.advance('ops');
    rollout.advance('ops');
    rollout.advance('ops');
    expect(rollout.openProposal('p1')).toBe('legacy');
    expect(rollout.openProposal('p2')).toBe('full');
    const v = voter('a', 100n, 1_000);
    expect(rollout.weightFor('p1', v, 0).weight).toBe(100n);
    expect(rollout.weightFor('p2', v, 0).weight).toBe(250n);
    expect(code(() => rollout.weightFor('missing', v, 0))).toBe('UNKNOWN_PROPOSAL');
    expect(code(() => rollout.openProposal(''))).toBe('INVALID_INPUT');
  });

  it('rolls back to legacy from any stage and resets divergence on re-entering shadow', () => {
    const rollout = new VotingWeightRollout({ ...config, maxDivergenceBps: 10_000 });
    expect(code(() => rollout.rollback('ops'))).toBe('INVALID_STAGE_CHANGE');
    rollout.advance('ops');
    rollout.weightAtStage('shadow', voter('a', 100n, 1_000), 0);
    expect(rollout.rollback('ops')).toBe('legacy');
    rollout.advance('ops');
    expect(rollout.observedDivergenceBps).toBe(0);
    expect(rollout.advance('ops')).toBe('canary');
  });

  it('isolates a throwing observability hook', () => {
    const rollout = new VotingWeightRollout(config, () => {
      throw new Error('hook');
    });
    expect(rollout.advance('ops')).toBe('shadow');
  });
});
