import { describe, expect, it, vi } from 'vitest';
import {
  PauseSwitch,
  PauseSwitchError,
  type PauseChangeEvent,
} from './pause_switch';

describe('flash loan pause switch (#1934)', () => {
  it('starts active and pauses once with a change hook', () => {
    const events: PauseChangeEvent[] = [];
    const pauseSwitch = new PauseSwitch({
      authorizedActors: ['admin-1'],
      nowSeconds: () => 100,
      onChange: (event) => events.push(event),
    });
    expect(pauseSwitch.isPaused()).toBe(false);
    expect(pauseSwitch.getState()).toEqual({
      paused: false,
      updatedAt: null,
      updatedBy: null,
      transitionCount: 0,
    });

    const paused = pauseSwitch.pause('admin-1');
    expect(paused).toEqual({
      paused: true,
      updatedAt: 100,
      updatedBy: 'admin-1',
      transitionCount: 1,
    });
    expect(pauseSwitch.isPaused()).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'paused', paused: true, actor: 'admin-1', at: 100 });
  });

  it('refuses pausing when already paused and unpausing when active', () => {
    const events: PauseChangeEvent[] = [];
    const pauseSwitch = new PauseSwitch({
      authorizedActors: ['admin-1'],
      onChange: (event) => events.push(event),
    });
    expect(() => pauseSwitch.unpause('admin-1', 50)).toThrow(PauseSwitchError);
    try {
      pauseSwitch.unpause('admin-1', 50);
    } catch (error) {
      expect((error as PauseSwitchError).code).toBe('NOT_PAUSED');
    }
    pauseSwitch.pause('admin-1', 60);
    expect(() => pauseSwitch.pause('admin-1', 61)).toThrow(/already paused/);
    try {
      pauseSwitch.pause('admin-1', 61);
    } catch (error) {
      expect((error as PauseSwitchError).code).toBe('ALREADY_PAUSED');
    }
    expect(events).toHaveLength(1);

    const resumed = pauseSwitch.unpause('admin-1', 70);
    expect(resumed.paused).toBe(false);
    expect(resumed.updatedAt).toBe(70);
    expect(resumed.transitionCount).toBe(2);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ type: 'unpaused', paused: false, at: 70 });
  });

  it('refuses unauthorised callers and invalid timestamps without changing state', () => {
    const pauseSwitch = new PauseSwitch({
      isAuthorized: (actor) => actor === 'admin-1',
    });
    expect(() => pauseSwitch.pause('outsider', 10)).toThrow(/authorised/);
    try {
      pauseSwitch.pause('outsider', 10);
    } catch (error) {
      expect((error as PauseSwitchError).code).toBe('UNAUTHORIZED');
    }
    expect(pauseSwitch.isPaused()).toBe(false);
    expect(() => pauseSwitch.pause('', 10)).toThrow(PauseSwitchError);
    expect(() => pauseSwitch.pause('admin-1', -1)).toThrow(/timestamps/);
    pauseSwitch.pause('admin-1', 20);
    expect(() => pauseSwitch.unpause('outsider', 30)).toThrow(/authorised/);
    expect(() => pauseSwitch.unpause('admin-1', -5)).toThrow(/timestamps/);
    expect(pauseSwitch.isPaused()).toBe(true);
  });

  it('notifies subscribers and isolates hook and subscriber failures', () => {
    const orders: string[] = [];
    const pauseSwitch = new PauseSwitch({
      authorizedActors: ['admin-1'],
      onChange: () => {
        orders.push('hook');
        throw new Error('hook failed');
      },
    });
    const unsubscribe = pauseSwitch.subscribe(() => {
      orders.push('sub-1');
      throw new Error('subscriber failed');
    });
    pauseSwitch.subscribe(() => orders.push('sub-2'));
    expect(() => pauseSwitch.pause('admin-1', 10)).not.toThrow();
    expect(orders).toEqual(['hook', 'sub-1', 'sub-2']);
    unsubscribe();
    pauseSwitch.unpause('admin-1', 20);
    expect(orders).toEqual(['hook', 'sub-1', 'sub-2', 'hook', 'sub-2']);
  });

  it('exposes an immutable snapshot and rejects non-function listeners', () => {
    const pauseSwitch = new PauseSwitch({ authorizedActors: ['admin-1'] });
    const state = pauseSwitch.getState();
    expect(Object.isFrozen(state)).toBe(true);
    expect(() =>
      pauseSwitch.subscribe('not-a-function' as unknown as () => void),
    ).toThrow(/function/);
    const hook = vi.fn();
    const other = new PauseSwitch({ authorizedActors: ['admin-1'], onChange: () => undefined });
    other.subscribe(hook);
    other.pause('admin-1', 1);
    expect(hook).toHaveBeenCalledTimes(1);
  });
});
