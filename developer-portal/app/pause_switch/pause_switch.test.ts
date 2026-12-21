import { describe, expect, it, vi } from 'vitest';
import {
  PauseSwitch,
  type PauseChangeEvent,
} from '../../../contracts/flashloan/pause_switch';
import {
  PauseSwitchPortal,
  createPauseSwitchView,
  type PauseSwitchPortalView,
} from './index';

function setup() {
  const events: PauseChangeEvent[] = [];
  const pauseSwitch = new PauseSwitch({
    authorizedActors: ['admin-1'],
    nowSeconds: () => 42,
    onChange: (event) => events.push(event),
  });
  return { pauseSwitch, events };
}

describe('portal pause switch view (#1934)', () => {
  it('reads the contract state without duplicating logic', () => {
    const { pauseSwitch } = setup();
    const views: PauseSwitchPortalView[] = [];
    const portal = new PauseSwitchPortal(pauseSwitch, {
      onView: (view) => views.push(view),
    });
    expect(portal.read()).toEqual({
      status: 'active',
      paused: false,
      updatedAt: null,
      updatedBy: null,
      transitionCount: 0,
      label: 'Flash loans active',
      actionEnabled: true,
    });
    pauseSwitch.pause('admin-1', 99);
    const paused = portal.read();
    expect(paused).toEqual({
      status: 'paused',
      paused: true,
      updatedAt: 99,
      updatedBy: 'admin-1',
      transitionCount: 1,
      label: 'Flash loans paused',
      actionEnabled: false,
    });
    expect(Object.isFrozen(paused)).toBe(true);
    expect(portal.isPaused()).toBe(true);
    expect(views).toHaveLength(2);
  });

  it('subscribes to contract changes and returns a read-only view', () => {
    const { pauseSwitch } = setup();
    const portal = new PauseSwitchPortal(pauseSwitch);
    const seen: PauseSwitchPortalView[] = [];
    const unsubscribe = portal.subscribe((view) => seen.push(view));
    pauseSwitch.pause('admin-1', 10);
    pauseSwitch.unpause('admin-1', 20);
    unsubscribe();
    pauseSwitch.pause('admin-1', 30);
    expect(seen.map((view) => view.status)).toEqual(['paused', 'active']);
    expect(seen.map((view) => view.transitionCount)).toEqual([1, 2]);
    expect('pause' in portal).toBe(false);
    expect('unpause' in portal).toBe(false);
  });

  it('projects a frozen view and isolates telemetry failures', () => {
    const { pauseSwitch } = setup();
    const onView = vi.fn(() => {
      throw new Error('telemetry down');
    });
    const view = createPauseSwitchView(pauseSwitch, { onView });
    expect(view.status).toBe('active');
    expect(Object.isFrozen(view)).toBe(true);
    expect(onView).toHaveBeenCalledWith(view);
  });

  it('rejects non-function portal listeners', () => {
    const { pauseSwitch } = setup();
    const portal = new PauseSwitchPortal(pauseSwitch);
    expect(() =>
      portal.subscribe('nope' as unknown as (view: PauseSwitchPortalView) => void),
    ).toThrow(/function/);
  });
});
