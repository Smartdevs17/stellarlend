/**
 * Deterministic fuzz harness for `contracts/admin/timelock_proposal` (#1933).
 *
 * Seeded random operation sequences drive proposals through ready, execute,
 * cancel and expiry attempts at arbitrary timestamps. Invariants checked:
 * a proposal never executes before its ETA, never executes after expiry, never
 * executes twice, and migration steps always run in order exactly once.
 */
import {
  TimelockProposalError,
  TimelockProposalRunner,
  type MigrationStep,
  type ProposalStatus,
  type TimelockTransitionEvent,
} from '../contracts/admin/timelock_proposal/index';

export interface TimelockProposalFuzzReport {
  seed: number;
  iterations: number;
  passed: boolean;
  failures: string[];
}

/** mulberry32: small, seedable generator so failures reproduce from the seed. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function failureCode(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof TimelockProposalError) return error.code;
    return `UNEXPECTED:${error instanceof Error ? error.message : String(error)}`;
  }
  return 'ACCEPTED';
}

export function runTimelockProposalFuzz({
  seed,
  iterations,
}: {
  seed: number;
  iterations: number;
}): TimelockProposalFuzzReport {
  const rand = prng(seed);
  const failures: string[] = [];

  for (let i = 0; i < iterations && failures.length < 10; i += 1) {
    const id = `p-${i}`;
    const createdAt = 1_000;
    const eta = createdAt + 50 + Math.floor(rand() * 450);
    const graceSeconds = Math.floor(rand() * 200);
    const expiry = eta + graceSeconds;
    const stepCount = 1 + Math.floor(rand() * 4);
    const applied: number[] = [];
    const events: TimelockTransitionEvent[] = [];
    const steps: MigrationStep[] = Array.from({ length: stepCount }, (_, index) => ({
      id: `step-${index}`,
      apply: () => {
        applied.push(index);
      },
    }));
    const runner = new TimelockProposalRunner({
      proposers: ['proposer'],
      executors: ['executor'],
      onEvent: (event) => events.push(event),
    });
    const where = `seed=${seed} iteration=${i} id=${id}`;

    try {
      runner.propose(
        { id, proposer: 'proposer', eta, graceSeconds, steps },
        createdAt,
      );
    } catch (error) {
      failures.push(`valid proposal rejected: ${where}: ${String(error)}`);
      continue;
    }

    let status: ProposalStatus = 'queued';
    const currentStatus = (): ProposalStatus => status;
    let executed = false;
    let transitionCount = 0;

    const assertStatus = (expected: ProposalStatus, context: string): void => {
      const view = runner.get(id);
      if (!view || view.status !== expected) {
        failures.push(
          `status mismatch (${context}): expected ${expected}, got ${view?.status ?? 'missing'}: ${where}`,
        );
      }
      status = expected;
    };

    const checkTransitionEvent = (context: string): void => {
      const transitions = events.filter(
        (event) => event.type === 'transition' && event.proposalId === id,
      );
      if (transitions.length <= transitionCount) {
        failures.push(`missing transition event (${context}): ${where}`);
      }
      transitionCount = transitions.length;
    };

    const checkStepLog = (context: string): void => {
      for (let index = 0; index < applied.length; index += 1) {
        if (applied[index] !== index) {
          failures.push(
            `steps out of order or duplicated (${context}): [${applied.join(',')}]: ${where}`,
          );
          return;
        }
      }
      if (new Set(applied).size !== applied.length) {
        failures.push(`step applied twice (${context}): [${applied.join(',')}]: ${where}`);
      }
    };

    for (let op = 0; op < 30; op += 1) {
      const span = expiry - createdAt + 120;
      const at = createdAt + Math.floor(rand() * span);
      const choice = rand();
      const beforeSteps = applied.length;
      const forcedExpire =
        !executed &&
        currentStatus() !== 'cancelled' &&
        currentStatus() !== 'expired' &&
        at > expiry;

      if (choice < 0.12) {
        // Unauthorised executor must always be refused.
        const code = failureCode(() => runner.execute(id, 'outsider', at));
        if (code !== 'UNAUTHORIZED_EXECUTOR') {
          failures.push(`unauthorised execute returned ${code}: ${where}`);
        }
        if (applied.length !== beforeSteps) {
          failures.push(`unauthorised execute applied steps: ${where}`);
        }
        continue;
      }

      if (choice < 0.32) {
        const code = failureCode(() => runner.markReady(id, 'executor', at));
        if (executed || currentStatus() === 'cancelled' || currentStatus() === 'expired') {
          if (code !== 'INVALID_TRANSITION' && code !== 'PROPOSAL_EXPIRED' && code !== 'ALREADY_EXECUTED') {
            failures.push(`ready on terminal proposal returned ${code}: ${where}`);
          }
          if (currentStatus() === 'expired' && code !== 'PROPOSAL_EXPIRED' && code !== 'INVALID_TRANSITION') {
            failures.push(`ready on expired proposal returned ${code}: ${where}`);
          }
        } else if (forcedExpire) {
          if (code !== 'PROPOSAL_EXPIRED') {
            failures.push(`ready after expiry returned ${code}: ${where}`);
          }
          assertStatus('expired', 'markReady expiry');
        } else if (currentStatus() === 'queued' && at < eta) {
          if (code !== 'ETA_NOT_REACHED') {
            failures.push(`ready before eta returned ${code}: ${where}`);
          }
          assertStatus('queued', 'markReady before eta');
        } else if (currentStatus() === 'queued') {
          if (code !== 'ACCEPTED') {
            failures.push(`ready at/after eta returned ${code}: ${where}`);
          } else {
            assertStatus('ready', 'markReady');
            checkTransitionEvent('markReady');
          }
        } else if (code !== 'INVALID_TRANSITION') {
          failures.push(`ready from ready returned ${code}: ${where}`);
        }
        if (applied.length !== beforeSteps) {
          failures.push(`markReady applied migration steps: ${where}`);
        }
        continue;
      }

      if (choice < 0.72) {
        // Execute attempt: core invariants live here.
        const wasExecuted = executed;
        try {
          runner.execute(id, 'executor', at);
          if (wasExecuted) failures.push(`executed twice: ${where}`);
          if (at < eta) failures.push(`executed before eta ${eta} at ${at}: ${where}`);
          if (at > expiry) failures.push(`executed after expiry ${expiry} at ${at}: ${where}`);
          if (currentStatus() === 'cancelled' || currentStatus() === 'expired') {
            failures.push(`executed from terminal status ${currentStatus()}: ${where}`);
          }
          if (forcedExpire) failures.push(`executed after grace window: ${where}`);
          executed = true;
          assertStatus('executed', 'execute');
          checkTransitionEvent('execute');
          if (applied.length !== stepCount) {
            failures.push(
              `executed with ${applied.length}/${stepCount} steps applied: ${where}`,
            );
          }
        } catch (error) {
          const code = error instanceof TimelockProposalError ? error.code : 'UNEXPECTED';
          if (wasExecuted) {
            if (code !== 'ALREADY_EXECUTED') {
              failures.push(`repeat execute returned ${code}: ${where}`);
            }
          } else if (currentStatus() === 'cancelled') {
            if (code !== 'INVALID_TRANSITION') {
              failures.push(`execute on cancelled returned ${code}: ${where}`);
            }
          } else if (currentStatus() === 'expired') {
            if (code !== 'PROPOSAL_EXPIRED') {
              failures.push(`execute on expired returned ${code}: ${where}`);
            }
          } else if (forcedExpire) {
            if (code !== 'PROPOSAL_EXPIRED') {
              failures.push(`execute after expiry returned ${code}: ${where}`);
            }
            assertStatus('expired', 'execute expiry');
          } else if (at < eta) {
            if (code !== 'ETA_NOT_REACHED') {
              failures.push(`execute before eta returned ${code}: ${where}`);
            }
          } else {
            failures.push(`valid execute failed with ${code}: ${where}`);
          }
          if (applied.length !== beforeSteps) {
            failures.push(`refused execute still applied steps (${code}): ${where}`);
          }
        }
        checkStepLog('execute');
        continue;
      }

      if (choice < 0.86) {
        const code = failureCode(() => runner.cancel(id, 'proposer', at));
        if (executed || currentStatus() === 'cancelled' || currentStatus() === 'expired') {
          if (code !== 'INVALID_TRANSITION' && code !== 'PROPOSAL_EXPIRED') {
            failures.push(`cancel on terminal returned ${code}: ${where}`);
          }
        } else if (forcedExpire) {
          if (code !== 'PROPOSAL_EXPIRED') {
            failures.push(`cancel after expiry returned ${code}: ${where}`);
          }
          assertStatus('expired', 'cancel expiry');
        } else {
          if (code !== 'ACCEPTED') {
            failures.push(`cancel returned ${code}: ${where}`);
          } else {
            assertStatus('cancelled', 'cancel');
            checkTransitionEvent('cancel');
          }
        }
        if (applied.length !== beforeSteps) {
          failures.push(`cancel applied migration steps: ${where}`);
        }
        continue;
      }

      {
        const code = failureCode(() => runner.expire(id, at));
        if (executed || currentStatus() === 'cancelled' || currentStatus() === 'expired') {
          if (code !== 'INVALID_TRANSITION') {
            failures.push(`expire on terminal returned ${code}: ${where}`);
          }
        } else if (at > expiry) {
          if (code !== 'ACCEPTED') {
            failures.push(`expire after grace returned ${code}: ${where}`);
          } else {
            assertStatus('expired', 'expire');
            checkTransitionEvent('expire');
          }
        } else if (code !== 'INVALID_TRANSITION') {
          failures.push(`expire before grace returned ${code}: ${where}`);
        }
        if (applied.length !== beforeSteps) {
          failures.push(`expire applied migration steps: ${where}`);
        }
      }
    }

    checkStepLog('final');
    if (executed && applied.length !== stepCount) {
      failures.push(`executed proposal missing steps: applied ${applied.length}/${stepCount}: ${where}`);
    }
    if (!executed && applied.length !== 0) {
      failures.push(`unexecuted proposal applied steps: [${applied.join(',')}]: ${where}`);
    }
  }

  return { seed, iterations, passed: failures.length === 0, failures };
}
