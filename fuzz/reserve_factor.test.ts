import { describe, expect, it } from 'vitest';
import {
  InMemoryReserveFactorStore,
  ReserveFactorError,
  ReserveFactorGovernor,
  createReserveFactorMetrics,
  splitInterest,
  validateReserveFactorConfig,
  type ReserveFactorEvent,
  type ReserveFactorState,
  type ReserveFactorStore,
} from '../contracts/governance/reserve_factor/index';
import {
  DEFAULT_MAX_RESERVE_FACTOR_BPS,
  DEFAULT_MAX_STEP_BPS,
  DEFAULT_MIN_UPDATE_INTERVAL_SECS,
  runReserveFactorFuzz,
} from './reserve_factor';
const INIT_AT = 1_000;
/** Store wrapper that rewrites the factor when the governor reloads state. */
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
describe('reserve factor fuzz & CI validation (#1907)', () => {
  it('passes the deterministic 1,000-iteration sweep across the persistence boundary', async () => {
    const report = await runReserveFactorFuzz({ seed: 42, iterations: 1_000 });
    expect(report.passed).toBe(true);
    expect(report.failures).toEqual([]);
    expect(report.iterations).toBe(1_000);
    expect(report.persistedUpdates).toBeGreaterThan(0);
    expect(report.replayedUpdates).toBe(report.persistedUpdates);
    expect(report.rejectedUpdates).toBeGreaterThan(0);
    expect(report.persistedUpdates + report.rejectedUpdates).toBe(report.iterations);
  });
  it('reproduces identically from the same seed', async () => {
    const first = await runReserveFactorFuzz({ seed: 7, iterations: 200 });
    const second = await runReserveFactorFuzz({ seed: 7, iterations: 200 });
    expect(second).toEqual(first);
  });
  it('keeps guardrails and split semantics pinned at the boundary', async () => {
    const store = new InMemoryReserveFactorStore();
    const events: ReserveFactorEvent[] = [];
    const metrics = createReserveFactorMetrics();
    const governor = new ReserveFactorGovernor({
      store,
      admins: new Set(['admin']),
      metrics,
      onEvent: (event) => events.push(event),
    });
    expect(() =>
      validateReserveFactorConfig(genesisState({ factorBps: DEFAULT_MAX_RESERVE_FACTOR_BPS + 1 })),
    ).toThrowError(ReserveFactorError);
    expect(() => splitInterest(-1n, 1_000)).toThrowError(ReserveFactorError);
    await governor.initializeReserveFactor({ assetId: 'asset-1', factorBps: 1_000, atSecs: INIT_AT });
    await expectErrorCode(
      governor.applyUpdate({ assetId: 'asset-1', actor: 'intruder', updateId: 'u1', newFactorBps: 1_500, nowSecs: 5_000 }),
      'UNAUTHORIZED_ADMIN',
    );
    await expectErrorCode(
      governor.applyUpdate({ assetId: 'asset-1', actor: 'admin', updateId: 'u2', newFactorBps: DEFAULT_MAX_RESERVE_FACTOR_BPS + 1, nowSecs: 5_000 }),
      'EXCEEDS_CAP',
    );
    await expectErrorCode(
      governor.applyUpdate({ assetId: 'asset-1', actor: 'admin', updateId: 'u3', newFactorBps: 2_500, nowSecs: 5_000 }),
      'STEP_TOO_LARGE',
    );
    await expectErrorCode(
      governor.applyUpdate({ assetId: 'asset-1', actor: 'admin', updateId: 'u4', newFactorBps: 1_500, nowSecs: 2_000 }),
      'COOLDOWN_NOT_ELAPSED',
    );
    await expectErrorCode(
      governor.applyUpdate({ assetId: 'asset-missing', actor: 'admin', updateId: 'u5', newFactorBps: 1_200, nowSecs: 9_000 }),
      'UNKNOWN_ASSET',
    );
    const applied = await governor.applyUpdate({
      assetId: 'asset-1',
      actor: 'admin',
      updateId: 'u6',
      newFactorBps: 1_800,
      nowSecs: 4_600,
    });
    expect(applied.state).toMatchObject({ version: 2, factorBps: 1_800 });
    const replay = await governor.applyUpdate({
      assetId: 'asset-1',
      actor: 'admin',
      updateId: 'u6',
      newFactorBps: 1_800,
      nowSecs: 99_999,
    });
    expect(replay.replayed).toBe(true);
    expect(replay.state).toEqual(applied.state);
    expect(await governor.listUpdates('asset-1')).toHaveLength(1);
    expect(metrics.updatesApplied).toBe(1);
    expect(metrics.updatesReplayed).toBe(1);
    expect(metrics.updatesRejected).toEqual({
      UNAUTHORIZED_ADMIN: 1,
      EXCEEDS_CAP: 1,
      STEP_TOO_LARGE: 1,
      COOLDOWN_NOT_ELAPSED: 1,
      UNKNOWN_ASSET: 1,
    });
    expect(await governor.verifyPersistence('asset-1')).toBe(true);
    const split = await governor.splitAccruedInterest({ assetId: 'asset-1', accruedInterestMinor: 10_000n });
    expect(split).toMatchObject({ protocolReserve: 1_800n, supplierYield: 8_200n, factorBps: 1_800 });
    expect(events.filter((event) => event.type === 'reserve_factor.update_applied')).toHaveLength(2);
  });
  it('flags a drifted store through the persistence cross-check', async () => {
    const store = new DriftingStore();
    const metrics = createReserveFactorMetrics();
    const governor = new ReserveFactorGovernor({ store, admins: new Set(['admin']), metrics });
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
    expect(metrics.persistenceMismatches).toBe(1);
  });
});
