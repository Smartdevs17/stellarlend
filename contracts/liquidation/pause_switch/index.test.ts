import { describe, expect, it, vi } from 'vitest';
import {
  GLOBAL_PAUSE_SCOPE,
  LIQUIDATION_PAUSE_SCOPE,
  PauseSwitch,
  PauseSwitchError,
  createLiquidationPauseSwitch,
  createPauseSwitchEvents,
  defaultLiquidationPauseStrategies,
  type PauseChangeEvent,
  type PauseStrategy,
} from './index';

function setup() {
  const lines: string[] = [];
  const events = createPauseSwitchEvents((line) => lines.push(line));
  const changeEvents: PauseChangeEvent[] = [];
  const pauseSwitch = createLiquidationPauseSwitch({
    authorizedActors: ['admin-1'],
    nowSeconds: () => 100,
    events,
    onChange: (event) => changeEvents.push(event),
  });
  return { pauseSwitch, events, changeEvents, lines };
}

function expectCode(action: () => unknown, code: PauseSwitchError['code']): void {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(PauseSwitchError);
    expect((error as PauseSwitchError).code).toBe(code);
    return;
  }
  throw new Error(`expected PauseSwitchError(${code})`);
}

describe('strategy-driven pause switch (#1908)', () => {
  it('registers the default liquidation strategies and dispatches operations to their scope', () => {
    const { pauseSwitch } = setup();
    expect(pauseSwitch.listScopes()).toEqual([GLOBAL_PAUSE_SCOPE, LIQUIDATION_PAUSE_SCOPE]);
    expect(pauseSwitch.scopeFor('liquidate')).toBe(LIQUIDATION_PAUSE_SCOPE);
    expect(pauseSwitch.scopeFor('liquidation')).toBe(LIQUIDATION_PAUSE_SCOPE);
    expect(pauseSwitch.scopeFor('global')).toBe(GLOBAL_PAUSE_SCOPE);
    expect(pauseSwitch.isPaused('seize')).toBe(false);
    expect(pauseSwitch.getView('liquidate')).toMatchObject({
      scope: 'liquidation',
      label: 'Liquidations',
      displayLabel: 'Liquidations active',
      status: 'active',
      paused: false,
      ownPaused: false,
      blockedBy: [],
      operations: ['liquidation', 'liquidate', 'seize', 'bad_debt'],
      transitionCount: 0,
    });

    const state = pauseSwitch.pause('liquidate', 'admin-1', 110, 'price feed incident');
    expect(state).toEqual({
      scope: 'liquidation',
      paused: true,
      updatedAt: 110,
      updatedBy: 'admin-1',
      transitionCount: 1,
    });
    expect(pauseSwitch.getState('seize')).toEqual(state);
    expect(pauseSwitch.isPaused('bad_debt')).toBe(true);
    expect(pauseSwitch.getView('liquidation')).toMatchObject({
      status: 'paused',
      displayLabel: 'Liquidations paused',
      paused: true,
      ownPaused: true,
    });
    expect(() => pauseSwitch.ensureActive('liquidate')).toThrow(/paused/);

    const resumed = pauseSwitch.unpause('seize', 'admin-1', 120);
    expect(resumed).toMatchObject({ scope: 'liquidation', paused: false, transitionCount: 2 });
    expect(pauseSwitch.isPaused('liquidate')).toBe(false);
    expect(() => pauseSwitch.ensureActive('liquidate')).not.toThrow();
  });

  it('cascades a global pause to dependent scopes and preserves direct state', () => {
    const { pauseSwitch, events, changeEvents } = setup();
    pauseSwitch.pause('global', 'admin-1', 100);

    const blocked = pauseSwitch.getView('liquidate');
    expect(blocked).toMatchObject({
      scope: 'liquidation',
      status: 'paused',
      paused: true,
      ownPaused: false,
      blockedBy: ['global'],
    });
    expect(pauseSwitch.isPaused('liquidation')).toBe(true);
    expect(pauseSwitch.isPaused('global')).toBe(true);
    expectCode(() => pauseSwitch.ensureActive('liquidate'), 'OPERATION_PAUSED');
    expect(() => pauseSwitch.ensureActive('liquidate')).toThrow(PauseSwitchError);

    // The child switch can still be set while the global pause is active.
    pauseSwitch.pause('liquidation', 'admin-1', 110);
    expect(pauseSwitch.getView('liquidation')).toMatchObject({ ownPaused: true, paused: true, blockedBy: ['global'] });

    pauseSwitch.unpause('global', 'admin-1', 120);
    expect(pauseSwitch.getView('liquidation')).toMatchObject({
      ownPaused: true,
      paused: true,
      blockedBy: [],
      transitionCount: 1,
    });
    pauseSwitch.unpause('liquidation', 'admin-1', 130);
    expect(pauseSwitch.getView('liquidation')).toMatchObject({ ownPaused: false, paused: false, status: 'active' });

    expect(changeEvents).toHaveLength(4);
    expect(changeEvents[0]).toMatchObject({ type: 'paused', scope: 'global', effectivePaused: true });
    expect(changeEvents[1]).toMatchObject({
      type: 'paused',
      scope: 'liquidation',
      paused: true,
      effectivePaused: true,
      blockedBy: ['global'],
    });
    expect(changeEvents[2]).toMatchObject({ type: 'unpaused', scope: 'global', effectivePaused: false });
    expect(changeEvents[3]).toMatchObject({ type: 'unpaused', scope: 'liquidation', effectivePaused: false });
    expect(events.snapshot()).toMatchObject({
      'pause_switch.state_changed': 4,
      'pause_switch.operation_blocked': 2,
    });
  });

  it('refuses duplicate transitions, unauthorised callers, invalid times and invalid reasons', () => {
    const { pauseSwitch, events, changeEvents } = setup();
    expectCode(() => pauseSwitch.unpause('liquidation', 'admin-1', 100), 'NOT_PAUSED');
    pauseSwitch.pause('liquidation', 'admin-1', 100);
    expectCode(() => pauseSwitch.pause('liquidation', 'admin-1', 101), 'ALREADY_PAUSED');

    expectCode(() => pauseSwitch.pause('oracle', 'admin-1', 101), 'UNKNOWN_SCOPE');
    expectCode(() => pauseSwitch.unpause('oracle', 'admin-1', 101), 'UNKNOWN_SCOPE');
    expectCode(() => pauseSwitch.isPaused('oracle'), 'UNKNOWN_SCOPE');
    expectCode(() => pauseSwitch.pause('global', 'outsider', 101), 'UNAUTHORIZED');
    expectCode(() => pauseSwitch.pause('global', '', 101), 'UNAUTHORIZED');
    expectCode(() => pauseSwitch.pause('global', 'admin-1', -1), 'INVALID_STATE');
    expectCode(() => pauseSwitch.pause('global', 'admin-1', 1.5), 'INVALID_STATE');
    expectCode(() => pauseSwitch.unpause('liquidation', 'admin-1', 99), 'INVALID_STATE');
    expectCode(() => pauseSwitch.pause('global', 'admin-1', 101, '   '), 'INVALID_REASON');
    expectCode(() => pauseSwitch.pause('global', 'admin-1', 101, 'x'.repeat(501)), 'INVALID_REASON');
    expectCode(() => pauseSwitch.pause('global', 'admin-1', 101, 42 as unknown as string), 'INVALID_REASON');

    expect(pauseSwitch.getState('liquidation')).toMatchObject({ paused: true, transitionCount: 1 });
    expect(pauseSwitch.getState('global')).toMatchObject({ paused: false, transitionCount: 0 });
    expect(changeEvents).toHaveLength(1);
    expect(events.snapshot()['pause_switch.state_changed']).toBe(1);
    expect(events.snapshot()['pause_switch.transition_rejected.ALREADY_PAUSED']).toBe(1);
    expect(events.snapshot()['pause_switch.transition_rejected.UNAUTHORIZED']).toBe(2);
    expect(events.snapshot()['pause_switch.transition_rejected.INVALID_STATE']).toBe(3);
    expect(events.snapshot()['pause_switch.transition_rejected.INVALID_REASON']).toBe(3);
  });

  it('uses a custom authorisation predicate and defaults the timestamp clock', () => {
    const pauseSwitch = new PauseSwitch({
      isAuthorized: (actor) => actor === 'pauser',
      nowSeconds: () => 42,
      strategies: defaultLiquidationPauseStrategies(),
    });
    expectCode(() => pauseSwitch.pause('global', 'admin-1'), 'UNAUTHORIZED');
    const paused = pauseSwitch.pause('global', 'pauser');
    expect(paused).toMatchObject({ paused: true, updatedAt: 42, updatedBy: 'pauser' });
    expect(pauseSwitch.unpause('global', 'pauser').updatedAt).toBe(42);
  });

  it('isolates hook, listener and event sink failures and returns frozen snapshots', () => {
    const calls: string[] = [];
    const pauseSwitch = createLiquidationPauseSwitch({
      authorizedActors: ['admin-1'],
      events: {
        emit: () => {
          calls.push('sink');
          throw new Error('sink failed');
        },
        snapshot: () => ({}),
      },
      onChange: () => {
        calls.push('hook');
        throw new Error('hook failed');
      },
    });
    const unsubscribe = pauseSwitch.subscribe(() => {
      calls.push('sub-1');
      throw new Error('subscriber failed');
    });
    pauseSwitch.subscribe(() => calls.push('sub-2'));

    expect(() => pauseSwitch.pause('liquidation', 'admin-1', 10)).not.toThrow();
    expect(calls).toEqual(['sink', 'hook', 'sub-1', 'sub-2']);
    unsubscribe();
    pauseSwitch.unpause('liquidation', 'admin-1', 20);
    expect(calls).toEqual(['sink', 'hook', 'sub-1', 'sub-2', 'sink', 'hook', 'sub-2']);

    const state = pauseSwitch.getState('liquidation');
    const view = pauseSwitch.getView('liquidation');
    expect(Object.isFrozen(state)).toBe(true);
    expect(Object.isFrozen(view)).toBe(true);
    expect(Object.isFrozen(view.blockedBy)).toBe(true);
    expect(Object.isFrozen(view.operations)).toBe(true);
    expect(Object.isFrozen(pauseSwitch.list())).toBe(true);
    expect(() => pauseSwitch.subscribe('nope' as unknown as () => void)).toThrow(PauseSwitchError);
  });

  it('rejects invalid strategies, duplicate mappings, self-blocking and dependency cycles', () => {
    const pauseSwitch = createLiquidationPauseSwitch({ authorizedActors: ['admin-1'] });
    expectCode(() => pauseSwitch.register({ scope: 'liquidation', label: 'Dup' }), 'INVALID_STRATEGY');
    expectCode(() => pauseSwitch.register({ scope: 'Bad Scope', label: 'Bad' }), 'INVALID_STRATEGY');
    expectCode(() => pauseSwitch.register({ scope: 'bridge', label: ' ' }), 'INVALID_STRATEGY');
    expectCode(() => pauseSwitch.register({ scope: 'bridge', label: 'Bridge', operations: [] }), 'INVALID_STRATEGY');
    expectCode(() => pauseSwitch.register({ scope: 'bridge', label: 'Bridge', operations: ['liquidate'] }), 'INVALID_STRATEGY');
    expectCode(() => pauseSwitch.register({ scope: 'bridge', label: 'Bridge', operations: ['global'] }), 'INVALID_STRATEGY');
    expectCode(() => pauseSwitch.register({ scope: 'bridge', label: 'Bridge', operations: ['bridge.op', 'bridge.op'] }), 'INVALID_STRATEGY');
    expectCode(() => pauseSwitch.register({ scope: 'bridge', label: 'Bridge', blockedBy: ['bridge'] }), 'INVALID_STRATEGY');
    expectCode(() => pauseSwitch.register({ scope: 'bridge', label: 'Bridge', blockedBy: ['nope', 'nope'] }), 'INVALID_STRATEGY');

    pauseSwitch.register({ scope: 'bridge', label: 'Bridge', operations: ['bridge.op'], blockedBy: ['liquidation'] });
    expectCode(
      () => pauseSwitch.register({ scope: 'liquidation', label: 'Liquidations' }),
      'INVALID_STRATEGY',
    );
    const other = new PauseSwitch({
      authorizedActors: ['admin-1'],
      strategies: [{ scope: 'a', label: 'A', blockedBy: ['b'] }],
    });
    expectCode(() => other.register({ scope: 'b', label: 'B', blockedBy: ['a'] }), 'INVALID_STRATEGY');
    expect(other.listScopes()).toEqual(['a']);

    const missing = new PauseSwitch({
      authorizedActors: ['admin-1'],
      strategies: [{ scope: 'a', label: 'A', blockedBy: ['ghost'] }],
    });
    expectCode(() => missing.getView('a'), 'INVALID_STRATEGY');
  });

  it('resolves transitive blockers and supports custom strategy dispatch', () => {
    const { pauseSwitch } = setup();
    pauseSwitch.register({
      scope: 'bridge',
      label: 'Bridge',
      activeLabel: 'Bridge accepting',
      pausedLabel: 'Bridge halted',
      operations: ['bridge.accept'],
      blockedBy: ['liquidation', 'oracle'],
    });
    pauseSwitch.register({
      scope: 'oracle',
      label: 'Oracle',
      operations: ['oracle.price_read'],
      blockedBy: ['global'],
    });

    pauseSwitch.pause('liquidate', 'admin-1', 100);
    expect(pauseSwitch.isPaused('bridge.accept')).toBe(true);
    expect(pauseSwitch.getView('bridge')).toMatchObject({
      status: 'paused',
      displayLabel: 'Bridge halted',
      paused: true,
      ownPaused: false,
      blockedBy: ['liquidation'],
    });
    expect(pauseSwitch.getView('bridge').blockedBy).toEqual(['liquidation']);

    pauseSwitch.pause('oracle.price_read', 'admin-1', 110);
    expect(pauseSwitch.getView('bridge').blockedBy).toEqual(['liquidation', 'oracle']);
    pauseSwitch.unpause('liquidation', 'admin-1', 120);
    expect(pauseSwitch.getView('bridge').blockedBy).toEqual(['oracle']);

    pauseSwitch.pause('global', 'admin-1', 130);
    expect(pauseSwitch.getView('oracle')).toMatchObject({ ownPaused: true, blockedBy: ['global'] });
    // Both immediate blockers are now effectively paused: oracle directly, and
    // liquidation through the global pause.
    expect(pauseSwitch.getView('bridge').blockedBy).toEqual(['liquidation', 'oracle']);
  });

  it('uses a spy change hook for a plain strategy switch', () => {
    const hook = vi.fn();
    const pauseSwitch = new PauseSwitch({
      authorizedActors: ['admin-1'],
      strategies: [{ scope: 'treasury', label: 'Treasury', operations: ['treasury.withdraw'] }],
      onChange: hook,
    });
    pauseSwitch.pause('treasury.withdraw', 'admin-1', 5);
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook.mock.calls[0][0]).toMatchObject({ type: 'paused', scope: 'treasury', actor: 'admin-1', at: 5 });
  });
});

describe('liquidation pause strategy defaults', () => {
  it('exposes fresh default strategy arrays', () => {
    const first = defaultLiquidationPauseStrategies();
    const second = defaultLiquidationPauseStrategies();
    expect(first).not.toBe(second);
    expect(first.map((strategy: PauseStrategy) => strategy.scope)).toEqual(['global', 'liquidation']);
  });
});
