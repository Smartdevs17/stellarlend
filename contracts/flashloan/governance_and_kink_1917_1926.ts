export interface PersistedAttestation {
  attestationId: string;
  signer: string;
  digestHex: string;
  createdAtSec: number;
}

export interface AttestationPersistenceBoundary {
  save(record: PersistedAttestation): Promise<void>;
  get(attestationId: string): Promise<PersistedAttestation | null>;
}

export async function recordSignedAttestation(
  store: AttestationPersistenceBoundary,
  record: PersistedAttestation,
): Promise<PersistedAttestation> {
  if (!record.digestHex.trim()) throw new Error("digestHex is required");
  await store.save(record);
  return record;
}

export interface GovernanceSnapshot {
  snapshotId: string;
  ledger: number;
  votingPowerByAccount: Record<string, bigint>;
}

export interface GovernanceSnapshotProvider {
  capture(ledger: number): Promise<GovernanceSnapshot>;
}

export function createMockGovernanceSnapshotProvider(
  balances: Record<string, bigint>,
): GovernanceSnapshotProvider {
  return {
    async capture(ledger: number) {
      return {
        snapshotId: `snap-${ledger}`,
        ledger,
        votingPowerByAccount: { ...balances },
      };
    },
  };
}

export interface StalenessGuardJobManifest {
  jobName: string;
  maxAgeSec: number;
  scheduleCron: string;
  enabled: boolean;
}

export function createStalenessGuardJobManifest(
  overrides: Partial<StalenessGuardJobManifest> = {},
): StalenessGuardJobManifest {
  const maxAgeSec = overrides.maxAgeSec ?? 120;
  if (maxAgeSec <= 0) throw new Error("maxAgeSec must be positive");
  return {
    jobName: overrides.jobName ?? "oracle-staleness-guard",
    maxAgeSec,
    scheduleCron: overrides.scheduleCron ?? "*/1 * * * *",
    enabled: overrides.enabled ?? true,
  };
}

export interface KinkPointMigrationStep {
  version: number;
  kinkUtilizationBps: number;
}

export function runKinkPointMigrations(steps: KinkPointMigrationStep[]): {
  activeKinkBps: number;
  appliedVersions: number[];
} {
  const ordered = [...steps].sort((a, b) => a.version - b.version);
  if (ordered.length === 0) throw new Error("At least one kink point migration is required");
  for (const step of ordered) {
    if (step.kinkUtilizationBps <= 0 || step.kinkUtilizationBps >= 10_000) {
      throw new Error(`Invalid kink utilization bps in v${step.version}`);
    }
  }
  return {
    activeKinkBps: ordered[ordered.length - 1].kinkUtilizationBps,
    appliedVersions: ordered.map((s) => s.version),
  };
}
