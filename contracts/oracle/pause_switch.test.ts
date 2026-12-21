import { describe, expect, it } from 'vitest';
import {
  PauseSwitchError,
  createPauseSwitchEvents,
  type PauseStrategy,
} from '../liquidation/pause_switch/index';
import {
  ORACLE_PAUSE_SCOPE,
  ORACLE_PAUSE_STRATEGY,
  createOraclePauseSwitch,
} from './pause_switch';

function setup() {
  const lines: string[] = [];
  const events = createPauseSwitchEvents((line) => lines.push(line));
  const pauseSwitch = createOraclePauseSwitch({
    authorizedActors: ['admin-1'],
    nowSeconds: () => 200,
    events,
  });
  return { pauseSwitch, events, lines };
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

describe('oracle pause switch strategy (#1908)', () => {
  it('dispatches oracle operations to the oracle strategy and honors the global pause', () => {
    const { pauseSwitch, events } = setup();
    expect(pauseSwitch.listScopes()).toEqual(['global', ORACLE_PAUSE_SCOPE]);
    expect(ORACLE_PAUSE_STRATEGY.operations).toEqual(['oracle', 'oracle.price_read', 'oracle.price_update']);
    expect(pauseSwitch.scopeFor('oracle.price_update')).toBe(ORACLE_PAUSE_SCOPE);
    expect(pauseSwitch.getView('oracle.price_read')).toMatchObject({
      scope: 'oracle',
      label: 'Oracle prices',
      status: 'active',
      paused: false,
      blockedBy: [],
    });

    const paused = pauseSwitch.pause('oracle.price_update', 'admin-1', 210, 'stale feeds');
    expect(paused).toMatchObject({ scope: 'oracle', paused: true, updatedAt: 210, transitionCount: 1 });
    expect(pauseSwitch.isPaused('oracle.price_read')).toBe(true);
    expect(pauseSwitch.getView('oracle')).toMatchObject({
      status: 'paused',
      displayLabel: 'Oracle prices paused',
      ownPaused: true,
    });
    expectCode(() => pauseSwitch.ensureActive('oracle.price_read'), 'OPERATION_PAUSED');

    pauseSwitch.unpause('oracle', 'admin-1', 220);
    pauseSwitch.pause('global', 'admin-1', 230);
    expect(pauseSwitch.getView('oracle.price_read')).toMatchObject({
      status: 'paused',
      paused: true,
      ownPaused: false,
      blockedBy: ['global'],
    });
    expect(() => pauseSwitch.ensureActive('oracle.price_update')).toThrow(PauseSwitchError);
    expect(events.snapshot()).toMatchObject({
      'pause_switch.state_changed': 3,
      'pause_switch.operation_blocked': 2,
    });
  });

  it('composes oracle blocks with additional domain strategies', () => {
    const liquidation: PauseStrategy = {
      scope: 'liquidation',
      label: 'Liquidations',
      operations: ['liquidate'],
      blockedBy: ['global', ORACLE_PAUSE_SCOPE],
    };
    const { pauseSwitch } = setup();
    pauseSwitch.register(liquidation);

    pauseSwitch.pause('oracle.price_read', 'admin-1', 210);
    expect(pauseSwitch.getView('liquidate')).toMatchObject({
      scope: 'liquidation',
      status: 'paused',
      ownPaused: false,
      blockedBy: ['oracle'],
    });
    expect(pauseSwitch.isPaused('liquidate')).toBe(true);

    pauseSwitch.unpause('oracle', 'admin-1', 220);
    expect(pauseSwitch.isPaused('liquidate')).toBe(false);
  });

  it('accepts extra initial strategies through the factory', () => {
    const extras: PauseStrategy[] = [
      { scope: 'rewards', label: 'Rewards', operations: ['rewards.claim'], blockedBy: ['global'] },
    ];
    const pauseSwitch = createOraclePauseSwitch({ authorizedActors: ['admin-1'], strategies: extras });
    expect(pauseSwitch.listScopes()).toEqual(['global', 'oracle', 'rewards']);
    expect(pauseSwitch.scopeFor('rewards.claim')).toBe('rewards');

    pauseSwitch.pause('rewards', 'admin-1', 5, 'campaign ended');
    expect(pauseSwitch.isPaused('rewards.claim')).toBe(true);
    expect(pauseSwitch.getView('rewards')).toMatchObject({ displayLabel: 'Rewards paused' });
  });
});
