/**
 * Governance-owned reserve factor with a persistence boundary (issue #1907).
 *
 * The reserve factor used to live as a bare in-memory config under
 * `contracts/admin/reserve_factor`, with the TypeScript fuzz harness duplicating
 * the split, guardrail and bounds logic. Both copies are gone: this module is
 * now the single home of the concept.
 *
 * - The domain core stays pure and deterministic:
 *   `validateReserveFactorConfig`, `splitInterest` (exact integer conservation,
 *   floored protocol share) and `planReserveFactorUpdate` (admin, cap, max step
 *   and cooldown guardrails). Nothing mutates in place; planning returns the
 *   next state.
 * - Everything that survives a process restart crosses one persistence
 *   boundary: `ReserveFactorStore`. `ReserveFactorGovernor` loads the persisted
 *   state before it decides, writes the new state and one append-only journal
 *   record per accepted update, and reloads from the store for every interest
 *   split, so callers can never route a split through a stale factor.
 * - Updates are idempotent at the boundary: replaying an `updateId` returns the
 *   stored record and state unchanged; the same id with a different target is a
 *   conflict, never a silent overwrite.
 * - Every outcome emits one `reserve_factor.*` event and updates
 *   `ReserveFactorMetrics`.
 *
 * The Rust mirror of this module lives in
 * `contracts/governance/reserve_factor/src/lib.rs`; the property/fuzz harness
 * in `fuzz/reserve_factor.ts` drives this module through the boundary.
 */
export const BPS_DENOMINATOR = 10_000n;
export const DEFAULT_MAX_RESERVE_FACTOR_BPS = 5_000;
export const DEFAULT_MAX_STEP_BPS = 1_000;
export const DEFAULT_MIN_UPDATE_INTERVAL_SECS = 3_600;
export type ReserveFactorErrorCode =
  | 'UNAUTHORIZED_ADMIN'
  | 'INVALID_BOUNDS'
  | 'EXCEEDS_CAP'
  | 'STEP_TOO_LARGE'
  | 'COOLDOWN_NOT_ELAPSED'
  | 'NEGATIVE_INTEREST'
  | 'UNKNOWN_ASSET'
  | 'DUPLICATE_UPDATE_ID'
  | 'UPDATE_CONFLICT';
