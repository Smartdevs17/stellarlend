import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_RESERVE_FACTOR_BPS,
  DEFAULT_MAX_STEP_BPS,
  DEFAULT_MIN_UPDATE_INTERVAL_SECS,
  InMemoryReserveFactorStore,
  ReserveFactorError,
  ReserveFactorGovernor,
  canonicalReserveFactorState,
  createReserveFactorMetrics,
  planReserveFactorUpdate,
  splitInterest,
  validateReserveFactorConfig,
  type ReserveFactorEvent,
  type ReserveFactorState,
  type ReserveFactorStore,
} from './index';
const INIT_AT = 1_000;
function genesisState(overrides: Partial<ReserveFactorState> = {}): ReserveFactorState {
  return {
    assetId: 'asset-1',
    version: 1,
    factorBps: 1_000,
    maxFactorBps: DEFAULT_MAX_RESERVE_FACTOR_BPS,
    maxStepBps: DEFAULT_MAX_STEP_BPS,
    minUpdateIntervalSecs: DEFAULT_MIN_UPDATE_INTERVAL_SECS,
    lastUpdatedSecs: INIT_AT,
    initializedAtSecs: INIT_AT,
    ...overrides,
  };
}
async function expectErrorCode(promise: Promise<unknown>, code: string) {
  await expect(promise).rejects.toMatchObject({ name: 'ReserveFactorError', code });
}
/** Store wrapper that rewrites one field when the governor reloads state. */
class DriftingStore extends InMemoryReserveFactorStore implements ReserveFactorStore {
  public driftFactorBps: number | undefined;
  async loadState(assetId: string): Promise<ReserveFactorState | undefined> {
    const state = await super.loadState(assetId);
    if (state && this.driftFactorBps !== undefined) {
      return { ...state, factorBps: this.driftFactorBps };
    }
    return state;
  }
}
function makeGovernor(store = new InMemoryReserveFactorStore()) {
  const events: ReserveFactorEvent[] = [];
  const metrics = createReserveFactorMetrics();
  const governor = new ReserveFactorGovernor({
    store,
    admins: new Set(['admin']),
    metrics,
    onEvent: (event) => events.push(event),
  });
  return { governor, events, metrics, store };
}
describe('reserve factor domain core (#1907)', () => {
  it('accepts the default bounds and rejects inconsistent ones', () => {
    expect(() => validateReserveFactorConfig(genesisState())).not.toThrow();
    for (const invalid of [
      genesisState({ factorBps: 6_000 }),
      genesisState({ maxFactorBps: 10_001 }),
      genesisState({ maxStepBps: 5_001 }),
      genesisState({ factorBps: 1.5 }),
      genesisState({ minUpdateIntervalSecs: -1 }),
      genesisState({ lastUpdatedSecs: Number.NaN }),
    ]) {
      expect(() => validateReserveFactorConfig(invalid)).toThrowError(ReserveFactorError);
    }
  });
  it('splits interest with exact conservation, floor rounding and zero cases', () => {
    for (const amount of [0n, 1n, 9n, 10n, 99n, 123_456_789n, 10n ** 18n]) {
      const split = splitInterest(amount, 1_000);
      expect(split.protocolReserve + split.supplierYield).toBe(amount);
      expect(split.protocolReserve).toBeGreaterThanOrEqual(0n);
      expect(split.supplierYield).toBeGreaterThanOrEqual(0n);
      expect(split.protocolReserve * 10_000n).toBeLessThanOrEqual(amount * 1_000n);
    }
    expect(splitInterest(9n, 1_000)).toEqual({ protocolReserve: 0n, supplierYield: 9n });
    expect(splitInterest(10n, 0)).toEqual({ protocolReserve: 0n, supplierYield: 10n });
    expect(() => splitInterest(-1n, 1_000)).toThrowError(ReserveFactorError);
    expect(() => splitInterest(10n, 10_001)).toThrowError(ReserveFactorError);
    expect(() => splitInterest(10n, 1.5)).toThrowError(ReserveFactorError);
  });
  it('plans updates without mutating the input state', () => {
    const state = genesisState();
    const next = planReserveFactorUpdate(state, { isAdmin: true, newFactorBps: 1_800, nowSecs: 4_600 });
    expect(next).toMatchObject({ version: 2, factorBps: 1_800, lastUpdatedSecs: 4_600 });
    expect(state).toEqual(genesisState());
    expect(canonicalReserveFactorState(next)).not.toBe(canonicalReserveFactorState(state));
  });
});
describe('reserve factor persistence boundary (#1907)', () => {
  it('persists the genesis state and re-initializes idempotently', async () => {
    const { governor, metrics } = makeGovernor();
    const first = await governor.initializeReserveFactor({
      assetId: 'asset-1',
      factorBps: 1_000,
      atSecs: INIT_AT,
    });
    expect(first.alreadyInitialized).toBe(false);
    expect(first.state).toMatchObject({ version: 1, factorBps: 1_000 });
    const persisted = await governor.getState('asset-1');
    expect(persisted).toEqual(first.state);
    const second = await governor.initializeReserveFactor({
      assetId: 'asset-1',
      factorBps: 4_000,
      atSecs: 9_999,
    });
    expect(second.alreadyInitialized).toBe(true);
    expect(second.state).toEqual(first.state);
    expect(await governor.listUpdates('asset-1')).toEqual([]);
    expect(metrics.assetsInitialized).toBe(1);
  });
  it('rejects invalid genesis bounds through the boundary', async () => {
    const { governor, metrics, events } = makeGovernor();
    await expectErrorCode(
      governor.initializeReserveFactor({ assetId: 'asset-bad', factorBps: 6_000, atSecs: INIT_AT }),
      'INVALID_BOUNDS',
    );
    expect(await governor.getState('asset-bad')).toBeUndefined();
    expect(metrics.updatesRejected.INVALID_BOUNDS).toBe(1);
    expect(events.at(-1)).toMatchObject({ type: 'reserve_factor.update_rejected', code: 'INVALID_BOUNDS' });
  });
  it('applies admin updates behind the store and journals them append-only', async () => {
    const { governor, metrics, events } = makeGovernor();
    await governor.initializeReserveFactor({ assetId: 'asset-1', factorBps: 1_000, atSecs: INIT_AT });
    const applied = await governor.applyUpdate({
      assetId: 'asset-1',
      actor: 'admin',
      updateId: 'upd-1',
      newFactorBps: 1_800,
      nowSecs: 4_600,
    });
    expect(applied.replayed).toBe(false);
    expect(applied.state).toMatchObject({ version: 2, factorBps: 1_800, lastUpdatedSecs: 4_600 });
    expect(applied.record).toEqual({
      updateId: 'upd-1',
      assetId: 'asset-1',
      fromFactorBps: 1_000,
      toFactorBps: 1_800,
      appliedAtSecs: 4_600,
      appliedBy: 'admin',
      resultingVersion: 2,
    });
    const second = await governor.applyUpdate({
      assetId: 'asset-1',
      actor: 'admin',
      updateId: 'upd-2',
      newFactorBps: 1_200,
      nowSecs: 8_200,
    });
    expect(second.state.version).toBe(3);
    expect(await governor.listUpdates('asset-1')).toEqual([applied.record, second.record]);
    expect(metrics.updatesApplied).toBe(2);
    expect(events.map((event) => event.type)).toEqual([
      'reserve_factor.initialized',
      'reserve_factor.update_applied',
      'reserve_factor.update_applied',
    ]);
    expect(await governor.verifyPersistence('asset-1')).toBe(true);
  });
  it('enforces admin, cap, step and cooldown guardrails through the boundary', async () => {
    const { governor, metrics, events } = makeGovernor();
    await governor.initializeReserveFactor({ assetId: 'asset-1', factorBps: 1_000, atSecs: INIT_AT });
    const attempts = [
      { actor: 'intruder', updateId: 'u1', newFactorBps: 1_500, nowSecs: 5_000, code: 'UNAUTHORIZED_ADMIN' },
      { actor: 'admin', updateId: 'u2', newFactorBps: 5_001, nowSecs: 5_000, code: 'EXCEEDS_CAP' },
      { actor: 'admin', updateId: 'u3', newFactorBps: 2_500, nowSecs: 5_000, code: 'STEP_TOO_LARGE' },
      { actor: 'admin', updateId: 'u4', newFactorBps: 1_500, nowSecs: 2_000, code: 'COOLDOWN_NOT_ELAPSED' },
    ];
    for (const attempt of attempts) {
      await expectErrorCode(
        governor.applyUpdate({
          assetId: 'asset-1',
          actor: attempt.actor,
          updateId: attempt.updateId,
          newFactorBps: attempt.newFactorBps,
          nowSecs: attempt.nowSecs,
        }),
        attempt.code,
      );
    }
    expect(await governor.listUpdates('asset-1')).toEqual([]);
    expect(await governor.getState('asset-1')).toMatchObject({ version: 1, factorBps: 1_000 });
    expect(metrics.updatesApplied).toBe(0);
    expect(metrics.updatesRejected).toEqual({
      UNAUTHORIZED_ADMIN: 1,
      EXCEEDS_CAP: 1,
      STEP_TOO_LARGE: 1,
      COOLDOWN_NOT_ELAPSED: 1,
    });
    expect(events.filter((event) => event.type === 'reserve_factor.update_rejected')).toHaveLength(4);
    await expectErrorCode(
      governor.applyUpdate({ assetId: 'asset-missing', actor: 'admin', updateId: 'u5', newFactorBps: 1_200, nowSecs: 9_000 }),
      'UNKNOWN_ASSET',
    );
  });
  it('replays a journaled update idempotently and refuses conflicting retries', async () => {
    const { governor, metrics } = makeGovernor();
    await governor.initializeReserveFactor({ assetId: 'asset-1', factorBps: 1_000, atSecs: INIT_AT });
    const applied = await governor.applyUpdate({
      assetId: 'asset-1',
      actor: 'admin',
      updateId: 'upd-1',
      newFactorBps: 1_800,
      nowSecs: 4_600,
    });
    const replay = await governor.applyUpdate({
      assetId: 'asset-1',
      actor: 'admin',
      updateId: 'upd-1',
      newFactorBps: 1_800,
      nowSecs: 99_999,
    });
    expect(replay.replayed).toBe(true);
    expect(replay.record).toEqual(applied.record);
    expect(replay.state).toEqual(applied.state);
    expect(await governor.listUpdates('asset-1')).toHaveLength(1);
    expect(metrics.updatesReplayed).toBe(1);
    expect(metrics.updatesApplied).toBe(1);
    await expectErrorCode(
      governor.applyUpdate({
        assetId: 'asset-1',
        actor: 'admin',
        updateId: 'upd-1',
        newFactorBps: 1_200,
        nowSecs: 99_999,
      }),
      'UPDATE_CONFLICT',
    );
    await expectErrorCode(
      governor.applyUpdate({
        assetId: 'asset-other',
        actor: 'admin',
        updateId: 'upd-1',
        newFactorBps: 1_800,
        nowSecs: 99_999,
      }),
      'UPDATE_CONFLICT',
    );
    expect(await governor.getState('asset-1')).toEqual(applied.state);
    expect(await governor.verifyPersistence('asset-1')).toBe(true);
  });
  it('splits accrued interest against the persisted factor, not a cached one', async () => {
    const { governor, metrics, events } = makeGovernor();
    await governor.initializeReserveFactor({ assetId: 'asset-1', factorBps: 1_000, atSecs: INIT_AT });
    const before = await governor.splitAccruedInterest({ assetId: 'asset-1', accruedInterestMinor: 10_000n });
    expect(before).toMatchObject({ protocolReserve: 1_000n, supplierYield: 9_000n, factorBps: 1_000, version: 1 });
    await governor.applyUpdate({
      assetId: 'asset-1',
      actor: 'admin',
      updateId: 'upd-1',
      newFactorBps: 2_000,
      nowSecs: 4_600,
    });
    const after = await governor.splitAccruedInterest({ assetId: 'asset-1', accruedInterestMinor: 10_000n });
    expect(after).toMatchObject({ protocolReserve: 2_000n, supplierYield: 8_000n, factorBps: 2_000, version: 2 });
    await expectErrorCode(
      governor.splitAccruedInterest({ assetId: 'asset-missing', accruedInterestMinor: 10n }),
      'UNKNOWN_ASSET',
    );
    await expectErrorCode(
      governor.splitAccruedInterest({ assetId: 'asset-1', accruedInterestMinor: -1n }),
      'NEGATIVE_INTEREST',
    );
    expect(metrics.splitsComputed).toBe(2);
    expect(events.filter((event) => event.type === 'reserve_factor.split')).toHaveLength(2);
  });
  it('detects a drifted store through the persistence cross-check', async () => {
    const store = new DriftingStore();
    const { governor, metrics } = makeGovernor(store);
    await governor.initializeReserveFactor({ assetId: 'asset-1', factorBps: 1_000, atSecs: INIT_AT });
    await governor.applyUpdate({
      assetId: 'asset-1',
      actor: 'admin',
      updateId: 'upd-1',
      newFactorBps: 1_800,
      nowSecs: 4_600,
    });
    expect(await governor.verifyPersistence('asset-1')).toBe(true);
    store.driftFactorBps = 1_111;
    expect(await governor.verifyPersistence('asset-1')).toBe(false);
    expect(await governor.splitAccruedInterest({ assetId: 'asset-1', accruedInterestMinor: 10_000n })).toMatchObject({
      protocolReserve: 1_111n,
    });
    expect(metrics.persistenceMismatches).toBe(1);
    expect(await governor.verifyPersistence('asset-missing')).toBe(false);
    expect(metrics.persistenceMismatches).toBe(2);
  });
});
