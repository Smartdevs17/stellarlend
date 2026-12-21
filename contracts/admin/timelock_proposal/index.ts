/**
 * Timelock proposal migration runner (issue #1933).
 *
 * A timelock proposal moves a set of ordered migration steps through one
 * explicit state machine:
 *
 *   queued -> ready -> executed
 *   queued | ready -> cancelled | expired
 *
 * Proposals are queued by an authorised proposer, become ready at `eta`, and
 * expire once `eta + graceSeconds` has passed. Execution is restricted to an
 * authorised executor, refuses to run before the ETA or after expiry, runs the
 * ordered migration steps exactly once, and emits a hook on every transition.
 */

export type ProposalStatus = 'queued' | 'ready' | 'executed' | 'cancelled' | 'expired';

/** Single transition table for the proposal state machine. */
export const PROPOSAL_TRANSITIONS: Readonly<Record<ProposalStatus, readonly ProposalStatus[]>> =
  Object.freeze({
    queued: Object.freeze(['ready', 'cancelled', 'expired'] as const),
    ready: Object.freeze(['executed', 'cancelled', 'expired'] as const),
    executed: Object.freeze([] as const),
    cancelled: Object.freeze([] as const),
    expired: Object.freeze([] as const),
  });

export type TimelockProposalErrorCode =
  | 'INVALID_PROPOSAL'
  | 'DUPLICATE_PROPOSAL'
  | 'NOT_FOUND'
  | 'UNAUTHORIZED_PROPOSER'
  | 'UNAUTHORIZED_EXECUTOR'
  | 'INVALID_TRANSITION'
  | 'ETA_NOT_REACHED'
  | 'PROPOSAL_EXPIRED'
  | 'ALREADY_EXECUTED'
  | 'STEP_FAILED';

export class TimelockProposalError extends Error {
  constructor(
    public readonly code: TimelockProposalErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'TimelockProposalError';
  }
}

export interface MigrationContext {
  readonly proposalId: string;
  readonly stepIndex: number;
  readonly stepId: string;
  readonly at: number;
}

export interface MigrationStep {
  /** Stable unique step id within a proposal. */
  readonly id: string;
  /** Applies the migration step. Throwing leaves later steps unapplied. */
  apply(context: MigrationContext): void;
}

export interface TimelockProposalInput {
  readonly id: string;
  readonly proposer: string;
  /** Earliest timestamp at which the proposal may execute. */
  readonly eta: number;
  /** Window after the ETA during which execution is still allowed. */
  readonly graceSeconds: number;
  readonly steps: readonly MigrationStep[];
}

export interface TimelockProposalView {
  readonly id: string;
  readonly proposer: string;
  readonly eta: number;
  readonly graceSeconds: number;
  readonly status: ProposalStatus;
  readonly stepIds: readonly string[];
  readonly appliedStepIds: readonly string[];
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type TimelockTransitionEvent =
  | {
      readonly type: 'transition';
      readonly proposalId: string;
      readonly from: ProposalStatus | 'new';
      readonly to: ProposalStatus;
      readonly at: number;
      readonly actor: string;
    }
  | {
      readonly type: 'step_applied';
      readonly proposalId: string;
      readonly stepId: string;
      readonly stepIndex: number;
      readonly at: number;
    }
  | {
      readonly type: 'rejected';
      readonly proposalId: string;
      readonly at: number;
      readonly actor?: string;
      readonly code: TimelockProposalErrorCode;
    };

export interface TimelockProposalBindings {
  readonly proposers?: readonly string[];
  readonly executors?: readonly string[];
  readonly isProposer?: (account: string) => boolean;
  readonly isExecutor?: (account: string) => boolean;
  readonly nowSeconds?: () => number;
  readonly onEvent?: (event: TimelockTransitionEvent) => void;
}

interface InternalProposal {
  readonly id: string;
  readonly proposer: string;
  readonly eta: number;
  readonly graceSeconds: number;
  readonly steps: readonly MigrationStep[];
  readonly stepIds: readonly string[];
  readonly appliedStepIds: string[];
  status: ProposalStatus;
  readonly createdAt: number;
  updatedAt: number;
}

const IDENTIFIER = /^[A-Za-z0-9:_.-]{1,128}$/;

function isNonNegativeSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function copyView(state: InternalProposal): TimelockProposalView {
  return Object.freeze({
    id: state.id,
    proposer: state.proposer,
    eta: state.eta,
    graceSeconds: state.graceSeconds,
    status: state.status,
    stepIds: state.stepIds,
    appliedStepIds: Object.freeze([...state.appliedStepIds]),
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
  });
}

export class TimelockProposalRunner {
  private readonly proposals = new Map<string, InternalProposal>();
  private readonly isProposer: (account: string) => boolean;
  private readonly isExecutor: (account: string) => boolean;
  private readonly nowSeconds: () => number;
  private readonly onEvent?: (event: TimelockTransitionEvent) => void;