export class ReserveFactorError extends Error {
  public readonly code: ReserveFactorErrorCode;
  constructor(code: ReserveFactorErrorCode, message: string) {
    super(message);
    this.name = 'ReserveFactorError';
    this.code = code;
  }
}
/** Guardrail bounds shared by the pure planner and the persisted state. */
export interface ReserveFactorBounds {
  factorBps: number;
  maxFactorBps: number;
  maxStepBps: number;
  minUpdateIntervalSecs: number;
  lastUpdatedSecs: number;
}
/** Persisted, versioned state of one asset's reserve factor. */
export interface ReserveFactorState extends ReserveFactorBounds {
  assetId: string;
  /** 1 at genesis, +1 per applied update. */
  version: number;
  initializedAtSecs: number;
}
/** One append-only journal record per accepted update. */
export interface ReserveFactorUpdateRecord {
  updateId: string;
  assetId: string;
  fromFactorBps: number;
  toFactorBps: number;
  appliedAtSecs: number;
  appliedBy: string;
  /** State version the update produced. */
  resultingVersion: number;
}
/** Canonical persisted form: fixed field order, so reloads compare exactly. */
export function canonicalReserveFactorState(state: ReserveFactorState): string {
  return JSON.stringify(state, [
    'assetId', 'version', 'factorBps', 'maxFactorBps', 'maxStepBps',
    'minUpdateIntervalSecs', 'lastUpdatedSecs', 'initializedAtSecs',
  ]);
}
function requireSafeInteger(value: unknown, field: string, minimum: number, maximum?: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || (maximum !== undefined && value > maximum)) {
    throw new ReserveFactorError('INVALID_BOUNDS', `${field} must be an integer >= ${minimum}${maximum === undefined ? '' : ` and <= ${maximum}`}`);
  }
  return value;
}
/** Validates reserve factor bounds; used by CI gates and by the planner. */
export function validateReserveFactorConfig(config: ReserveFactorBounds): void {
  requireSafeInteger(config?.factorBps, 'factorBps', 0, Number(BPS_DENOMINATOR));
  requireSafeInteger(config?.maxFactorBps, 'maxFactorBps', 0, Number(BPS_DENOMINATOR));
  requireSafeInteger(config?.maxStepBps, 'maxStepBps', 0);
  requireSafeInteger(config?.minUpdateIntervalSecs, 'minUpdateIntervalSecs', 0);
  requireSafeInteger(config?.lastUpdatedSecs, 'lastUpdatedSecs', 0);
  if (config.factorBps > config.maxFactorBps) {
    throw new ReserveFactorError('INVALID_BOUNDS', 'factorBps must not exceed maxFactorBps');
  }
  if (config.maxFactorBps > 0 && config.maxStepBps > config.maxFactorBps) {
    throw new ReserveFactorError('INVALID_BOUNDS', 'maxStepBps must not exceed maxFactorBps');
  }
}
/** Exact integer split of accrued interest: floored protocol share, conserved total. */
export function splitInterest(accruedInterest: bigint, factorBps: number): {
  protocolReserve: bigint;
  supplierYield: bigint;
} {
  if (accruedInterest < 0n) {
    throw new ReserveFactorError('NEGATIVE_INTEREST', 'Accrued interest cannot be negative');
  }
  if (!Number.isInteger(factorBps) || factorBps < 0 || factorBps > Number(BPS_DENOMINATOR)) {
    throw new ReserveFactorError('INVALID_BOUNDS', 'factorBps must be an integer in 0..=10000');
  }
  if (accruedInterest === 0n || factorBps === 0) {
    return { protocolReserve: 0n, supplierYield: accruedInterest };
  }
  const protocolReserve = (accruedInterest * BigInt(factorBps)) / BPS_DENOMINATOR;
  return { protocolReserve, supplierYield: accruedInterest - protocolReserve };
}
export interface ReserveFactorUpdateRequest {
  isAdmin: boolean;
  newFactorBps: number;
  nowSecs: number;
}
/** Pure planner: returns the next state, never mutates the given one. */
export function planReserveFactorUpdate(
  state: ReserveFactorState,
  request: ReserveFactorUpdateRequest,
): ReserveFactorState {
  validateReserveFactorConfig(state);
  if (!Number.isInteger(request.nowSecs) || request.nowSecs < 0) {
    throw new ReserveFactorError('INVALID_BOUNDS', 'nowSecs must be a non-negative integer');
  }
  if (!request.isAdmin) {
    throw new ReserveFactorError('UNAUTHORIZED_ADMIN', 'Admin authorization required');
  }
  if (!Number.isInteger(request.newFactorBps) || request.newFactorBps < 0 || request.newFactorBps > state.maxFactorBps) {
    throw new ReserveFactorError(
      'EXCEEDS_CAP',
      `Requested reserve factor ${request.newFactorBps} exceeds cap ${state.maxFactorBps}`,
    );
  }
  const delta = Math.abs(state.factorBps - request.newFactorBps);
  if (state.maxStepBps > 0 && delta > state.maxStepBps) {
    throw new ReserveFactorError('STEP_TOO_LARGE', `Delta ${delta} exceeds max step ${state.maxStepBps}`);
  }
  const elapsed = Math.max(0, request.nowSecs - state.lastUpdatedSecs);
  if (elapsed < state.minUpdateIntervalSecs) {
    throw new ReserveFactorError(
      'COOLDOWN_NOT_ELAPSED',
      `Cooldown active (${state.minUpdateIntervalSecs - elapsed}s remaining)`,
    );
  }
  if (!Number.isInteger(request.nowSecs) || request.nowSecs < 0) {
    throw new ReserveFactorError('INVALID_BOUNDS', 'nowSecs must be a non-negative integer');
  }
  return {
    ...state,
    version: state.version + 1,
    factorBps: request.newFactorBps,
    lastUpdatedSecs: request.nowSecs,
  };
}
// ---------------------------------------------------------------------------
// Persistence boundary
// ---------------------------------------------------------------------------
/** Everything that survives a restart crosses this interface. */
export interface ReserveFactorStore {
  loadState(assetId: string): Promise<ReserveFactorState | undefined>;
  saveState(state: ReserveFactorState): Promise<void>;
  findUpdate(updateId: string): Promise<ReserveFactorUpdateRecord | undefined>;
  listUpdates(assetId: string): Promise<ReserveFactorUpdateRecord[]>;
  appendUpdate(record: ReserveFactorUpdateRecord): Promise<void>;
}
export class InMemoryReserveFactorStore implements ReserveFactorStore {
  private readonly states = new Map<string, ReserveFactorState>();
  private readonly records = new Map<string, ReserveFactorUpdateRecord>();
  async loadState(assetId: string): Promise<ReserveFactorState | undefined> {
    const state = this.states.get(assetId);
    return state ? { ...state } : undefined;
  }
  async saveState(state: ReserveFactorState): Promise<void> {
    this.states.set(state.assetId, { ...state });
  }
  async findUpdate(updateId: string): Promise<ReserveFactorUpdateRecord | undefined> {
    const record = this.records.get(updateId);
    return record ? { ...record } : undefined;
  }
  async listUpdates(assetId: string): Promise<ReserveFactorUpdateRecord[]> {
    return [...this.records.values()]
      .filter((record) => record.assetId === assetId)
      .map((record) => ({ ...record }));
  }
  async appendUpdate(record: ReserveFactorUpdateRecord): Promise<void> {
    if (this.records.has(record.updateId)) {
      throw new ReserveFactorError('DUPLICATE_UPDATE_ID', `update ${record.updateId} is already journaled`);
    }
    this.records.set(record.updateId, { ...record });
  }
}
// ---------------------------------------------------------------------------
// Observability
// ---------------------------------------------------------------------------
export type ReserveFactorEvent =
  | { type: 'reserve_factor.initialized'; assetId: string; version: number }
  | {
      type: 'reserve_factor.update_applied';
      assetId: string;
      updateId: string;
      fromFactorBps: number;
      toFactorBps: number;
      version: number;
      replayed: boolean;
    }
  | { type: 'reserve_factor.update_rejected'; assetId?: string; updateId?: string; code: ReserveFactorErrorCode }
  | { type: 'reserve_factor.split'; assetId: string; factorBps: number; protocolReserveMinor: string }
  | { type: 'reserve_factor.persistence_mismatch'; assetId: string };
