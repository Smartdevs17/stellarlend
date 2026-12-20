import {
  TimelockedAccrualCheckpointGovernor,
  type AccrualCheckpoint,
  type CheckpointProposal,
  type TimelockMultisigConfig,
} from '../../migration/per_asset_accrual_checkpoint';

export type {
  AccrualCheckpoint,
  CheckpointProposal,
  TimelockMultisigConfig,
} from '../../migration/per_asset_accrual_checkpoint';

export type CheckpointOperation = 'propose' | 'approve' | 'cancel' | 'execute';
export type TelemetryOutcome = 'success' | 'rejected';

export interface TelemetryLogEntry {
  level: 'info' | 'warn';
  event: string;
  operation: CheckpointOperation;
  outcome: TelemetryOutcome;
  timestampSeconds: number;
  asset?: string;
  proposalId?: string;
  actor?: string;
  error?: string;
  details?: Record<string, string | number | boolean>;
}

export interface TelemetryMetric {
  name: string;
  value: number;
  labels: { operation: CheckpointOperation; outcome: TelemetryOutcome; asset: string };
}

export interface TelemetrySpan {
  name: string;
  startedAtSeconds: number;
  durationMs: number;
  status: 'ok' | 'error';
  attributes: Record<string, string | number | boolean>;
}

export interface AccrualTelemetryHooks {
  onLog?: (entry: TelemetryLogEntry) => void;
  onMetric?: (metric: TelemetryMetric) => void;
  onTrace?: (span: TelemetrySpan) => void;
}

export interface StructuredTelemetrySinks {
  /** Receives one JSON-encoded structured log line per checkpoint operation. */
  writeLog?: (line: string) => void;
  recordMetric?: (metric: TelemetryMetric) => void;
  recordTrace?: (span: TelemetrySpan) => void;
}

export interface PerAssetAccrualCheckpointConfig extends Omit<TimelockMultisigConfig, 'onEvent'> {
  telemetry?: AccrualTelemetryHooks;
  /** Injectable millisecond clock used for telemetry timestamps/durations. */
  clockMs?: () => number;
}

const MAX_IDENTIFIER_LENGTH = 128;

const SUCCESS_EVENTS: Record<CheckpointOperation, string> = {
  propose: 'checkpoint_proposed',
  approve: 'checkpoint_approved',
  cancel: 'checkpoint_cancelled',
  execute: 'checkpoint_executed',
};

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_IDENTIFIER_LENGTH;
}

