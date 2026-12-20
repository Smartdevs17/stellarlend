/**
 * Oracle-side pause strategy binding (issue #1908).
 *
 * Oracle operations are paused through the shared strategy-driven pause
 * switch in `contracts/liquidation/pause_switch`. This module owns the oracle
 * strategy definition and its factory so oracle callers do not duplicate the
 * scope name or operation list, while still honoring the global protocol pause.
 */
import {
  GLOBAL_PAUSE_STRATEGY,
  PauseSwitch,
  type CreateLiquidationPauseSwitchOptions,
  type PauseStrategy,
} from '../liquidation/pause_switch/index';

export const ORACLE_PAUSE_SCOPE = 'oracle';

export const ORACLE_PAUSE_STRATEGY: PauseStrategy = Object.freeze({
  scope: ORACLE_PAUSE_SCOPE,
  label: 'Oracle prices',
  activeLabel: 'Oracle prices active',
  pausedLabel: 'Oracle prices paused',
  operations: Object.freeze(['oracle', 'oracle.price_read', 'oracle.price_update']),
  blockedBy: Object.freeze(['global']),
});

export function createOraclePauseSwitch(
  options: CreateLiquidationPauseSwitchOptions = {},
): PauseSwitch {
  return new PauseSwitch({
    ...options,
    strategies: [GLOBAL_PAUSE_STRATEGY, ORACLE_PAUSE_STRATEGY, ...(options.strategies ?? [])],
  });
}