  constructor(bindings: TimelockProposalBindings = {}) {
    const proposers = bindings.proposers ?? [];
    const executors = bindings.executors ?? [];
    this.isProposer = bindings.isProposer ?? ((account) => proposers.includes(account));
    this.isExecutor = bindings.isExecutor ?? ((account) => executors.includes(account));
    this.nowSeconds = bindings.nowSeconds ?? (() => Math.floor(Date.now() / 1_000));
    this.onEvent = bindings.onEvent;
  }

  propose(
    input: TimelockProposalInput,
    at: number = this.nowSeconds(),
  ): TimelockProposalView {
    try {
      this.validateInput(input, at);
      if (this.proposals.has(input.id)) {
        throw new TimelockProposalError(
          'DUPLICATE_PROPOSAL',
          `proposal ${input.id} already exists`,
        );
      }
      if (!input.proposer || !this.isProposer(input.proposer)) {
        throw new TimelockProposalError(
          'UNAUTHORIZED_PROPOSER',
          'only an authorised proposer may queue a timelock proposal',
        );
      }
      if (at > input.eta + input.graceSeconds) {
        throw new TimelockProposalError(
          'PROPOSAL_EXPIRED',
          'proposal grace window has already elapsed',
        );
      }
      const stepIds = input.steps.map((step) => step.id);
      const state: InternalProposal = {
        id: input.id,
        proposer: input.proposer,
        eta: input.eta,
        graceSeconds: input.graceSeconds,
        steps: Object.freeze([...input.steps]),
        stepIds: Object.freeze(stepIds),
        appliedStepIds: [],
        status: 'queued',
        createdAt: at,
        updatedAt: at,
      };
      this.proposals.set(input.id, state);
      this.emit({
        type: 'transition',
        proposalId: state.id,
        from: 'new',
        to: 'queued',
        at,
        actor: input.proposer,
      });
      return copyView(state);
    } catch (error) {
      this.reject(input?.id ?? 'unknown', at, input?.proposer, error);
      throw error;
    }
  }

  get(id: string): TimelockProposalView | undefined {
    const state = this.proposals.get(id);
    return state ? copyView(state) : undefined;
  }

  /** Moves a queued proposal to `ready` once its ETA has been reached. */
  markReady(id: string, executor: string, at: number = this.nowSeconds()): TimelockProposalView {
    try {
      const state = this.require(id);
      if (!executor || !this.isExecutor(executor)) {
        throw new TimelockProposalError(
          'UNAUTHORIZED_EXECUTOR',
          'only an authorised executor may ready a timelock proposal',
        );
      }
      this.expireIfElapsed(state, at, executor);
      if (state.status !== 'queued') {
        throw new TimelockProposalError(
          'INVALID_TRANSITION',
          `cannot move proposal ${id} from ${state.status} to ready`,
        );
      }
      if (at < state.eta) {
        throw new TimelockProposalError(
          'ETA_NOT_REACHED',
          `proposal ${id} cannot be readied before eta ${state.eta}`,
        );
      }
      this.transition(state, 'ready', executor, at);
      return copyView(state);
    } catch (error) {
      this.reject(id, at, executor, error);
      throw error;
    }
  }