function isCanonicalAsset(value: unknown): value is string {
  return isIdentifier(value) && value === value.trim();
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Operator-facing wrapper around `TimelockedAccrualCheckpointGovernor` that adds
 * defensive input validation and structured log/metric/trace hooks (#1878).
 */
export class PerAssetAccrualCheckpointService {
  private readonly governor: TimelockedAccrualCheckpointGovernor;
  private readonly telemetry: AccrualTelemetryHooks;
  private readonly clockMs: () => number;
  private readonly proposalAssets = new Map<string, string>();

  constructor(config: PerAssetAccrualCheckpointConfig) {
    if (!config || typeof config !== 'object') {
      throw new Error('Invalid per-asset accrual checkpoint configuration');
    }
    if (
      !Array.isArray(config.signers) ||
      config.signers.some((signer) => typeof signer !== 'string') ||
      !Number.isInteger(config.quorum)
    ) {
      throw new Error('Invalid multisig quorum configuration');
    }
    if (config.telemetry !== undefined) {
      if (typeof config.telemetry !== 'object' || config.telemetry === null) {
        throw new Error('Invalid telemetry configuration');
      }
      for (const key of ['onLog', 'onMetric', 'onTrace'] as const) {
        const hook = config.telemetry[key];
        if (hook !== undefined && typeof hook !== 'function') {
          throw new Error(`Invalid telemetry hook: ${key}`);
        }
      }
    }
    if (config.clockMs !== undefined && typeof config.clockMs !== 'function') {
      throw new Error('Invalid clock configuration');
    }
    this.telemetry = config.telemetry ?? {};
    this.clockMs = config.clockMs ?? (() => Date.now());
    this.governor = new TimelockedAccrualCheckpointGovernor({
      signers: config.signers,
      quorum: config.quorum,
      minDelaySeconds: config.minDelaySeconds,
    });
  }

  propose(proposer: string, checkpoint: AccrualCheckpoint, nowSeconds: number): CheckpointProposal {
    const startedMs = this.safeNowMs();
    const timestampSeconds = this.telemetryTimestamp(nowSeconds, startedMs);
    let asset: string | undefined;
    try {
      this.assertNowSeconds(nowSeconds);
      this.assertActor(proposer);
      const validated = this.validateCheckpoint(checkpoint);
      asset = validated.asset;
      const proposal = this.governor.propose(proposer, validated, nowSeconds);
      this.proposalAssets.set(proposal.id, validated.asset);
      this.record({
        operation: 'propose',
        outcome: 'success',
        timestampSeconds,
        startedMs,
        asset,
        proposalId: proposal.id,
        actor: proposer,
        details: {
          eta: proposal.eta,
          accrualIndex: validated.accrualIndex.toString(),
          checkpointTimestamp: validated.checkpointTimestamp,
        },
      });
      return proposal;
    } catch (error) {
      this.record({
        operation: 'propose',
        outcome: 'rejected',
        timestampSeconds,
        startedMs,
        asset,
        actor: typeof proposer === 'string' ? proposer : undefined,
        error: describeError(error),
      });
      throw error;
    }
  }

  approve(proposalId: string, signer: string): CheckpointProposal {
    const startedMs = this.safeNowMs();
    const timestampSeconds = Math.floor(startedMs / 1000);
    let asset = typeof proposalId === 'string' ? this.proposalAssets.get(proposalId) : undefined;
    try {
      this.assertProposalId(proposalId);
      this.assertActor(signer);
      const proposal = this.governor.approve(proposalId, signer);
      asset = proposal.checkpoint.asset;
      this.record({
        operation: 'approve',
        outcome: 'success',
        timestampSeconds,
        startedMs,
        asset,
        proposalId,
        actor: signer,
        details: { approvals: proposal.approvals.length },
      });
      return proposal;
    } catch (error) {
      this.record({
        operation: 'approve',
        outcome: 'rejected',
        timestampSeconds,
        startedMs,
        asset,
        proposalId: typeof proposalId === 'string' ? proposalId : undefined,
        actor: typeof signer === 'string' ? signer : undefined,
        error: describeError(error),
      });
      throw error;
    }
  }

  cancel(proposalId: string, signer: string): void {
    const startedMs = this.safeNowMs();
    const timestampSeconds = Math.floor(startedMs / 1000);
    let asset = typeof proposalId === 'string' ? this.proposalAssets.get(proposalId) : undefined;
    try {
      this.assertProposalId(proposalId);
      this.assertActor(signer);
      this.governor.cancel(proposalId, signer);
      this.record({
        operation: 'cancel',
        outcome: 'success',
        timestampSeconds,
        startedMs,
        asset,
        proposalId,
        actor: signer,
      });
    } catch (error) {
      this.record({
        operation: 'cancel',
        outcome: 'rejected',
        timestampSeconds,
        startedMs,
        asset,
        proposalId: typeof proposalId === 'string' ? proposalId : undefined,
        actor: typeof signer === 'string' ? signer : undefined,
        error: describeError(error),
      });
      throw error;
    }
  }

  execute(proposalId: string, nowSeconds: number): AccrualCheckpoint {
    const startedMs = this.safeNowMs();
    const timestampSeconds = this.telemetryTimestamp(nowSeconds, startedMs);
    let asset = typeof proposalId === 'string' ? this.proposalAssets.get(proposalId) : undefined;
    try {
      this.assertProposalId(proposalId);
      this.assertNowSeconds(nowSeconds);
      const committed = this.governor.execute(proposalId, nowSeconds);
      asset = committed.asset;
      this.record({
        operation: 'execute',
        outcome: 'success',
        timestampSeconds,
        startedMs,
        asset,
        proposalId,
        details: {
          accrualIndex: committed.accrualIndex.toString(),
          checkpointTimestamp: committed.checkpointTimestamp,
        },
      });
      return committed;
    } catch (error) {
      this.record({
        operation: 'execute',
        outcome: 'rejected',
        timestampSeconds,
        startedMs,
        asset,
        proposalId: typeof proposalId === 'string' ? proposalId : undefined,
        error: describeError(error),
      });
      throw error;
    }
  }

  getCommitted(asset: string): AccrualCheckpoint | undefined {
    if (!isCanonicalAsset(asset)) return undefined;
    return this.governor.getCommitted(asset);
  }

  private validateCheckpoint(checkpoint: AccrualCheckpoint): AccrualCheckpoint {
    if (!checkpoint || typeof checkpoint !== 'object') {
      throw new Error('Invalid accrual checkpoint payload');
    }
    const { asset, accrualIndex, checkpointTimestamp } = checkpoint as Partial<AccrualCheckpoint>;
    if (
      !isCanonicalAsset(asset) ||
      typeof accrualIndex !== 'bigint' ||
      accrualIndex <= 0n ||
      typeof checkpointTimestamp !== 'number' ||
      !Number.isSafeInteger(checkpointTimestamp) ||
      checkpointTimestamp <= 0
    ) {
      throw new Error('Invalid accrual checkpoint payload');
    }
    return { asset, accrualIndex, checkpointTimestamp };
  }

  private assertNowSeconds(nowSeconds: number): void {
    if (typeof nowSeconds !== 'number' || !Number.isSafeInteger(nowSeconds) || nowSeconds < 0) {
      throw new Error('Invalid timestamp: nowSeconds must be a non-negative safe integer');
    }
  }

  private assertActor(actor: string): void {
    if (!isIdentifier(actor)) {
      throw new Error(`Unauthorized signer: ${String(actor)}`);
    }
  }

  private assertProposalId(proposalId: string): void {
    if (!isIdentifier(proposalId)) {
      throw new Error(`Proposal not found: ${String(proposalId)}`);
    }
  }

  private telemetryTimestamp(nowSeconds: number, startedMs: number): number {
    if (typeof nowSeconds === 'number' && Number.isSafeInteger(nowSeconds) && nowSeconds >= 0) {
      return nowSeconds;
    }
    return Math.floor(startedMs / 1000);
  }

  private safeNowMs(): number {
    try {
      const value = this.clockMs();
      return typeof value === 'number' && Number.isFinite(value) ? value : 0;
    } catch {
      return 0;
    }
  }

  private record(params: {
    operation: CheckpointOperation;
    outcome: TelemetryOutcome;
    timestampSeconds: number;
    startedMs: number;
    asset?: string;
    proposalId?: string;
    actor?: string;
    error?: string;
    details?: Record<string, string | number | boolean>;
  }): void {
    const { operation, outcome, asset, proposalId, actor, error, details } = params;
    const durationMs = Math.max(0, this.safeNowMs() - params.startedMs);

    if (this.telemetry.onLog) {
      try {
        const entry: TelemetryLogEntry = {
          level: outcome === 'success' ? 'info' : 'warn',
          event: outcome === 'success' ? SUCCESS_EVENTS[operation] : 'checkpoint_rejected',
          operation,
          outcome,
          timestampSeconds: params.timestampSeconds,
        };
        if (asset !== undefined) entry.asset = asset;
        if (proposalId !== undefined) entry.proposalId = proposalId;
        if (actor !== undefined) entry.actor = actor;
        if (error !== undefined) entry.error = error;
        if (details !== undefined) entry.details = details;
        this.telemetry.onLog(entry);
      } catch {
        // Telemetry sinks must never affect checkpoint execution.
      }
    }

    if (this.telemetry.onMetric) {
      try {
        this.telemetry.onMetric({
          name: 'accrual_checkpoint_operations_total',
          value: 1,
          labels: { operation, outcome, asset: asset ?? '' },
        });
      } catch {
        // Telemetry sinks must never affect checkpoint execution.
      }
    }

    if (this.telemetry.onTrace) {
      try {
        const attributes: Record<string, string | number | boolean> = { operation, outcome };
        if (asset !== undefined) attributes.asset = asset;
        if (proposalId !== undefined) attributes.proposalId = proposalId;
        if (actor !== undefined) attributes.actor = actor;
        if (error !== undefined) attributes.error = error;
        this.telemetry.onTrace({
          name: `accrual_checkpoint.${operation}`,
          startedAtSeconds: params.timestampSeconds,
          durationMs,
          status: outcome === 'success' ? 'ok' : 'error',
          attributes,
        });
      } catch {
        // Telemetry sinks must never affect checkpoint execution.
      }
    }
  }
}

/** Creates telemetry hooks that emit structured JSON logs plus optional metrics/traces. */
export function createStructuredTelemetryHooks(
  sinks: StructuredTelemetrySinks = {},
): AccrualTelemetryHooks {
  const writeLog = sinks.writeLog ?? ((line: string) => console.log(line));
  return {
    onLog: (entry) => {
      try {
        writeLog(JSON.stringify(entry));
      } catch {
        // Telemetry sinks must never affect checkpoint execution.
      }
    },
    onMetric: sinks.recordMetric,
    onTrace: sinks.recordTrace,
  };
}
