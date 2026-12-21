/**
 * Strategy-driven pause switch for liquidation and protocol operations
 * (issue #1908).
 *
 * Instead of growing one branching switch with a case per operation, every
 * pausable domain owns a {@link PauseStrategy}: its scope, display labels,
 * the operations dispatched to it and the scopes that block it. The core
 * resolves an operation to its strategy, tracks each scope's direct state,
 * and computes the effective state through the `blockedBy` graph (for
 * example a global pause blocks every domain).
 *
 * The liquidation strategies live here; the oracle strategy lives in
 * `contracts/oracle/pause_switch.ts` and composes with the same core. New
 * domains are added with `register(strategy)`.
 *
 * Every accepted transition emits one frozen {@link PauseChangeEvent} to the
 * structured `events` sink, the `onChange` hook and subscribers, with hook
 * failures isolated from the state change. Refused transitions emit a
 * `pause_switch.transition_rejected` event with the error code.
 */

export type PauseSwitchErrorCode =
  | 'UNAUTHORIZED'
  | 'UNKNOWN_SCOPE'
  | 'ALREADY_PAUSED'
  | 'NOT_PAUSED'
  | 'INVALID_STATE'
  | 'INVALID_STRATEGY'
  | 'INVALID_REASON'
  | 'OPERATION_PAUSED';

export class PauseSwitchError extends Error {
  readonly code: PauseSwitchErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: PauseSwitchErrorCode,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'PauseSwitchError';
    this.code = code;
    this.details = Object.freeze({ ...details });
  }
}

export type PauseAction = 'pause' | 'unpause';

export interface PauseStrategy {
  /** Unique scope id, for example `liquidation` or `oracle`. */
  readonly scope: string;
  /** Human readable domain label. */
  readonly label: string;
  /** Label shown while the scope is effectively paused; defaults to `${label} paused`. */
  readonly pausedLabel?: string;
  /** Label shown while the scope is active; defaults to `${label} active`. */
  readonly activeLabel?: string;
  /** Operations dispatched to this strategy. The scope id always resolves to it too. */
  readonly operations?: readonly string[];
  /** Scopes whose pause also pauses this scope. */
  readonly blockedBy?: readonly string[];
}

export interface PauseState {
  readonly scope: string;
  /** Direct switch state; effective state also considers `blockedBy`. */
  readonly paused: boolean;
  readonly updatedAt: number | null;
  readonly updatedBy: string | null;
  readonly transitionCount: number;
}

export interface PauseView {
  readonly scope: string;
  readonly label: string;
  readonly displayLabel: string;
  readonly status: 'active' | 'paused';
  /** Effective state: own switch or an upstream blocker is paused. */
  readonly paused: boolean;
  readonly ownPaused: boolean;
  /** Immediate dependency scopes that are currently paused and blocking this scope. */
  readonly blockedBy: readonly string[];
  readonly operations: readonly string[];
  readonly updatedAt: number | null;
  readonly updatedBy: string | null;
  readonly transitionCount: number;
}

export interface PauseChangeEvent {
  readonly type: 'paused' | 'unpaused';
  readonly scope: string;
  readonly paused: boolean;
  readonly effectivePaused: boolean;
  readonly blockedBy: readonly string[];
  readonly actor: string;
  readonly at: number;
  readonly reason?: string;
  readonly transitionCount: number;
}

export type PauseChangeListener = (event: PauseChangeEvent) => void;

export type PauseSwitchEventName =
  | 'pause_switch.state_changed'
  | 'pause_switch.transition_rejected'
  | 'pause_switch.operation_blocked';

export interface PauseSwitchEvent {
  readonly name: PauseSwitchEventName;
  readonly scope?: string;
  readonly operation?: string;
  readonly action?: PauseAction;
  readonly actor?: string;
  readonly at?: number;
  readonly reason?: string;
  readonly note?: string;
  readonly effectivePaused?: boolean;
  readonly blockedBy?: readonly string[];
}

export interface PauseSwitchEvents {
  emit(event: PauseSwitchEvent): void;
  snapshot(): Readonly<Record<string, number>>;
}

