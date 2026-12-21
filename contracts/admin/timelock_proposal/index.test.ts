import { describe, expect, it, vi } from 'vitest';
import {
  PROPOSAL_TRANSITIONS,
  TimelockProposalError,
  TimelockProposalRunner,
  type MigrationStep,
  type TimelockTransitionEvent,
} from './index';

function steps(log: string[]): MigrationStep[] {
  return [
    { id: 's1', apply: ({ proposalId }) => log.push(`${proposalId}:s1`) },
    { id: 's2', apply: ({ proposalId }) => log.push(`${proposalId}:s2`) },
    { id: 's3', apply: ({ proposalId }) => log.push(`${proposalId}:s3`) },
  ];
}

function setup(onEvent?: (event: TimelockTransitionEvent) => void) {
  const events: TimelockTransitionEvent[] = [];
  const runner = new TimelockProposalRunner({
    proposers: ['proposer-1'],
    executors: ['executor-1'],
    nowSeconds: () => 1_000,
    onEvent: (event) => {
      events.push(event);
      onEvent?.(event);
    },
  });
  return { runner, events };
}

describe('timelock proposal migration runner (#1933)', () => {
  it('exposes one transition table for the proposal state machine', () => {
    expect(PROPOSAL_TRANSITIONS.queued).toEqual(['ready', 'cancelled', 'expired']);
    expect(PROPOSAL_TRANSITIONS.ready).toEqual(['executed', 'cancelled', 'expired']);
    expect(PROPOSAL_TRANSITIONS.executed).toEqual([]);
    expect(PROPOSAL_TRANSITIONS.cancelled).toEqual([]);
    expect(PROPOSAL_TRANSITIONS.expired).toEqual([]);
  });

  it('queues, readies at the ETA and executes ordered steps once with events', () => {
    const log: string[] = [];
    const { runner, events } = setup();
    const proposed = runner.propose(
      { id: 'p1', proposer: 'proposer-1', eta: 1_000, graceSeconds: 100, steps: steps(log) },
      900,
    );
    expect(proposed.status).toBe('queued');
    expect(() => runner.markReady('p1', 'executor-1', 999)).toThrow(/before eta/);
    const ready = runner.markReady('p1', 'executor-1', 1_000);
    expect(ready.status).toBe('ready');
    const executed = runner.execute('p1', 'executor-1', 1_010);
    expect(executed.status).toBe('executed');
    expect(executed.appliedStepIds).toEqual(['s1', 's2', 's3']);
    expect(log).toEqual(['p1:s1', 'p1:s2', 'p1:s3']);
    expect(
      events
        .filter((event) => event.type === 'transition')
        .map((event) => (event.type === 'transition' ? `${event.from}->${event.to}` : '')),
    ).toEqual(['new->queued', 'queued->ready', 'ready->executed']);
    expect(events.filter((event) => event.type === 'step_applied')).toHaveLength(3);
  });

  it('moves a queued proposal through ready directly on execute at the ETA', () => {
    const log: string[] = [];
    const { runner, events } = setup();
    runner.propose(
      { id: 'p1', proposer: 'proposer-1', eta: 1_000, graceSeconds: 50, steps: steps(log) },
      900,
    );
    const executed = runner.execute('p1', 'executor-1', 1_000);
    expect(executed.status).toBe('executed');
    expect(
      events
        .filter((event) => event.type === 'transition')
        .map((event) => (event.type === 'transition' ? event.to : '')),
    ).toEqual(['queued', 'ready', 'executed']);
  });

  it('refuses execution before the ETA and after the grace window', () => {
    const log: string[] = [];
    const { runner } = setup();
    runner.propose(
      { id: 'p1', proposer: 'proposer-1', eta: 1_000, graceSeconds: 10, steps: steps(log) },
      900,
    );
    expect(() => runner.execute('p1', 'executor-1', 999)).toThrow(/before eta/);
    expect(log).toEqual([]);
    expect(runner.get('p1')?.status).toBe('queued');
    expect(() => runner.execute('p1', 'executor-1', 1_011)).toThrow(/expired/);
    expect(runner.get('p1')?.status).toBe('expired');
    expect(log).toEqual([]);
    expect(() => runner.execute('p1', 'executor-1', 1_005)).toThrow(/expired/);
  });

  it('refuses to execute twice and refuses cancelled or expired proposals', () => {
    const log: string[] = [];
    const { runner } = setup();
    runner.propose(
      { id: 'p1', proposer: 'proposer-1', eta: 1_000, graceSeconds: 50, steps: steps(log) },
      900,
    );
    runner.execute('p1', 'executor-1', 1_001);
    expect(() => runner.execute('p1', 'executor-1', 1_002)).toThrow(/already been executed/);
    expect(log).toEqual(['p1:s1', 'p1:s2', 'p1:s3']);

    runner.propose(
      { id: 'p2', proposer: 'proposer-1', eta: 1_000, graceSeconds: 50, steps: steps(log) },
      900,
    );
    runner.cancel('p2', 'proposer-1', 950);
    expect(runner.get('p2')?.status).toBe('cancelled');
    expect(() => runner.execute('p2', 'executor-1', 1_001)).toThrow(TimelockProposalError);
  });

  it('rejects unauthorised proposers and executors and unknown proposals', () => {
    const { runner } = setup();
    expect(() =>
      runner.propose({
        id: 'p1',
        proposer: 'outsider',
        eta: 1_000,
        graceSeconds: 10,
        steps: steps([]),
      }),
    ).toThrow(/authorised proposer/);
    runner.propose(
      { id: 'p1', proposer: 'proposer-1', eta: 1_000, graceSeconds: 10, steps: steps([]) },
      900,
    );
    expect(() => runner.execute('p1', 'outsider', 1_001)).toThrow(/authorised executor/);
    expect(() => runner.markReady('p1', 'outsider', 1_001)).toThrow(/authorised executor/);
    expect(() => runner.cancel('p1', 'executor-1', 950)).toThrow(/authorised proposer/);
    expect(() => runner.execute('missing', 'executor-1', 1_001)).toThrow(/no timelock proposal/);
  });

  it('validates proposal input and expires only after the grace window', () => {
    const { runner } = setup();
    expect(() =>
      runner.propose({
        id: 'p1',
        proposer: 'proposer-1',
        eta: 1_000,
        graceSeconds: 10,
        steps: [],
      }),
    ).toThrow(/at least one migration step/);
    expect(() =>
      runner.propose({
        id: 'p1',
        proposer: 'proposer-1',
        eta: 1_000,
        graceSeconds: 10,
        steps: [
          { id: 'dup', apply: () => undefined },
          { id: 'dup', apply: () => undefined },
        ],
      }),
    ).toThrow(/duplicate migration step/);
    runner.propose(
      { id: 'p1', proposer: 'proposer-1', eta: 1_000, graceSeconds: 10, steps: steps([]) },
      900,
    );
    expect(() => runner.expire('p1', 1_010)).toThrow(/not past its grace window/);
    expect(runner.expire('p1', 1_011).status).toBe('expired');
  });

  it('resumes from the last applied step without re-running earlier steps', () => {
    const log: string[] = [];
    let failOnce = true;
    const migrationSteps: MigrationStep[] = [
      { id: 's1', apply: () => log.push('s1') },
      {
        id: 's2',
        apply: () => {
          if (failOnce) {
            failOnce = false;
            throw new Error('boom');
          }
          log.push('s2');
        },
      },
    ];
    const { runner } = setup();
    runner.propose(
      { id: 'p1', proposer: 'proposer-1', eta: 1_000, graceSeconds: 10, steps: migrationSteps },
      900,
    );
    expect(() => runner.execute('p1', 'executor-1', 1_001)).toThrow(/step s2 failed: boom/);
    expect(runner.get('p1')?.status).toBe('ready');
    expect(runner.get('p1')?.appliedStepIds).toEqual(['s1']);
    const executed = runner.execute('p1', 'executor-1', 1_002);
    expect(executed.status).toBe('executed');
    expect(log).toEqual(['s1', 's2']);
  });

  it('isolates observability hook failures', () => {
    const log: string[] = [];
    const onEvent = vi.fn(() => {
      throw new Error('sink down');
    });
    const runner = new TimelockProposalRunner({
      proposers: ['proposer-1'],
      executors: ['executor-1'],
      onEvent,
    });
    runner.propose(
      { id: 'p1', proposer: 'proposer-1', eta: 1_000, graceSeconds: 10, steps: steps(log) },
      900,
    );
    expect(() => runner.execute('p1', 'executor-1', 1_001)).not.toThrow();
    expect(onEvent).toHaveBeenCalled();
  });
});
