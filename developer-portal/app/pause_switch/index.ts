/**
 * Developer portal pause switch view (issue #1934).
 *
 * This portal module is strictly read-only. It imports the contract pause
 * switch and its state types from `contracts/flashloan/pause_switch`, and
 * exposes a formatted view plus change subscriptions. It never reimplements
 * or mutates pause state.
 */
import {
  PauseSwitch,
  type PauseChangeEvent,
  type PauseState,
} from '../../../contracts/flashloan/pause_switch';

export type PauseSwitchPortalStatus = 'active' | 'paused';

export interface PauseSwitchPortalView {
  readonly status: PauseSwitchPortalStatus;
  readonly paused: boolean;
  readonly updatedAt: number | null;
  readonly updatedBy: string | null;
  readonly transitionCount: number;
  readonly label: string;
  readonly actionEnabled: boolean;
}

export interface PauseSwitchPortalHooks {
  readonly onView?: (view: PauseSwitchPortalView) => void;
}

export type PauseSwitchPortalListener = (view: PauseSwitchPortalView) => void;

function buildView(state: PauseState): PauseSwitchPortalView {
  return Object.freeze({
    status: state.paused ? 'paused' : 'active',
    paused: state.paused,
    updatedAt: state.updatedAt,
    updatedBy: state.updatedBy,
    transitionCount: state.transitionCount,
    label: state.paused ? 'Flash loans paused' : 'Flash loans active',
    actionEnabled: !state.paused,
  });
}

/** Projects the contract pause state into a frozen portal view. */
export function createPauseSwitchView(
  source: PauseSwitch,
  hooks: PauseSwitchPortalHooks = {},
): PauseSwitchPortalView {
  const state = source.getState();
  const view = buildView(state);
  try {
    hooks.onView?.(view);
  } catch {
    // Portal telemetry must never break rendering.
  }
  return view;
}

export class PauseSwitchPortal {
  constructor(
    private readonly pauseSwitch: PauseSwitch,
    private readonly hooks: PauseSwitchPortalHooks = {},
  ) {}

  read(): PauseSwitchPortalView {
    return createPauseSwitchView(this.pauseSwitch, this.hooks);
  }

  isPaused(): boolean {
    return this.pauseSwitch.isPaused();
  }

  subscribe(listener: PauseSwitchPortalListener): () => void {
    if (typeof listener !== 'function') {
      throw new TypeError('portal pause listener must be a function');
    }
    const onChange = (_event: PauseChangeEvent): void => {
      listener(this.read());
    };
    return this.pauseSwitch.subscribe(onChange);
  }
}
