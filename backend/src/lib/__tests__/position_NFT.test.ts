import { describe, expect, it } from 'vitest';
import {
  PositionNftError,
  PositionNftStore,
  buildPositionNftMetadata,
  classifyRiskTier,
  computePositionHealthBps,
  type PositionNftRecord,
} from '../position_NFT';

function makeRecord(overrides: Partial<PositionNftRecord> = {}): PositionNftRecord {
  return {
    tokenId: '42',
    owner: 'GOWNER1',
    collateralAsset: 'XLM',
    debtAsset: 'USDC',
    collateralAmount: 20_000n,
    debtAmount: 10_000n,
    collateralFactorBps: 8_000,
    mintedAtSecs: 1_700_000_000,
    transferable: true,
    ...overrides,
  };
}

describe('position_NFT', () => {
  it('computes health factor, risk tier, and canonical metadata', () => {
    const rec = makeRecord();
    expect(computePositionHealthBps(rec.collateralAmount, rec.debtAmount, rec.collateralFactorBps)).toBe(
      16_000,
    );
    expect(classifyRiskTier(16_000)).toBe('safe');
    expect(classifyRiskTier(12_000)).toBe('moderate');
    expect(classifyRiskTier(10_500)).toBe('elevated');
    expect(classifyRiskTier(9_999)).toBe('critical');

    const meta = buildPositionNftMetadata(rec);
    expect(meta.name).toBe('StellarLend Position #42');
    expect(meta.attributes).toContainEqual({ trait_type: 'risk_tier', value: 'safe' });
    expect(meta.attributes).toContainEqual({ trait_type: 'health_factor_bps', value: 16_000 });
  });

  it('enforces mint, transfer health/auth checks, and zero-debt burn', () => {
    const store = new PositionNftStore();
    store.mint(makeRecord());

    expect(() => store.mint(makeRecord())).toThrowError(PositionNftError);
    expect(() => store.transfer('42', 'GOTHER', 'GNEW')).toThrowError(PositionNftError);

    const transferred = store.transfer('42', 'GOWNER1', 'GNEW');
    expect(transferred.owner).toBe('GNEW');

    // Cannot burn while debt > 0
    try {
      store.burn('42', 'GNEW');
      throw new Error('Expected OUTSTANDING_DEBT');
    } catch (err) {
      expect((err as PositionNftError).code).toBe('OUTSTANDING_DEBT');
    }

    // Unhealthy position cannot be transferred
    store.mint(makeRecord({ tokenId: '43', collateralAmount: 10_000n, debtAmount: 9_000n }));
    try {
      store.transfer('43', 'GOWNER1', 'GNEW');
      throw new Error('Expected UNHEALTHY_POSITION');
    } catch (err) {
      expect((err as PositionNftError).code).toBe('UNHEALTHY_POSITION');
    }

    // Zero-debt position can be burned
    store.mint(makeRecord({ tokenId: '44', debtAmount: 0n }));
    store.burn('44', 'GOWNER1');
    expect(store.get('44')).toBeUndefined();
  });
});