export function createPauseSwitchEvents(
  write: (line: string) => void = (line) => console.info(line),
): PauseSwitchEvents {
  const counters = new Map<string, number>();
  return {
    emit(event) {
      const key = event.reason ? `${event.name}.${event.reason}` : event.name;
      counters.set(key, (counters.get(key) ?? 0) + 1);
      try {
        const { name, ...fields } = event;
        write(JSON.stringify({ service: 'pause-switch', event: name, ...fields }));
      } catch {
        // Observability must never break a pause transition.
      }
    },
    snapshot: () => Object.fromEntries(counters),
  };
}

export interface PauseSwitchOptions {
  /** Accounts allowed to change pause state. */
  readonly authorizedActors?: readonly string[];
  /** Alternative authorisation predicate; takes precedence over the actor list. */
  readonly isAuthorized?: (actor: string) => boolean;
  readonly nowSeconds?: () => number;
  /** Initial strategies, registered in order. */
  readonly strategies?: readonly PauseStrategy[];
  readonly events?: PauseSwitchEvents;
  readonly onChange?: PauseChangeListener;
}

export const GLOBAL_PAUSE_SCOPE = 'global';
export const LIQUIDATION_PAUSE_SCOPE = 'liquidation';

export const GLOBAL_PAUSE_STRATEGY: PauseStrategy = Object.freeze({
  scope: GLOBAL_PAUSE_SCOPE,
  label: 'Protocol',
  activeLabel: 'Protocol active',
  pausedLabel: 'Protocol paused',
  operations: Object.freeze([GLOBAL_PAUSE_SCOPE]),
  blockedBy: Object.freeze([]),
});

export const LIQUIDATION_PAUSE_STRATEGY: PauseStrategy = Object.freeze({
  scope: LIQUIDATION_PAUSE_SCOPE,
  label: 'Liquidations',
  activeLabel: 'Liquidations active',
  pausedLabel: 'Liquidations paused',
  operations: Object.freeze(['liquidation', 'liquidate', 'seize', 'bad_debt']),
  blockedBy: Object.freeze([GLOBAL_PAUSE_SCOPE]),
});

export function defaultLiquidationPauseStrategies(): PauseStrategy[] {
  return [GLOBAL_PAUSE_STRATEGY, LIQUIDATION_PAUSE_STRATEGY];
}

interface RegisteredStrategy {
  readonly scope: string;
  readonly label: string;
  readonly activeLabel: string;
  readonly pausedLabel: string;
  readonly operations: readonly string[];
  readonly blockedBy: readonly string[];
}

const NAME = /^[a-z0-9][a-z0-9._:-]{0,63}$/;
const MAX_OPERATIONS_PER_STRATEGY = 64;
const MAX_DEPENDENCIES_PER_STRATEGY = 32;
const MAX_REASON_LENGTH = 500;

function isNonNegativeSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function frozenState(state: PauseState): PauseState {
  return Object.freeze({
    scope: state.scope,
    paused: state.paused,
    updatedAt: state.updatedAt,
    updatedBy: state.updatedBy,
    transitionCount: state.transitionCount,
  });
}

