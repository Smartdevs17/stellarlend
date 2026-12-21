import { describe, expect, it, vi } from 'vitest';
import {
  PerAssetAccrualCheckpointService,
  createStructuredTelemetryHooks,
  type AccrualTelemetryHooks,
  type PerAssetAccrualCheckpointConfig,
  type TelemetryLogEntry,
  type TelemetryMetric,
  type TelemetrySpan,
} from './index';
import * as runbook from '../../../ops/runbooks/per_asset_accrual_checkpoint';

interface RecordedTelemetry {
  logs: TelemetryLogEntry[];
  metrics: TelemetryMetric[];
  traces: TelemetrySpan[];
}

function createTelemetry(): { telemetry: AccrualTelemetryHooks; recorded: RecordedTelemetry } {
  const recorded: RecordedTelemetry = { logs: [], metrics: [], traces: [] };
  return {
    recorded,
    telemetry: {
      onLog: (entry) => recorded.logs.push(entry),
      onMetric: (metric) => recorded.metrics.push(metric),
      onTrace: (span) => recorded.traces.push(span),
    },
  };
}

function createClock(step = 125): () => number {
  let current = 0;
  return () => {
    current += step;
    return current;
  };
}

function createService(
  overrides: Partial<PerAssetAccrualCheckpointConfig> = {},
): PerAssetAccrualCheckpointService {
  return new PerAssetAccrualCheckpointService({
    signers: ['S1', 'S2', 'S3'],
    quorum: 2,
    minDelaySeconds: 3600,
    telemetry: createTelemetry().telemetry,
    clockMs: createClock(),
    ...overrides,
  });
}

