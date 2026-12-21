import { describe, expect, it } from 'vitest';
import { VotingWeightError, VotingWeightRollout } from '../../governance/voting_weight';
import { excludeLiquidatableCollateral, isLiquidatable, liquidationAwareWeight } from './index';

const rollout = () =>
  new VotingWeightRollout({ params: { maxLockSeconds: 1_000, maxBoostBps: 20_000 }, canaryBps: 5_000, salt: 's', maxDivergenceBps: 10_000 });
const alice = { voter: 'alice', staked: 1_000n, lockedUntil: 1_000 };

describe('liquidation-aware voting weight (#1886)', () => {
  it('treats health factor below 1.0 as liquidatable', () => {
    expect(isLiquidatable({ voter: 'a', pledged: 1n, healthFactorBps: 9_999 })).toBe(true);
    expect(isLiquidatable({ voter: 'a', pledged: 1n, healthFactorBps: 10_000 })).toBe(false);
  });

  it('removes only liquidatable collateral belonging to the voter', () => {
    const adjusted = excludeLiquidatableCollateral(alice, [
      { voter: 'alice', pledged: 300n, healthFactorBps: 9_000 },
      { voter: 'alice', pledged: 200n, healthFactorBps: 15_000 },
      { voter: 'bob', pledged: 999n, healthFactorBps: 1 },
    ]);
    expect(adjusted.excluded).toBe(300n);
    expect(adjusted.balance).toEqual({ ...alice, staked: 700n });
  });

  it('clamps pledges larger than the stake to zero weight', () => {
    expect(excludeLiquidatableCollateral(alice, [{ voter: 'alice', pledged: 5_000n, healthFactorBps: 0 }]).balance.staked).toBe(0n);
  });

  it('rejects malformed positions', () => {
    expect(() => excludeLiquidatableCollateral(alice, [{ voter: 'alice', pledged: -1n, healthFactorBps: 1 }])).toThrow(VotingWeightError);
    expect(() => excludeLiquidatableCollateral(alice, [{ voter: 'alice', pledged: 1n, healthFactorBps: 1.5 }])).toThrow(VotingWeightError);
  });

  it('applies the exclusion under the proposal pinned stage and counts it', () => {
    const r = rollout();
    r.openProposal('legacy-vote');
    r.advance('ops');
    r.advance('ops');
    r.advance('ops');
    r.openProposal('full-vote');
    const positions = [{ voter: 'alice', pledged: 400n, healthFactorBps: 8_000 }];
    const counted: string[] = [];
    const metrics = { increment: (n: string) => void counted.push(n) };

    expect(liquidationAwareWeight(r, 'legacy-vote', alice, positions, 0, metrics)).toMatchObject({ weight: 600n, excluded: 400n, source: 'legacy' });
    expect(liquidationAwareWeight(r, 'full-vote', alice, positions, 0, metrics)).toMatchObject({ weight: 1_200n, excluded: 400n, source: 'boosted' });
    expect(liquidationAwareWeight(r, 'full-vote', alice, [], 0, metrics)).toMatchObject({ weight: 2_000n, excluded: 0n });
    expect(counted).toEqual(['voting_weight.liquidation_excluded', 'voting_weight.liquidation_excluded']);
  });

  it('ignores a throwing metrics sink', () => {
    const r = rollout();
    r.openProposal('p');
    const metrics = { increment: () => { throw new Error('down'); } };
    expect(liquidationAwareWeight(r, 'p', alice, [{ voter: 'alice', pledged: 1n, healthFactorBps: 0 }], 0, metrics).weight).toBe(999n);
  });
});
