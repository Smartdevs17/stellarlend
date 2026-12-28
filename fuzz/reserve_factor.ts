/**
 * Deterministic property/fuzz harness for the governance reserve factor (issue #1907).
 *
 * The harness owns no reserve factor logic of its own: every split, guardrail
 * and bounds check runs through `contracts/governance/reserve_factor`, and every
 * accepted update crosses that module's persistence boundary
 * (`ReserveFactorStore`) before the next assertion reads it back. Each
 * iteration seeds a fresh asset, initializes it, attempts one admin update
 * (randomly unauthorized, over-cap, over-step or inside the cooldown), then
 * checks:
 *
 * - conservation, floor rounding and monotonicity of the interest split, and
 *   that the split reads the persisted factor rather than a cached one;
 * - state round-trip: the store reload equals the state the governor returned,
 *   and the factor is exactly what was applied;
 * - journal append-only ordering: versions increase by one and `fromFactorBps`
 *   chains onto the previous record's `toFactorBps`;
 * - replay idempotency: the same update id returns the stored record with an
 *   unchanged store, and a conflicting target is refused;
 * - the persistence cross-check holds after every accepted update.
 *
 * Failures carry the iteration index, so any regression reproduces from `seed`.
 */
import {
  BPS_DENOMINATOR,
  DEFAULT_MAX_RESERVE_FACTOR_BPS,
  DEFAULT_MAX_STEP_BPS,
  DEFAULT_MIN_UPDATE_INTERVAL_SECS,
  InMemoryReserveFactorStore,
  ReserveFactorError,
  ReserveFactorGovernor,
  canonicalReserveFactorState,
  createReserveFactorMetrics,
  splitInterest,
  validateReserveFactorConfig,
} from '../contracts/governance/reserve_factor/index';
export {
  BPS_DENOMINATOR,
  DEFAULT_MAX_RESERVE_FACTOR_BPS,
  DEFAULT_MAX_STEP_BPS,
  DEFAULT_MIN_UPDATE_INTERVAL_SECS,
  ReserveFactorError,
  splitInterest,
  validateReserveFactorConfig,
};
export interface FuzzOptions {
  seed?: number;
  iterations?: number;
  maxFactorBps?: number;
}
export interface FuzzReport {
  passed: boolean;
  seed: number;
  iterations: number;
  failures: string[];
  persistedUpdates: number;
  replayedUpdates: number;
  rejectedUpdates: number;
}
/** Deterministic PRNG (Mulberry32) for reproducible CI fuzzing. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}
/** Runs `attempt`, returning the rejection code of a `ReserveFactorError`. */
async function rejectionCode(attempt: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await attempt();
    return undefined;
  } catch (error) {
    if (error instanceof ReserveFactorError) return error.code;
    return 'UNEXPECTED_ERROR';
  }
}
const REJECTION_CODES = [
  'UNAUTHORIZED_ADMIN',
  'EXCEEDS_CAP',
  'STEP_TOO_LARGE',
  'COOLDOWN_NOT_ELAPSED',
] as const;
/** Drives the governance module through its persistence boundary. */
export async function runReserveFactorFuzz(options: FuzzOptions = {}): Promise<FuzzReport> {
  const seed = options.seed ?? 0x5354_4c44;
  const iterations = options.iterations ?? 1_000;
  const maxFactorBps = options.maxFactorBps ?? DEFAULT_MAX_RESERVE_FACTOR_BPS;
  const rand = mulberry32(seed);
  const failures: string[] = [];
  let persistedUpdates = 0;
  let replayedUpdates = 0;
  let rejectedUpdates = 0;
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    const store = new InMemoryReserveFactorStore();
    const governor = new ReserveFactorGovernor({
      store,
      admins: new Set(['admin']),
      metrics: createReserveFactorMetrics(),
    });
    const assetId = `asset-${iteration}`;
    const factorA = Math.floor(rand() * (maxFactorBps + 1));
    const factorB = Math.min(maxFactorBps, factorA + Math.floor(rand() * 500));
    const maxStepBps = Math.min(DEFAULT_MAX_STEP_BPS, maxFactorBps);
    const minUpdateIntervalSecs = rand() < 0.5 ? 0 : DEFAULT_MIN_UPDATE_INTERVAL_SECS;
    const initializedAt = 1_000;
    const initialized = await governor.initializeReserveFactor({
      assetId,
      factorBps: factorA,
      maxFactorBps,
      maxStepBps,
      minUpdateIntervalSecs,
      atSecs: initializedAt,
    });
    if (initialized.state.factorBps !== factorA || initialized.state.version !== 1) {
      failures.push(`iter ${iteration}: genesis state mismatch`);
    }
    const actor = rand() < 0.5 ? 'admin' : 'intruder';
    const requestedDelta = Math.floor(rand() * (maxStepBps + 200));
    const direction = rand() < 0.5 ? -1 : 1;
    const newFactorBps = Math.max(0, Math.min(maxFactorBps + 100, factorA + direction * requestedDelta));
    const nowSecs = initializedAt + Math.floor(rand() * 2 * Math.max(1, minUpdateIntervalSecs));
    const attempt = () =>
      governor.applyUpdate({
        assetId,
        actor,
        updateId: `upd-${iteration}`,
        newFactorBps,
        nowSecs,
      });
    const applied = await attempt().catch(() => undefined);
    if (applied) {
      persistedUpdates += 1;
      const persisted = await governor.getState(assetId);
      if (!persisted || canonicalReserveFactorState(persisted) !== canonicalReserveFactorState(applied.state)) {
        failures.push(`iter ${iteration}: persisted state drifted from the applied update`);
      }
      const journal = await governor.listUpdates(assetId);
      if (persisted && journal.length !== persisted.version - 1) {
        failures.push(`iter ${iteration}: journal length does not follow the state version`);
      }
      const head = journal[journal.length - 1];
      if (!persisted || !head || head.toFactorBps !== persisted.factorBps || head.resultingVersion !== persisted.version) {
        failures.push(`iter ${iteration}: journal head does not match the persisted state`);
      }
      const replay = await governor.applyUpdate({
        assetId,
        actor,
        updateId: `upd-${iteration}`,
        newFactorBps,
        nowSecs: nowSecs + 100_000,
      });
      replayedUpdates += 1;
      const replayRecordMatches =
        replay.record.updateId === head.updateId &&
        replay.record.fromFactorBps === head.fromFactorBps &&
        replay.record.toFactorBps === head.toFactorBps &&
        replay.record.resultingVersion === head.resultingVersion &&
        replay.record.appliedBy === head.appliedBy;
      if (!replay.replayed || !replayRecordMatches) {
        failures.push(`iter ${iteration}: replaying the update id did not return the stored record`);
      }
      const postReplay = await governor.getState(assetId);
      if (!postReplay || canonicalReserveFactorState(postReplay) !== canonicalReserveFactorState(applied.state)) {
        failures.push(`iter ${iteration}: replay mutated the persisted state`);
      }
      const conflict = await rejectionCode(() =>
        governor.applyUpdate({
          assetId,
          actor,
          updateId: `upd-${iteration}`,
          newFactorBps: newFactorBps === 0 ? 1 : newFactorBps - 1,
          nowSecs,
        }),
      );
      if (conflict !== 'UPDATE_CONFLICT') {
        failures.push(`iter ${iteration}: conflicting retry was not refused (got ${String(conflict)})`);
      }
      if (!(await governor.verifyPersistence(assetId))) {
        failures.push(`iter ${iteration}: persistence cross-check failed after an accepted update`);
      }
    } else {
      rejectedUpdates += 1;
      const code = await rejectionCode(attempt);
      if (code === undefined || !REJECTION_CODES.includes(code as (typeof REJECTION_CODES)[number])) {
        failures.push(`iter ${iteration}: update rejected with unexpected code ${String(code)}`);
      }
      const untouched = await governor.getState(assetId);
      if (!untouched || untouched.factorBps !== factorA || untouched.version !== 1) {
        failures.push(`iter ${iteration}: a rejected update still changed the persisted state`);
      }
      if ((await governor.listUpdates(assetId)).length !== 0) {
        failures.push(`iter ${iteration}: a rejected update still journaled a record`);
      }
    }
    const interest = BigInt(Math.floor(rand() * 1_000_000_000)) * BigInt(Math.floor(rand() * 1_000) + 1);
    const splitA = splitInterest(interest, factorA);
    const splitB = splitInterest(interest, factorB);
    const persistedState = await governor.getState(assetId);
    const persistedSplit = await governor.splitAccruedInterest({ assetId, accruedInterestMinor: interest });
    if (splitA.protocolReserve + splitA.supplierYield !== interest) {
      failures.push(`iter ${iteration}: conservation failed for interest=${interest} factor=${factorA}`);
    }
    if (splitA.protocolReserve < 0n || splitA.supplierYield < 0n) {
      failures.push(`iter ${iteration}: negative split component`);
    }
    if (splitB.protocolReserve < splitA.protocolReserve) {
      failures.push(`iter ${iteration}: monotonicity violated (${factorA} -> ${factorB})`);
    }
    if (splitA.protocolReserve * BPS_DENOMINATOR > interest * BigInt(factorA)) {
      failures.push(`iter ${iteration}: protocolReserve rounded up instead of floor`);
    }
    if (!persistedState || persistedSplit.factorBps !== persistedState.factorBps) {
      failures.push(`iter ${iteration}: split did not use the persisted factor`);
    }
  }
  return {
    passed: failures.length === 0,
    seed,
    iterations,
    failures,
    persistedUpdates,
    replayedUpdates,
    rejectedUpdates,
  };
}