describe('PerAssetAccrualCheckpointService', () => {
  it('proposes, approves, enforces timelock and executes with structured telemetry', () => {
    const { telemetry, recorded } = createTelemetry();
    const service = new PerAssetAccrualCheckpointService({
      signers: ['S1', 'S2', 'S3'],
      quorum: 2,
      minDelaySeconds: 3600,
      telemetry,
      clockMs: createClock(),
    });

    const proposal = service.propose(
      'S1',
      { asset: 'USDC', accrualIndex: 1_050_000n, checkpointTimestamp: 1000 },
      1000,
    );
    expect(proposal.approvals).toEqual(['S1']);
    expect(proposal.eta).toBe(4600);
    expect(recorded.logs.at(-1)).toMatchObject({
      level: 'info',
      event: 'checkpoint_proposed',
      operation: 'propose',
      outcome: 'success',
      timestampSeconds: 1000,
      asset: 'USDC',
      proposalId: proposal.id,
      actor: 'S1',
      details: {
        eta: 4600,
        accrualIndex: '1050000',
        checkpointTimestamp: 1000,
      },
    });
    expect(recorded.metrics.at(-1)).toEqual({
      name: 'accrual_checkpoint_operations_total',
      value: 1,
      labels: { operation: 'propose', outcome: 'success', asset: 'USDC' },
    });
    expect(recorded.traces.at(-1)).toMatchObject({
      name: 'accrual_checkpoint.propose',
      startedAtSeconds: 1000,
      durationMs: 125,
      status: 'ok',
      attributes: { operation: 'propose', outcome: 'success', asset: 'USDC', actor: 'S1' },
    });

    const approved = service.approve(proposal.id, 'S2');
    expect(approved.approvals).toEqual(['S1', 'S2']);
    expect(recorded.logs.at(-1)).toMatchObject({
      event: 'checkpoint_approved',
      operation: 'approve',
      outcome: 'success',
      asset: 'USDC',
      actor: 'S2',
      details: { approvals: 2 },
    });

    expect(() => service.execute(proposal.id, 4599)).toThrow(/Timelock not expired/);
    expect(recorded.logs.at(-1)).toMatchObject({
      level: 'warn',
      event: 'checkpoint_rejected',
      operation: 'execute',
      outcome: 'rejected',
      asset: 'USDC',
      proposalId: proposal.id,
      error: 'Timelock not expired: now 4599 < eta 4600',
    });
    expect(recorded.metrics.at(-1)?.labels).toEqual({
      operation: 'execute',
      outcome: 'rejected',
      asset: 'USDC',
    });
    expect(recorded.traces.at(-1)).toMatchObject({
      name: 'accrual_checkpoint.execute',
      status: 'error',
      attributes: {
        operation: 'execute',
        outcome: 'rejected',
        error: 'Timelock not expired: now 4599 < eta 4600',
      },
    });

    const committed = service.execute(proposal.id, 4600);
    expect(committed).toEqual({
      asset: 'USDC',
      accrualIndex: 1_050_000n,
      checkpointTimestamp: 1000,
    });
    expect(service.getCommitted('USDC')).toEqual(committed);
    expect(recorded.logs.at(-1)).toMatchObject({
      level: 'info',
      event: 'checkpoint_executed',
      operation: 'execute',
      outcome: 'success',
      timestampSeconds: 4600,
      asset: 'USDC',
      proposalId: proposal.id,
      details: { accrualIndex: '1050000', checkpointTimestamp: 1000 },
    });
    expect(recorded.logs).toHaveLength(4);
    expect(recorded.metrics).toHaveLength(4);
    expect(recorded.traces).toHaveLength(4);
  });

  it('keeps committed checkpoints and monotonicity isolated per asset', () => {
    const service = createService({ quorum: 1, minDelaySeconds: 10 });

    const usdc = service.propose(
      'S1',
      { asset: 'USDC', accrualIndex: 100n, checkpointTimestamp: 1000 },
      1000,
    );
    expect(service.execute(usdc.id, 1010).accrualIndex).toBe(100n);

    const xlm = service.propose(
      'S1',
      { asset: 'XLM', accrualIndex: 1n, checkpointTimestamp: 5 },
      1010,
    );
    expect(service.execute(xlm.id, 1020)).toEqual({
      asset: 'XLM',
      accrualIndex: 1n,
      checkpointTimestamp: 5,
    });
    expect(service.getCommitted('USDC')).toEqual({
      asset: 'USDC',
      accrualIndex: 100n,
      checkpointTimestamp: 1000,
    });

    expect(() =>
      service.propose('S1', { asset: 'USDC', accrualIndex: 99n, checkpointTimestamp: 2000 }, 1030),
    ).toThrow(/Non-monotonic accrualIndex for USDC/);
    expect(() =>
      service.propose('S1', { asset: 'USDC', accrualIndex: 101n, checkpointTimestamp: 1000 }, 1030),
    ).toThrow(/Non-monotonic checkpointTimestamp for USDC/);
    expect(() =>
      service.propose('S1', { asset: 'USDC', accrualIndex: 101n, checkpointTimestamp: 999 }, 1030),
    ).toThrow(/Non-monotonic checkpointTimestamp for USDC/);

    const equalIndex = service.propose(
      'S1',
      { asset: 'USDC', accrualIndex: 100n, checkpointTimestamp: 1001 },
      1030,
    );
    expect(service.execute(equalIndex.id, 1040).accrualIndex).toBe(100n);
  });

  it('rejects unauthorized actors, missing proposals, quorum shortfalls, cancellation and replay', () => {
    const { telemetry, recorded } = createTelemetry();
    const service = createService({ telemetry });

    expect(() =>
      service.propose('OUTSIDER', { asset: 'USDC', accrualIndex: 1n, checkpointTimestamp: 10 }, 10),
    ).toThrow(/Unauthorized signer/);
    expect(() => service.approve('missing', 'S1')).toThrow(/Proposal not found/);
    expect(() => service.approve('missing', 'OUTSIDER')).toThrow(/Unauthorized signer/);
    expect(() => service.cancel('missing', 'S1')).toThrow(/Proposal not found/);
    expect(() => service.execute('missing', 10)).toThrow(/Proposal not found/);

    const proposal = service.propose(
      'S1',
      { asset: 'USDC', accrualIndex: 10n, checkpointTimestamp: 10 },
      100,
    );
    expect(() => service.approve(proposal.id, 'OUTSIDER')).toThrow(/Unauthorized signer/);
    expect(() => service.execute(proposal.id, 5000)).toThrow(/Insufficient approvals/);
    service.approve(proposal.id, 'S2');
    service.cancel(proposal.id, 'S1');
    expect(() => service.execute(proposal.id, 5000)).toThrow(/Proposal cancelled/);

    const replay = service.propose(
      'S1',
      { asset: 'USDC', accrualIndex: 11n, checkpointTimestamp: 11 },
      100,
    );
    service.approve(replay.id, 'S2');
    service.execute(replay.id, 3700);
    expect(() => service.execute(replay.id, 3701)).toThrow(/already executed/);
    expect(() => service.approve(replay.id, 'S3')).toThrow(/already executed/);
    expect(() =>
      service.propose('S1', { asset: 'USDC', accrualIndex: 12n, checkpointTimestamp: 11 }, 3800),
    ).toThrow(/Non-monotonic checkpointTimestamp/);

    const rejected = recorded.logs.filter((entry) => entry.outcome === 'rejected');
    expect(recorded.logs.filter((entry) => entry.outcome === 'success')).toHaveLength(6);
    expect(rejected.length).toBe(recorded.logs.length - 6);
    expect(rejected.every((entry) => entry.level === 'warn' && entry.event === 'checkpoint_rejected')).toBe(true);
    expect(recorded.traces.filter((span) => span.status === 'error')).toHaveLength(rejected.length);
    expect(recorded.metrics.filter((metric) => metric.labels.outcome === 'rejected')).toHaveLength(
      rejected.length,
    );
  });

  it('validates constructor configuration defensively', () => {
    const base = {
      signers: ['S1', 'S2'],
      quorum: 1,
      minDelaySeconds: 10,
    };
    expect(
      () =>
        new PerAssetAccrualCheckpointService({
          ...base,
          signers: ['S1', 42],
        } as unknown as PerAssetAccrualCheckpointConfig),
    ).toThrow(/Invalid multisig quorum configuration/);
    expect(
      () =>
        new PerAssetAccrualCheckpointService({
          ...base,
          signers: [],
        } as unknown as PerAssetAccrualCheckpointConfig),
    ).toThrow(/Invalid multisig quorum configuration/);
    expect(() => new PerAssetAccrualCheckpointService({ ...base, quorum: 1.5 })).toThrow(
      /Invalid multisig quorum configuration/,
    );
    expect(() => new PerAssetAccrualCheckpointService({ ...base, quorum: 3 })).toThrow(
      /Invalid multisig quorum configuration/,
    );
    expect(() => new PerAssetAccrualCheckpointService({ ...base, minDelaySeconds: 0 })).toThrow(
      /minDelaySeconds/,
    );
    expect(
      () =>
        new PerAssetAccrualCheckpointService({
          ...base,
          telemetry: { onLog: 'nope' },
        } as unknown as PerAssetAccrualCheckpointConfig),
    ).toThrow(/Invalid telemetry hook/);
    expect(
      () =>
        new PerAssetAccrualCheckpointService({
          ...base,
          telemetry: null,
        } as unknown as PerAssetAccrualCheckpointConfig),
    ).toThrow(/Invalid telemetry configuration/);
    expect(
      () =>
        new PerAssetAccrualCheckpointService({
          ...base,
          clockMs: 123,
        } as unknown as PerAssetAccrualCheckpointConfig),
    ).toThrow(/Invalid clock configuration/);
    expect(() =>
      new PerAssetAccrualCheckpointService(null as unknown as PerAssetAccrualCheckpointConfig),
    ).toThrow(/Invalid per-asset accrual checkpoint configuration/);
  });

  it('rejects malformed checkpoints and timestamps before mutating state', () => {
    const { telemetry, recorded } = createTelemetry();
    const service = createService({ telemetry });
    const valid = { asset: 'USDC', accrualIndex: 10n, checkpointTimestamp: 100 };

    const badCheckpoints: unknown[] = [
      null,
      undefined,
      {},
      { ...valid, asset: '' },
      { ...valid, asset: ' USDC' },
      { ...valid, asset: 'a'.repeat(129) },
      { ...valid, asset: 7 },
      { ...valid, accrualIndex: 0n },
      { ...valid, accrualIndex: -1n },
      { ...valid, accrualIndex: 10 },
      { ...valid, checkpointTimestamp: 0 },
      { ...valid, checkpointTimestamp: -1 },
      { ...valid, checkpointTimestamp: 1.5 },
      { ...valid, checkpointTimestamp: Number.NaN },
    ];
    for (const checkpoint of badCheckpoints) {
      expect(() =>
        service.propose('S1', checkpoint as never, 100),
      ).toThrow(/Invalid accrual checkpoint payload/);
    }
    for (const now of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => service.propose('S1', valid, now as number)).toThrow(/Invalid timestamp/);
    }
    for (const badActor of ['', 'a'.repeat(129), 42]) {
      expect(() => service.propose(badActor as string, valid, 100)).toThrow(/Unauthorized signer/);
    }
    expect(() => service.propose('S1', valid, 100)).not.toThrow();
    expect(() => service.execute('not a proposal', 100)).toThrow(/Proposal not found/);
    expect(() => service.execute('chk-1', -1)).toThrow(/Invalid timestamp/);
    expect(service.getCommitted('USDC')).toBeUndefined();
    expect(service.getCommitted(' USDC')).toBeUndefined();
    expect(recorded.logs).toHaveLength(badCheckpoints.length + 5 + 3 + 1 + 2);
    expect(recorded.logs.every((entry) => entry.operation === 'propose' || entry.operation === 'execute')).toBe(true);
    expect(recorded.logs.filter((entry) => entry.outcome === 'success')).toHaveLength(1);
  });

  it('isolates telemetry sink failures and emits structured JSON via the factory', () => {
    const lines: string[] = [];
    const metrics: TelemetryMetric[] = [];
    const traces: TelemetrySpan[] = [];
    const service = new PerAssetAccrualCheckpointService({
      signers: ['S1'],
      quorum: 1,
      minDelaySeconds: 10,
      telemetry: createStructuredTelemetryHooks({
        writeLog: (line) => lines.push(line),
        recordMetric: (metric) => metrics.push(metric),
        recordTrace: (span) => traces.push(span),
      }),
      clockMs: createClock(50),
    });
    const proposal = service.propose(
      'S1',
      { asset: 'USDC', accrualIndex: 5n, checkpointTimestamp: 100 },
      100,
    );
    service.execute(proposal.id, 110);
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] as string)).toMatchObject({
      event: 'checkpoint_proposed',
      outcome: 'success',
      timestampSeconds: 100,
      asset: 'USDC',
    });
    expect(JSON.parse(lines[1] as string)).toMatchObject({
      event: 'checkpoint_executed',
      outcome: 'success',
      details: { accrualIndex: '5' },
    });
    expect(metrics).toHaveLength(2);
    expect(traces.map((span) => span.name)).toEqual([
      'accrual_checkpoint.propose',
      'accrual_checkpoint.execute',
    ]);

    const throwingService = createService({
      quorum: 1,
      minDelaySeconds: 10,
      telemetry: {
        onLog: () => {
          throw new Error('log sink down');
        },
        onMetric: () => {
          throw new Error('metric sink down');
        },
        onTrace: () => {
          throw new Error('trace sink down');
        },
      },
    });
    const p = throwingService.propose(
      'S1',
      { asset: 'XLM', accrualIndex: 2n, checkpointTimestamp: 10 },
      10,
    );
    expect(throwingService.execute(p.id, 20).accrualIndex).toBe(2n);
    expect(() => throwingService.execute(p.id, 30)).toThrow(/already executed/);

    const lineFailure = vi.fn();
    const hooks = createStructuredTelemetryHooks({
      writeLog: () => {
        throw new Error('serializer failed');
      },
      recordMetric: lineFailure,
    });
    expect(() =>
      hooks.onLog?.({
        level: 'info',
        event: 'checkpoint_proposed',
        operation: 'propose',
        outcome: 'success',
        timestampSeconds: 1,
      }),
    ).not.toThrow();
    expect(hooks.onMetric).toBe(lineFailure);
  });

  it('is re-exported by the operator runbook', () => {
    expect(runbook.PerAssetAccrualCheckpointService).toBe(PerAssetAccrualCheckpointService);
    expect(runbook.createStructuredTelemetryHooks).toBe(createStructuredTelemetryHooks);
  });
});