  /** Cancels a queued or ready proposal by its authorised proposer. */
  cancel(id: string, proposer: string, at: number = this.nowSeconds()): TimelockProposalView {
    try {
      const state = this.require(id);
      if (!proposer || !this.isProposer(proposer)) {
        throw new TimelockProposalError(
          'UNAUTHORIZED_PROPOSER',
          'only an authorised proposer may cancel a timelock proposal',
        );
      }
      this.expireIfElapsed(state, at, proposer);
      if (state.status !== 'queued' && state.status !== 'ready') {
        throw new TimelockProposalError(
          'INVALID_TRANSITION',
          `cannot move proposal ${id} from ${state.status} to cancelled`,
        );
      }
      this.transition(state, 'cancelled', proposer, at);
      return copyView(state);
    } catch (error) {
      this.reject(id, at, proposer, error);
      throw error;
    }
  }

  /** Expires a proposal once its ETA + grace window has elapsed. */
  expire(id: string, at: number = this.nowSeconds()): TimelockProposalView {
    try {
      const state = this.require(id);
      if (at <= state.eta + state.graceSeconds) {
        throw new TimelockProposalError(
          'INVALID_TRANSITION',
          `proposal ${id} is not past its grace window`,
        );
      }
      if (state.status !== 'queued' && state.status !== 'ready') {
        throw new TimelockProposalError(
          'INVALID_TRANSITION',
          `cannot move proposal ${id} from ${state.status} to expired`,
        );
      }
      this.transition(state, 'expired', 'system', at);
      return copyView(state);
    } catch (error) {
      this.reject(id, at, 'system', error);
      throw error;
    }
  }

