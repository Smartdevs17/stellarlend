export interface AttestationSigner {
  readonly keyId: string;
  sign(digestHex: string): Promise<string>;
  verify(digestHex: string, signatureHex: string): Promise<boolean>;
}

export function createMockAttestationSigner(keyId = "mock-key-1"): AttestationSigner {
  return {
    keyId,
    async sign(digestHex: string) {
      return `sig_${keyId}_${digestHex}`;
    },
    async verify(digestHex: string, signatureHex: string) {
      return signatureHex === `sig_${keyId}_${digestHex}`;
    },
  };
}

export interface LtvBucketMigrationStep {
  version: number;
  maxLtvBps: number;
  apply: (currentBps: number) => number;
}

export function runTypedLtvBucketMigrations(
  initialBps: number,
  steps: LtvBucketMigrationStep[],
): { finalBps: number; appliedVersions: number[] } {
  const ordered = [...steps].sort((a, b) => a.version - b.version);
  let current = initialBps;
  const appliedVersions: number[] = [];
  for (const step of ordered) {
    const next = step.apply(current);
    if (next < 0 || next > step.maxLtvBps) {
      throw new Error(`LTV bucket migration v${step.version} out of bounds: ${next}`);
    }
    current = next;
    appliedVersions.push(step.version);
  }
  return { finalBps: current, appliedVersions };
}

export interface NormalizedAuctionCurve {
  startPrice: bigint;
  floorPrice: bigint;
  durationSec: number;
}

export function normalizeDutchAuctionCurve(curve: NormalizedAuctionCurve): NormalizedAuctionCurve {
  if (curve.durationSec <= 0) throw new Error("durationSec must be positive");
  if (curve.floorPrice < 0n || curve.startPrice < curve.floorPrice) {
    throw new Error("Invalid auction price bounds");
  }
  return { ...curve };
}

export interface PositionNftRecord {
  tokenId: string;
  owner: string;
  collateralAsset: string;
  debtAsset: string;
}

export class PositionNftRegistry {
  private readonly records = new Map<string, PositionNftRecord>();

  mint(record: PositionNftRecord): PositionNftRecord {
    if (this.records.has(record.tokenId)) {
      throw new Error(`Position NFT ${record.tokenId} already exists`);
    }
    this.records.set(record.tokenId, { ...record });
    return { ...record };
  }

  transfer(tokenId: string, caller: string, to: string): PositionNftRecord {
    const rec = this.records.get(tokenId);
    if (!rec) throw new Error(`Position NFT ${tokenId} not found`);
    if (rec.owner !== caller) throw new Error("Caller is not position NFT owner");
    const updated = { ...rec, owner: to };
    this.records.set(tokenId, updated);
    return { ...updated };
  }

  get(tokenId: string): PositionNftRecord | undefined {
    const rec = this.records.get(tokenId);
    return rec ? { ...rec } : undefined;
  }
}
