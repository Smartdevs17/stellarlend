/**
 * Flash loan pause switch (issue #1934).
 *
 * This module is the single source of truth for flash loan pause state.
 * Pausing an already paused switch, unpausing an active switch, or calling
 * from an unauthorised account is refused with a typed error. Every accepted
 * state change emits a {@link PauseChangeEvent} and notifies subscribers.
 */

export type PauseSwitchErrorCode =
  | 'UNAUTHORIZED'
  | 'ALREADY_PAUSED'
  | 'NOT_PAUSED'
  | 'INVALID_STATE';

export class PauseSwitchError extends Error {
  constructor(
    public readonly code: PauseSwitchErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PauseSwitchError';
  }
}

export interface PauseState {
  readonly paused: boolean;
  readonly updatedAt: number | null;
  readonly updatedBy: string | null;
  readonly transitionCount: number;
}

export interface PauseChangeEvent {
  readonly type: 'paused' | 'unpaused';
  readonly paused: boolean;
  readonly actor: string;
  readonly at: number;
  readonly transitionCount: number;
}

export type PauseChangeListener = (event: PauseChangeEvent) => void;

export interface PauseSwitchOptions {
  /** Accounts allowed to change the pause state. */
  readonly authorizedActors?: readonly string[];
  /** Alternative authorisation predicate; takes precedence over the list. */
  readonly isAuthorized?: (actor: string) => boolean;
  readonly nowSeconds?: () => number;
  readonly onChange?: PauseChangeListener;
}

function isNonNegativeSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

export class PauseSwitch {
  private readonly isAuthorized: (actor: string) => boolean;
  private readonly nowSeconds: () => number;
  private readonly onChange?: PauseChangeListener;
  private readonly listeners = new Set<PauseChangeListener>();
  private paused = false;
  private updatedAt: number | null = null;
  private updatedBy: string | null = null;
  private transitionCount = 0;

  constructor(options: PauseSwitchOptions = {}) {
    const authorized = options.authorizedActors ?? [];
    this.isAuthorized = options.isAuthorized ?? ((actor) => authorized.includes(actor));
    this.nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1_000));
    this.onChange = options.onChange;
  }

  /** Pauses active flash loans. Refuses if already paused. */
  pause(actor: string, at: number = this.nowSeconds()): PauseState {
    this.assertAuthorized(actor);
    if (this.paused) {
      throw new PauseSwitchError('ALREADY_PAUSED', 'flash loans are already paused');
    }
    this.assertTime(at);
    this.paused = true;
    return this.commit('paused', actor, at);
  }

  /** Resumes flash loans. Refuses if not currently paused. */
  unpause(actor: string, at: number = this.nowSeconds()): PauseState {
    this.assertAuthorized(actor);
    if (!this.paused) {
      throw new PauseSwitchError('NOT_PAUSED', 'flash loans are not paused');
    }
    this.assertTime(at);
    this.paused = false;
    return this.commit('unpaused', actor, at);
  }

  isPaused(): boolean {
    return this.paused;
  }

  getState(): PauseState {
    return Object.freeze({
      paused: this.paused,
      updatedAt: this.updatedAt,
      updatedBy: this.updatedBy,
      transitionCount: this.transitionCount,
    });
  }

  /** Subscribes to accepted state changes; returns an unsubscribe function. */
  subscribe(listener: PauseChangeListener): () => void {
    if (typeof listener !== 'function') {
      throw new PauseSwitchError('INVALID_STATE', 'listener must be a function');
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private assertAuthorized(actor: string): void {
    if (typeof actor !== 'string' || actor.length === 0 || !this.isAuthorized(actor)) {
      throw new PauseSwitchError(
        'UNAUTHORIZED',
        'only an authorised account may change the flash loan pause state',
      );
    }
  }

  private assertTime(at: number): void {
    if (!isNonNegativeSafeInteger(at)) {
      throw new PauseSwitchError(
        'INVALID_STATE',
        'pause timestamps must be non-negative safe integers',
      );
    }
  }

  private commit(type: PauseChangeEvent['type'], actor: string, at: number): PauseState {
    this.updatedAt = at;
    this.updatedBy = actor;
    this.transitionCount += 1;
    const event: PauseChangeEvent = Object.freeze({
      type,
      paused: this.paused,
      actor,
      at,
      transitionCount: this.transitionCount,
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
    return this.getState();
  }
}