  /**
   * Executes all migration steps in order, each exactly once. A proposal that
   * is queued and past its ETA is moved through `ready` first so every state
   * change is observable.
   */
  execute(
    id: string,
    executor: string,
    at: number = this.nowSeconds(),
  ): TimelockProposalView {
    try {
      const state = this.require(id);
      if (!executor || !this.isExecutor(executor)) {
        throw new TimelockProposalError(
          'UNAUTHORIZED_EXECUTOR',
          'only an authorised executor may execute a timelock proposal',
        );
      }
      if (state.status === 'executed') {
        throw new TimelockProposalError(
          'ALREADY_EXECUTED',
          `proposal ${id} has already been executed`,
        );
      }
      if (state.status === 'expired') {
        throw new TimelockProposalError(
          'PROPOSAL_EXPIRED',
          `proposal ${id} has expired`,
        );
      }
      this.expireIfElapsed(state, at, executor);
      if (state.status !== 'queued' && state.status !== 'ready') {
        throw new TimelockProposalError(
          'INVALID_TRANSITION',
          `cannot move proposal ${id} from ${state.status} to executed`,
        );
      }
      if (at < state.eta) {
        throw new TimelockProposalError(
          'ETA_NOT_REACHED',
          `proposal ${id} cannot execute before eta ${state.eta}`,
        );
      }
      if (state.status === 'queued') {
        this.transition(state, 'ready', executor, at);
      }
      for (let index = state.appliedStepIds.length; index < state.steps.length; index += 1) {
        const step = state.steps[index];
        if (!step) {
          throw new TimelockProposalError('STEP_FAILED', `missing step at index ${index}`);
        }
        if (state.appliedStepIds.includes(step.id)) {
          throw new TimelockProposalError(
            'STEP_FAILED',
            `migration step ${step.id} was already applied`,
          );
        }
        try {
          step.apply({
            proposalId: state.id,
            stepIndex: index,
            stepId: step.id,
            at,
          });
        } catch (error) {
          throw new TimelockProposalError(
            'STEP_FAILED',
            `migration step ${step.id} failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        state.appliedStepIds.push(step.id);
        state.updatedAt = at;
        this.emit({
          type: 'step_applied',
          proposalId: state.id,
          stepId: step.id,
          stepIndex: index,
          at,
        });
      }
      this.transition(state, 'executed', executor, at);
      return copyView(state);
    } catch (error) {
      this.reject(id, at, executor, error);
      throw error;
    }
  }

  private validateInput(input: TimelockProposalInput, at: number): void {
    if (
      !input ||
      typeof input !== 'object' ||
      typeof input.id !== 'string' ||
      !IDENTIFIER.test(input.id) ||
      typeof input.proposer !== 'string' ||
      !IDENTIFIER.test(input.proposer)
    ) {
      throw new TimelockProposalError(
        'INVALID_PROPOSAL',
        'id and proposer must be valid identifiers',
      );
    }
    if (!isNonNegativeSafeInteger(input.eta) || !isNonNegativeSafeInteger(input.graceSeconds)) {
      throw new TimelockProposalError(
        'INVALID_PROPOSAL',
        'eta and graceSeconds must be non-negative safe integers',
      );
    }
    if (!isNonNegativeSafeInteger(at)) {
      throw new TimelockProposalError('INVALID_PROPOSAL', 'time must be a non-negative safe integer');
    }
    if (!Array.isArray(input.steps) || input.steps.length === 0) {
      throw new TimelockProposalError(
        'INVALID_PROPOSAL',
        'a proposal requires at least one migration step',
      );
    }
    const seen = new Set<string>();
    for (const step of input.steps) {
      if (
        !step ||
        typeof step.id !== 'string' ||
        !IDENTIFIER.test(step.id) ||
        typeof step.apply !== 'function'
      ) {
        throw new TimelockProposalError(
          'INVALID_PROPOSAL',
          'every migration step needs a valid id and an apply function',
        );
      }
      if (seen.has(step.id)) {
        throw new TimelockProposalError(
          'INVALID_PROPOSAL',
          `duplicate migration step id ${step.id}`,
        );
      }
      seen.add(step.id);
    }
  }

  private require(id: string): InternalProposal {
    const state = typeof id === 'string' ? this.proposals.get(id) : undefined;
    if (!state) {
      throw new TimelockProposalError('NOT_FOUND', `no timelock proposal ${String(id)}`);
    }
    return state;
  }

  private expireIfElapsed(state: InternalProposal, at: number, actor: string): void {
    if (at > state.eta + state.graceSeconds && (state.status === 'queued' || state.status === 'ready')) {
      this.transition(state, 'expired', actor, at);
      throw new TimelockProposalError(
        'PROPOSAL_EXPIRED',
        `proposal ${state.id} expired after ${state.eta + state.graceSeconds}`,
      );
    }
  }

  private transition(
    state: InternalProposal,
    to: ProposalStatus,
    actor: string,
    at: number,
  ): void {
    const allowed = PROPOSAL_TRANSITIONS[state.status];
    if (!allowed.includes(to)) {
      throw new TimelockProposalError(
        'INVALID_TRANSITION',
        `cannot move proposal ${state.id} from ${state.status} to ${to}`,
      );
    }
    if (!isNonNegativeSafeInteger(at)) {
      throw new TimelockProposalError('INVALID_PROPOSAL', 'time must be a non-negative safe integer');
    }
    const from = state.status;
    state.status = to;
    state.updatedAt = at;
    this.emit({
      type: 'transition',
      proposalId: state.id,
      from,
      to,
      at,
      actor,
    });
  }

  private reject(
    proposalId: string,
    at: number,
    actor: string | undefined,
    error: unknown,
  ): void {
    const code =
      error instanceof TimelockProposalError ? error.code : ('INVALID_TRANSITION' as const);
    this.emit({
      type: 'rejected',
      proposalId,
      at,
      ...(actor !== undefined ? { actor } : {}),
      code,
    });
  }

  private emit(event: TimelockTransitionEvent): void {
    try {
      this.onEvent?.(event);
    } catch {
      // Observability sinks must never change the outcome of a state change.
    }
  }
}
