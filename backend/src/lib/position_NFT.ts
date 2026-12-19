export const POSITION_NFT_BPS_DENOMINATOR = 10_000n;
export const MIN_TRANSFER_HEALTH_BPS = 10_000;

export type PositionNftRiskTier = 'safe' | 'moderate' | 'elevated' | 'critical';

export type PositionNftErrorCode =
  | 'INVALID_PARAMETERS'
  | 'DUPLICATE_TOKEN_ID'
  | 'NOT_FOUND'
  | 'UNAUTHORIZED'
  | 'NON_TRANSFERABLE'
  | 'OUTSTANDING_DEBT'
  | 'UNHEALTHY_POSITION';

export class PositionNftError extends Error {
  public readonly code: PositionNftErrorCode;

  constructor(code: PositionNftErrorCode, message: string) {
    super(message);
    this.name = 'PositionNftError';
    this.code = code;
  }
}

export interface PositionNftRecord {
  tokenId: string;
  owner: string;
  collateralAsset: string;
  debtAsset: string;
  collateralAmount: bigint;
  debtAmount: bigint;
  collateralFactorBps: number;
  mintedAtSecs: number;
  transferable: boolean;
}

export interface PositionNftMetadata {
  name: string;
  description: string;
  attributes: Array<{ trait_type: string; value: string | number | boolean }>;
}

/**
 * Computes health factor in basis points using floor integer division.
 * Returns `Number.MAX_SAFE_INTEGER` when debt is zero.
 */
export function computePositionHealthBps(
  collateralAmount: bigint,
  debtAmount: bigint,
  collateralFactorBps: number,
): number {
  if (
    collateralAmount < 0n ||
    debtAmount < 0n ||
    !Number.isInteger(collateralFactorBps) ||
    collateralFactorBps <= 0 ||
    collateralFactorBps > 10_000
  ) {
    throw new PositionNftError('INVALID_PARAMETERS', 'Invalid position collateral/debt parameters');
  }
  if (debtAmount === 0n) {
    return Number.MAX_SAFE_INTEGER;
  }
  const weighted = collateralAmount * BigInt(collateralFactorBps);
  const ratio = weighted / debtAmount;
  return ratio > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(ratio);
}

/** Classifies a position's risk tier from its health factor in basis points. */
export function classifyRiskTier(healthFactorBps: number): PositionNftRiskTier {
  if (healthFactorBps < 10_000) return 'critical';
  if (healthFactorBps < 11_500) return 'elevated';
  if (healthFactorBps < 15_000) return 'moderate';
  return 'safe';
}

/** Builds canonical SEP-50 / ERC-721 metadata for a tokenized lending position. */
export function buildPositionNftMetadata(record: PositionNftRecord): PositionNftMetadata {
  const healthFactorBps = computePositionHealthBps(
    record.collateralAmount,
    record.debtAmount,
    record.collateralFactorBps,
  );
  const riskTier = classifyRiskTier(healthFactorBps);

  return {
    name: `StellarLend Position #${record.tokenId}`,
    description: `Tokenized ${record.collateralAsset}/${record.debtAsset} lending position`,
    attributes: [
      { trait_type: 'collateral_asset', value: record.collateralAsset },
      { trait_type: 'debt_asset', value: record.debtAsset },
      { trait_type: 'collateral_amount', value: record.collateralAmount.toString() },
      { trait_type: 'debt_amount', value: record.debtAmount.toString() },
      { trait_type: 'collateral_factor_bps', value: record.collateralFactorBps },
      {
        trait_type: 'health_factor_bps',
        value: healthFactorBps === Number.MAX_SAFE_INTEGER ? 'infinite' : healthFactorBps,
      },
      { trait_type: 'risk_tier', value: riskTier },
      { trait_type: 'transferable', value: record.transferable },
    ],
  };
}

/**
 * In-memory Position NFT store mirroring `contracts/risk/position_NFT` invariants (issue #1987).
 */
export class PositionNftStore {
  private readonly records = new Map<string, PositionNftRecord>();

  public mint(record: PositionNftRecord): PositionNftRecord {
    if (!record.tokenId || !record.owner) {
      throw new PositionNftError('INVALID_PARAMETERS', 'tokenId and owner are required');
    }
    if (this.records.has(record.tokenId)) {
      throw new PositionNftError('DUPLICATE_TOKEN_ID', `Position NFT ${record.tokenId} already exists`);
    }
    computePositionHealthBps(
      record.collateralAmount,
      record.debtAmount,
      record.collateralFactorBps,
    );
    const copy = { ...record };
    this.records.set(record.tokenId, copy);
    return copy;
  }

  public get(tokenId: string): PositionNftRecord | undefined {
    const rec = this.records.get(tokenId);
    return rec ? { ...rec } : undefined;
  }

  public transfer(tokenId: string, caller: string, newOwner: string): PositionNftRecord {
    if (!newOwner) {
      throw new PositionNftError('INVALID_PARAMETERS', 'newOwner must be non-empty');
    }
    const rec = this.records.get(tokenId);
    if (!rec) {
      throw new PositionNftError('NOT_FOUND', `Position NFT ${tokenId} not found`);
    }
    if (rec.owner !== caller) {
      throw new PositionNftError('UNAUTHORIZED', 'Only the position owner can transfer');
    }
    if (!rec.transferable) {
      throw new PositionNftError('NON_TRANSFERABLE', 'Position NFT is marked non-transferable');
    }
    const hf = computePositionHealthBps(
      rec.collateralAmount,
      rec.debtAmount,
      rec.collateralFactorBps,
    );
    if (hf < MIN_TRANSFER_HEALTH_BPS) {
      throw new PositionNftError(
        'UNHEALTHY_POSITION',
        `Health factor ${hf} bps is below transfer minimum ${MIN_TRANSFER_HEALTH_BPS} bps`,
      );
    }
    rec.owner = newOwner;
    return { ...rec };
  }

  public burn(tokenId: string, caller: string): void {
    const rec = this.records.get(tokenId);
    if (!rec) {
      throw new PositionNftError('NOT_FOUND', `Position NFT ${tokenId} not found`);
    }
    if (rec.owner !== caller) {
      throw new PositionNftError('UNAUTHORIZED', 'Only the position owner can burn');
    }
    if (rec.debtAmount > 0n) {
      throw new PositionNftError('OUTSTANDING_DEBT', 'Cannot burn position with outstanding debt');
    }
    this.records.delete(tokenId);
  }
}