export type ReserveFactorEventSink = (event: ReserveFactorEvent) => void;
export interface ReserveFactorMetrics {
  assetsInitialized: number;
  updatesApplied: number;
  updatesReplayed: number;
  updatesRejected: Partial<Record<ReserveFactorErrorCode, number>>;
  splitsComputed: number;
  persistenceMismatches: number;
}
export function createReserveFactorMetrics(): ReserveFactorMetrics {
  return {
    assetsInitialized: 0,
    updatesApplied: 0,
    updatesReplayed: 0,
    updatesRejected: {},
    splitsComputed: 0,
    persistenceMismatches: 0,
  };
}
// ---------------------------------------------------------------------------
// Governor
// ---------------------------------------------------------------------------
export interface ReserveFactorInitializeInput {
  assetId: string;
  factorBps: number;
  maxFactorBps?: number;
  maxStepBps?: number;
  minUpdateIntervalSecs?: number;
  atSecs: number;
}
export interface ReserveFactorApplyUpdateInput {
  assetId: string;
  actor: string;
  updateId: string;
  newFactorBps: number;
  nowSecs: number;
}
export interface ReserveFactorSplitInput {
  assetId: string;
  accruedInterestMinor: bigint;
}
export interface ReserveFactorGovernorOptions {
  store: ReserveFactorStore;
  /** Actors allowed to move the reserve factor; defaults to `admin`. */
  admins?: ReadonlySet<string>;
  metrics?: ReserveFactorMetrics;
  onEvent?: ReserveFactorEventSink;
}
export interface AppliedReserveFactorUpdate {
  state: ReserveFactorState;
  record: ReserveFactorUpdateRecord;
  replayed: boolean;
}
const DEFAULT_ADMINS = new Set(['admin']);
function emit(sink: ReserveFactorEventSink | undefined, event: ReserveFactorEvent): void {
  try {
    sink?.(event);
  } catch {
    // Observability must never break a reserve factor decision.
  }
}
export class ReserveFactorGovernor {
  private readonly store: ReserveFactorStore;
  private readonly admins: ReadonlySet<string>;
  private readonly metrics?: ReserveFactorMetrics;
  private readonly onEvent?: ReserveFactorEventSink;
  constructor(options: ReserveFactorGovernorOptions) {
    this.store = options.store;
    this.admins = options.admins ?? DEFAULT_ADMINS;
    this.metrics = options.metrics;
    this.onEvent = options.onEvent;
  }
  private reject(assetId: string | undefined, updateId: string | undefined, error: ReserveFactorError): never {
    if (this.metrics) {
      this.metrics.updatesRejected[error.code] = (this.metrics.updatesRejected[error.code] ?? 0) + 1;
    }
    emit(this.onEvent, { type: 'reserve_factor.update_rejected', assetId, updateId, code: error.code });
    throw error;
  }
  /** Idempotent genesis write: re-initializing returns the persisted state. */
  async initializeReserveFactor(input: ReserveFactorInitializeInput): Promise<{
    state: ReserveFactorState;
    alreadyInitialized: boolean;
  }> {
    const existing = await this.store.loadState(input.assetId);
    if (existing) return { state: existing, alreadyInitialized: true };
    const maxFactorBps = input.maxFactorBps ?? DEFAULT_MAX_RESERVE_FACTOR_BPS;
    const maxStepBps = input.maxStepBps ?? DEFAULT_MAX_STEP_BPS;
    const minUpdateIntervalSecs = input.minUpdateIntervalSecs ?? DEFAULT_MIN_UPDATE_INTERVAL_SECS;
    const state: ReserveFactorState = {
      assetId: input.assetId,
      version: 1,
      factorBps: input.factorBps,
      maxFactorBps,
      maxStepBps,
      minUpdateIntervalSecs,
      lastUpdatedSecs: input.atSecs,
      initializedAtSecs: input.atSecs,
    };
    try {
      validateReserveFactorConfig(state);
    } catch (error) {
      if (error instanceof ReserveFactorError) {
        this.reject(input.assetId, undefined, error);
      }
      throw error;
    }
    await this.store.saveState(state);
    if (this.metrics) this.metrics.assetsInitialized += 1;
    emit(this.onEvent, { type: 'reserve_factor.initialized', assetId: state.assetId, version: state.version });
    return { state, alreadyInitialized: false };
  }
  /** Applies one admin update through the persistence boundary, idempotently. */
  async applyUpdate(input: ReserveFactorApplyUpdateInput): Promise<AppliedReserveFactorUpdate> {
    const journaled = await this.store.findUpdate(input.updateId);
    if (journaled) {
      if (
        journaled.assetId !== input.assetId ||
        journaled.toFactorBps !== input.newFactorBps ||
        journaled.appliedBy !== input.actor
      ) {
        this.reject(
          input.assetId,
          input.updateId,
          new ReserveFactorError(
            'UPDATE_CONFLICT',
            `update ${input.updateId} was already journaled with a different target`,
          ),
        );
      }
      const state = await this.store.loadState(input.assetId);
      if (!state) {
        this.reject(
          input.assetId,
          input.updateId,
          new ReserveFactorError('UNKNOWN_ASSET', `reserve factor state for ${input.assetId} is missing`),
        );
      }
      if (this.metrics) this.metrics.updatesReplayed += 1;
      emit(this.onEvent, {
        type: 'reserve_factor.update_applied',
        assetId: state.assetId,
        updateId: journaled.updateId,
        fromFactorBps: journaled.fromFactorBps,
        toFactorBps: journaled.toFactorBps,
        version: state.version,
        replayed: true,
      });
      return { state, record: journaled, replayed: true };
    }
    const state = await this.store.loadState(input.assetId);
    if (!state) {
      this.reject(
        input.assetId,
        input.updateId,
        new ReserveFactorError('UNKNOWN_ASSET', `reserve factor state for ${input.assetId} is missing`),
      );
    }
    let next: ReserveFactorState;
    try {
      next = planReserveFactorUpdate(state, {
        isAdmin: this.admins.has(input.actor),
        newFactorBps: input.newFactorBps,
        nowSecs: input.nowSecs,
      });
    } catch (error) {
      if (error instanceof ReserveFactorError) this.reject(input.assetId, input.updateId, error);
      throw error;
    }
    const record: ReserveFactorUpdateRecord = {
      updateId: input.updateId,
      assetId: input.assetId,
      fromFactorBps: state.factorBps,
      toFactorBps: input.newFactorBps,
      appliedAtSecs: input.nowSecs,
      appliedBy: input.actor,
      resultingVersion: next.version,
    };
    await this.store.appendUpdate(record);
    await this.store.saveState(next);
    if (this.metrics) this.metrics.updatesApplied += 1;
    emit(this.onEvent, {
      type: 'reserve_factor.update_applied',
      assetId: next.assetId,
      updateId: record.updateId,
      fromFactorBps: record.fromFactorBps,
      toFactorBps: record.toFactorBps,
      version: next.version,
      replayed: false,
    });
    return { state: next, record, replayed: false };
  }
  /** Splits interest against the persisted factor, never a cached one. */
  async splitAccruedInterest(input: ReserveFactorSplitInput): Promise<{
    protocolReserve: bigint;
    supplierYield: bigint;
    factorBps: number;
    version: number;
  }> {
    const state = await this.store.loadState(input.assetId);
    if (!state) {
      this.reject(
        input.assetId,
        undefined,
        new ReserveFactorError('UNKNOWN_ASSET', `reserve factor state for ${input.assetId} is missing`),
      );
    }
    const split = splitInterest(input.accruedInterestMinor, state.factorBps);
    if (this.metrics) this.metrics.splitsComputed += 1;
    emit(this.onEvent, {
      type: 'reserve_factor.split',
      assetId: state.assetId,
      factorBps: state.factorBps,
      protocolReserveMinor: split.protocolReserve.toString(),
    });
    return { ...split, factorBps: state.factorBps, version: state.version };
  }
  async getState(assetId: string): Promise<ReserveFactorState | undefined> {
    return this.store.loadState(assetId);
  }
  async listUpdates(assetId: string): Promise<ReserveFactorUpdateRecord[]> {
    return this.store.listUpdates(assetId);
  }
  /**
   * Cross-check the persisted state against the journal: versions line up, each
   * record starts where the previous one landed, and the head matches the
   * stored factor. A store that drifted out of sync reports false.
   */
  async verifyPersistence(assetId: string): Promise<boolean> {
    const mismatch = (): false => {
      if (this.metrics) this.metrics.persistenceMismatches += 1;
      emit(this.onEvent, { type: 'reserve_factor.persistence_mismatch', assetId });
      return false;
    };
    const state = await this.store.loadState(assetId);
    if (!state) return mismatch();
    const journal = await this.store.listUpdates(assetId);
    if (journal.length !== state.version - 1) return mismatch();
    let previousTo: number | undefined;
    let expectedVersion = state.version - journal.length + 1;
    for (const record of journal) {
      if (record.assetId !== assetId) return mismatch();
      if (record.resultingVersion !== expectedVersion) return mismatch();
      if (previousTo !== undefined && record.fromFactorBps !== previousTo) return mismatch();
      previousTo = record.toFactorBps;
      expectedVersion += 1;
    }
    if (previousTo !== undefined && previousTo !== state.factorBps) return mismatch();
    const canonical = canonicalReserveFactorState(state);
    const reloaded = await this.store.loadState(assetId);
    if (!reloaded || canonicalReserveFactorState(reloaded) !== canonical) return mismatch();
    return true;
  }
}
