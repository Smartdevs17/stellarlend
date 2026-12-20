/**
 * Flashloan TWAP window oracle guard (issue #1913).
 *
 * Consumes `backend/src/lib/oracle_TWAP_window` to ensure flashloan collateral
 * valuations enforce strict TWAP deviation and staleness bounds (`enforceDeviation: true`).
 */
import {
  computeTwapWindow,
  OracleTwapWindowError,
  OracleTwapWindowMonitor,
  type TwapObservation,
  type TwapWindowEvaluation,
  type TwapWindowHooks,
  type TwapWindowPolicyInput,
} from '../../backend/src/lib/oracle_TWAP_window/index';

export { OracleTwapWindowError };

export interface FlashloanTwapCheckRequest {
  readonly asset: string;
  readonly spotPrice: bigint;
  readonly nowSecs: number;
  readonly observations?: readonly TwapObservation[];
}

/**
 * Flashloan-side oracle TWAP guard requiring fresh, manipulation-resistant prices.
 */
export class FlashloanOracleTwapGuard {
  private readonly monitor: OracleTwapWindowMonitor;
  private readonly enforcedPolicy: TwapWindowPolicyInput;

  constructor(policy: TwapWindowPolicyInput = {}, hooks: TwapWindowHooks = {}) {
    this.enforcedPolicy = {
      ...policy,
      enforceDeviation: policy.enforceDeviation ?? true,
    };
    this.monitor = new OracleTwapWindowMonitor(this.enforcedPolicy, hooks);
  }

  recordObservation(asset: string, price: bigint, timestampSecs: number): void {
    this.monitor.record(asset, price, timestampSecs);
  }

  assertSafeForFlashloan(
    request: FlashloanTwapCheckRequest,
    hooks?: TwapWindowHooks,
  ): TwapWindowEvaluation {
    if (request.observations !== undefined) {
      return computeTwapWindow(
        request.asset,
        request.observations,
        request.spotPrice,
        request.nowSecs,
        this.enforcedPolicy,
        hooks,
      );
    }
    return this.monitor.evaluate(request.asset, request.spotPrice, request.nowSecs);
  }
}