function initialStrategy(strategy: PauseStrategy): RegisteredStrategy {
  if (typeof strategy !== 'object' || strategy === null) {
    throw new PauseSwitchError('INVALID_STRATEGY', 'pause strategy must be an object');
  }
  if (typeof strategy.scope !== 'string' || !NAME.test(strategy.scope)) {
    throw new PauseSwitchError('INVALID_STRATEGY', 'strategy scope must match [a-z0-9][a-z0-9._:-]{0,63}');
  }
  if (typeof strategy.label !== 'string' || strategy.label.trim().length === 0 || strategy.label.length > 80) {
    throw new PauseSwitchError('INVALID_STRATEGY', `strategy ${strategy.scope} needs a label of at most 80 characters`);
  }
  for (const field of ['activeLabel', 'pausedLabel'] as const) {
    const value = strategy[field];
    if (value !== undefined && (typeof value !== 'string' || value.trim().length === 0 || value.length > 100)) {
      throw new PauseSwitchError('INVALID_STRATEGY', `strategy ${strategy.scope}.${field} must be a non-empty string of at most 100 characters`);
    }
  }

  const rawOperations = strategy.operations ?? [strategy.scope];
  if (!Array.isArray(rawOperations) || rawOperations.length === 0 || rawOperations.length > MAX_OPERATIONS_PER_STRATEGY) {
    throw new PauseSwitchError('INVALID_STRATEGY', `strategy ${strategy.scope} needs 1-${MAX_OPERATIONS_PER_STRATEGY} operations`);
  }
  const operations: string[] = [];
  for (const operation of rawOperations) {
    if (typeof operation !== 'string' || !NAME.test(operation)) {
      throw new PauseSwitchError('INVALID_STRATEGY', `strategy ${strategy.scope} has an invalid operation name`);
    }
    if (operations.includes(operation)) {
      throw new PauseSwitchError('INVALID_STRATEGY', `strategy ${strategy.scope} lists operation ${operation} twice`);
    }
    operations.push(operation);
  }

  const rawBlockedBy = strategy.blockedBy ?? [];
  if (!Array.isArray(rawBlockedBy) || rawBlockedBy.length > MAX_DEPENDENCIES_PER_STRATEGY) {
    throw new PauseSwitchError('INVALID_STRATEGY', `strategy ${strategy.scope} accepts at most ${MAX_DEPENDENCIES_PER_STRATEGY} blockers`);
  }
  const blockedBy: string[] = [];
  for (const blocker of rawBlockedBy) {
    if (typeof blocker !== 'string' || !NAME.test(blocker)) {
      throw new PauseSwitchError('INVALID_STRATEGY', `strategy ${strategy.scope} has an invalid blocker scope`);
    }
    if (blocker === strategy.scope) {
      throw new PauseSwitchError('INVALID_STRATEGY', `strategy ${strategy.scope} cannot block itself`);
    }
    if (blockedBy.includes(blocker)) {
      throw new PauseSwitchError('INVALID_STRATEGY', `strategy ${strategy.scope} lists blocker ${blocker} twice`);
    }
    blockedBy.push(blocker);
  }

  const label = strategy.label.trim();
  return Object.freeze({
    scope: strategy.scope,
    label,
    activeLabel: strategy.activeLabel?.trim() ?? `${label} active`,
    pausedLabel: strategy.pausedLabel?.trim() ?? `${label} paused`,
    operations: Object.freeze(operations),
    blockedBy: Object.freeze(blockedBy),
  });
}

export class PauseSwitch {
  private readonly isAuthorized: (actor: string) => boolean;
  private readonly nowSeconds: () => number;
  private readonly events: PauseSwitchEvents;
  private readonly onChange?: PauseChangeListener;
  private readonly listeners = new Set<PauseChangeListener>();
  private readonly strategies = new Map<string, RegisteredStrategy>();
  private readonly operationScopes = new Map<string, string>();
  private readonly states = new Map<string, PauseState>();

  constructor(options: PauseSwitchOptions = {}) {
    const authorized = options.authorizedActors ?? [];
    this.isAuthorized = options.isAuthorized ?? ((actor) => authorized.includes(actor));
    this.nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1_000));
    this.events = options.events ?? createPauseSwitchEvents();
    this.onChange = options.onChange;
    for (const strategy of options.strategies ?? []) this.register(strategy);
  }

  /**
   * Register a strategy. Scope ids and operation names are unique across the
   * switch; dependency cycles and duplicate mappings are refused.
   */
  register(strategy: PauseStrategy): this {
    const normalized = initialStrategy(strategy);
    if (this.strategies.has(normalized.scope)) {
      throw new PauseSwitchError('INVALID_STRATEGY', `scope ${normalized.scope} is already registered`, {
        scope: normalized.scope,
      });
    }
    for (const operation of normalized.operations) {
      if (operation === normalized.scope) continue;
      if (this.strategies.has(operation) || this.operationScopes.has(operation)) {
        throw new PauseSwitchError('INVALID_STRATEGY', `operation ${operation} is already dispatched`, {
          scope: normalized.scope,
          operation,
        });
      }
    }

    this.strategies.set(normalized.scope, normalized);
    try {
      this.assertAcyclic(normalized.scope);
    } catch (error) {
      this.strategies.delete(normalized.scope);
      throw error;
    }
    this.operationScopes.set(normalized.scope, normalized.scope);
    for (const operation of normalized.operations) this.operationScopes.set(operation, normalized.scope);
    this.states.set(normalized.scope, frozenState({
      scope: normalized.scope,
      paused: false,
      updatedAt: null,
      updatedBy: null,
      transitionCount: 0,
    }));
    return this;
  }

  /** Pause the scope that owns `scopeOrOperation`. */
  pause(
    scopeOrOperation: string,
    actor: string,
    at: number = this.nowSeconds(),
    reason?: string,
  ): PauseState {
    return this.transition('pause', scopeOrOperation, actor, at, reason);
  }

  /** Resume the scope that owns `scopeOrOperation`. */
  unpause(
    scopeOrOperation: string,
    actor: string,
    at: number = this.nowSeconds(),
    reason?: string,
  ): PauseState {
    return this.transition('unpause', scopeOrOperation, actor, at, reason);
  }

  /** Effective pause state for an operation or scope. */
  isPaused(scopeOrOperation: string): boolean {
    const scope = this.resolveScope(scopeOrOperation);
    return this.effectivePaused(scope, new Set());
  }

  /** Guard for call sites: throws OPERATION_PAUSED with the blocking scopes. */
  ensureActive(scopeOrOperation: string): void {
    const scope = this.resolveScope(scopeOrOperation);
    if (!this.effectivePaused(scope, new Set())) return;
    const blockers = this.activeBlockers(scope);
    this.emit({
      name: 'pause_switch.operation_blocked',
      scope,
      operation: scopeOrOperation,
      effectivePaused: true,
      blockedBy: blockers,
    });
    throw new PauseSwitchError('OPERATION_PAUSED', `operation ${scopeOrOperation} is paused`, {
      scope,
      blockedBy: blockers,
    });
  }

  /** Direct state for a scope or any operation dispatched to it. */
  getState(scopeOrOperation: string): PauseState {
    const scope = this.resolveScope(scopeOrOperation);
    return frozenState(this.states.get(scope)!);
  }

  /** Effective view for a scope or any operation dispatched to it. */
  getView(scopeOrOperation: string): PauseView {
    const scope = this.resolveScope(scopeOrOperation);
    return this.buildView(scope);
  }

  /** All views in registration order. */
  list(): readonly PauseView[] {
    return Object.freeze([...this.strategies.keys()].map((scope) => this.buildView(scope)));
  }

  /** Registered scope ids in registration order. */
  listScopes(): readonly string[] {
    return Object.freeze([...this.strategies.keys()]);
  }

  /** Resolve a scope or operation name to the owning scope id. */
  scopeFor(scopeOrOperation: string): string {
    return this.resolveScope(scopeOrOperation);
  }

  /** Subscribe to accepted transitions; returns an unsubscribe function. */
  subscribe(listener: PauseChangeListener): () => void {
    if (typeof listener !== 'function') {
      throw new PauseSwitchError('INVALID_STATE', 'listener must be a function');
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private transition(
    action: PauseAction,
    scopeOrOperation: string,
    actor: string,
    at: number,
    reason?: string,
  ): PauseState {
    const scope = this.operationScopes.get(scopeOrOperation);
    if (!scope) {
      throw this.reject(action, scopeOrOperation, actor, at, 'UNKNOWN_SCOPE', `unknown pause scope or operation ${String(scopeOrOperation)}`);
    }
    if (typeof actor !== 'string' || actor.length === 0 || !this.isAuthorized(actor)) {
      throw this.reject(action, scopeOrOperation, actor, at, 'UNAUTHORIZED', 'only an authorised account may change pause state', { scope });
    }
    const current = this.states.get(scope)!;
    if (!isNonNegativeSafeInteger(at)) {
      throw this.reject(action, scopeOrOperation, actor, at, 'INVALID_STATE', 'pause timestamps must be non-negative safe integers', { scope });
    }
    if (current.updatedAt !== null && at < current.updatedAt) {
      throw this.reject(action, scopeOrOperation, actor, at, 'INVALID_STATE', 'pause timestamps must not go backwards', {
        scope,
        previousAt: current.updatedAt,
      });
    }

    let trimmedReason: string | undefined;
    if (reason !== undefined) {
      if (typeof reason !== 'string') {
        throw this.reject(action, scopeOrOperation, actor, at, 'INVALID_REASON', 'reason must be a string', { scope });
      }
      const trimmed = reason.trim();
      if (trimmed.length === 0 || trimmed.length > MAX_REASON_LENGTH) {
        throw this.reject(action, scopeOrOperation, actor, at, 'INVALID_REASON', `reason must be 1-${MAX_REASON_LENGTH} characters`, { scope });
      }
      trimmedReason = trimmed;
    }

    if (action === 'pause' && current.paused) {
      throw this.reject(action, scopeOrOperation, actor, at, 'ALREADY_PAUSED', `scope ${scope} is already paused`, { scope });
    }
    if (action === 'unpause' && !current.paused) {
      throw this.reject(action, scopeOrOperation, actor, at, 'NOT_PAUSED', `scope ${scope} is not paused`, { scope });
    }

    const updated = frozenState({
      scope,
      paused: action === 'pause',
      updatedAt: at,
      updatedBy: actor,
      transitionCount: current.transitionCount + 1,
    });
    this.states.set(scope, updated);

    const view = this.buildView(scope);
    const event: PauseChangeEvent = Object.freeze({
      type: action === 'pause' ? 'paused' : 'unpaused',
      scope,
      paused: updated.paused,
      effectivePaused: view.paused,
      blockedBy: view.blockedBy,
      actor,
      at,
      ...(trimmedReason !== undefined ? { reason: trimmedReason } : {}),
      transitionCount: updated.transitionCount,
    });

    this.emit({
      name: 'pause_switch.state_changed',
      scope,
      operation: scopeOrOperation,
      action,
      actor,
      at,
      effectivePaused: view.paused,
      blockedBy: view.blockedBy,
      ...(trimmedReason !== undefined ? { note: trimmedReason } : {}),
    });
    try {
      this.onChange?.(event);
    } catch {
      // Observability sinks must never change the outcome of a state change.
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // One bad subscriber must not block the state change or other subscribers.
      }
    }
    return frozenState(updated);
  }

  private reject(
    action: PauseAction,
    scopeOrOperation: string,
    actor: string,
    at: number,
    code: PauseSwitchErrorCode,
    message: string,
    details: Record<string, unknown> = {},
  ): PauseSwitchError {
    this.emit({
      name: 'pause_switch.transition_rejected',
      scope: this.operationScopes.get(scopeOrOperation),
      operation: scopeOrOperation,
      action,
      actor,
      at,
      reason: code,
    });
    return new PauseSwitchError(code, message, details);
  }

  private emit(event: PauseSwitchEvent): void {
    try {
      this.events.emit(event);
    } catch {
      // A broken event sink must not affect pause decisions.
    }
  }

  private resolveScope(scopeOrOperation: string): string {
    if (typeof scopeOrOperation !== 'string') {
      throw new PauseSwitchError('UNKNOWN_SCOPE', 'pause scope or operation must be a string');
    }
    const scope = this.operationScopes.get(scopeOrOperation);
    if (!scope) {
      throw new PauseSwitchError('UNKNOWN_SCOPE', `unknown pause scope or operation ${scopeOrOperation}`, {
        scopeOrOperation,
      });
    }
    return scope;
  }

  private strategy(scope: string): RegisteredStrategy {
    const strategy = this.strategies.get(scope);
    if (!strategy) throw new PauseSwitchError('UNKNOWN_SCOPE', `unknown pause scope ${scope}`, { scope });
    return strategy;
  }

  private effectivePaused(scope: string, path: Set<string>): boolean {
    if (path.has(scope)) {
      throw new PauseSwitchError('INVALID_STRATEGY', `pause dependency cycle at ${scope}`, { scope });
    }
    const state = this.states.get(scope);
    if (!state) throw new PauseSwitchError('UNKNOWN_SCOPE', `unknown pause scope ${scope}`, { scope });
    if (state.paused) return true;
    const strategy = this.strategy(scope);
    if (strategy.blockedBy.length === 0) return false;
    const nextPath = new Set(path);
    nextPath.add(scope);
    for (const blocker of strategy.blockedBy) {
      if (!this.strategies.has(blocker)) {
        throw new PauseSwitchError('INVALID_STRATEGY', `scope ${scope} is blocked by unregistered scope ${blocker}`, {
          scope,
          blocker,
        });
      }
      if (this.effectivePaused(blocker, nextPath)) return true;
    }
    return false;
  }

  private activeBlockers(scope: string): readonly string[] {
    const strategy = this.strategy(scope);
    const blockers: string[] = [];
    for (const blocker of strategy.blockedBy) {
      if (!this.strategies.has(blocker)) {
        throw new PauseSwitchError('INVALID_STRATEGY', `scope ${scope} is blocked by unregistered scope ${blocker}`, {
          scope,
          blocker,
        });
      }
      if (this.effectivePaused(blocker, new Set())) blockers.push(blocker);
    }
    return Object.freeze(blockers);
  }

  private buildView(scope: string): PauseView {
    const strategy = this.strategy(scope);
    const state = this.states.get(scope)!;
    const blockedBy = this.activeBlockers(scope);
    const paused = state.paused || blockedBy.length > 0;
    return Object.freeze({
      scope,
      label: strategy.label,
      displayLabel: paused ? strategy.pausedLabel : strategy.activeLabel,
      status: paused ? ('paused' as const) : ('active' as const),
      paused,
      ownPaused: state.paused,
      blockedBy,
      operations: strategy.operations,
      updatedAt: state.updatedAt,
      updatedBy: state.updatedBy,
      transitionCount: state.transitionCount,
    });
  }

  private assertAcyclic(start: string): void {
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const visit = (scope: string): void => {
      if (visited.has(scope)) return;
      if (visiting.has(scope)) {
        throw new PauseSwitchError('INVALID_STRATEGY', `pause dependency cycle at ${scope}`, { scope });
      }
      visiting.add(scope);
      const strategy = this.strategies.get(scope);
      if (strategy) {
        for (const blocker of strategy.blockedBy) {
          if (blocker === start && scope !== start) {
            throw new PauseSwitchError('INVALID_STRATEGY', `scope ${scope} would create a cycle through ${start}`, {
              scope: start,
              blocker: scope,
            });
          }
          if (this.strategies.has(blocker)) visit(blocker);
        }
      }
      visiting.delete(scope);
      visited.add(scope);
    };
    const root = this.strategies.get(start);
    if (!root) return;
    visiting.add(start);
    for (const blocker of root.blockedBy) {
      if (blocker === start) {
        throw new PauseSwitchError('INVALID_STRATEGY', `strategy ${start} cannot block itself`, { scope: start });
      }
      if (this.strategies.has(blocker)) visit(blocker);
    }
  }
}

export interface CreateLiquidationPauseSwitchOptions extends Omit<PauseSwitchOptions, 'strategies'> {
  /** Extra strategies appended after the global and liquidation defaults. */
  readonly strategies?: readonly PauseStrategy[];
}

/** Pause switch pre-loaded with the global and liquidation strategies. */
export function createLiquidationPauseSwitch(
  options: CreateLiquidationPauseSwitchOptions = {},
): PauseSwitch {
  return new PauseSwitch({
    ...options,
    strategies: [...defaultLiquidationPauseStrategies(), ...(options.strategies ?? [])],
  });
}
