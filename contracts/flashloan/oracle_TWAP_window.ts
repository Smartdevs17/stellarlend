/**
 * Trait-based TWAP window adapter shared by flash-loan oracle integrations.
 * The source returns the last observation at/before the window start and all
 * subsequent observations through the requested end time.
 */

export interface PriceObservation {
  readonly price: bigint;
  readonly timestampSeconds: number;
}

export interface TwapObservationSource {
  getObservations(
    asset: string,
    windowStartSeconds: number,
    windowEndSeconds: number,
  ): readonly PriceObservation[];
}

export interface TwapWindowConfig {
  readonly windowSeconds: number;
  readonly minObservations: number;
  readonly maxObservations: number;
  readonly maxStalenessSeconds: number;
}

export interface TwapWindowResult {
  readonly asset: string;
  readonly twap: bigint;
  readonly windowStartSeconds: number;
  readonly windowEndSeconds: number;
  readonly dataPoints: number;
}

export type TwapWindowErrorCode =
  | "INVALID_CONFIG"
  | "INVALID_ASSET"
  | "INVALID_TIME"
  | "WINDOW_START_UNDERFLOW"
  | "SOURCE_UNAVAILABLE"
  | "INSUFFICIENT_OBSERVATIONS"
  | "TOO_MANY_OBSERVATIONS"
  | "MISSING_WINDOW_ANCHOR"
  | "INVALID_PRICE"
  | "INVALID_TIMESTAMP"
  | "FUTURE_OBSERVATION"
  | "NON_MONOTONIC_OBSERVATIONS"
  | "STALE_OBSERVATION";

export class TwapWindowError extends Error {
  public readonly code: TwapWindowErrorCode;

  constructor(
    code: TwapWindowErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.code = code;
    this.name = "TwapWindowError";
  }
}

export interface TwapWindowTelemetry {
  onSuccess(result: TwapWindowResult): void;
  onFailure(asset: string, error: TwapWindowError): void;
}

export const NOOP_TWAP_WINDOW_TELEMETRY: TwapWindowTelemetry = Object.freeze({
  onSuccess: () => undefined,
  onFailure: () => undefined,
});

export const DEFAULT_TWAP_WINDOW_CONFIG: TwapWindowConfig = Object.freeze({
  windowSeconds: 1_800,
  minObservations: 2,
  maxObservations: 64,
  maxStalenessSeconds: 60,
});

function isPositiveSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function validateConfig(config: TwapWindowConfig): void {
  if (
    !isPositiveSafeInteger(config.windowSeconds) ||
    !Number.isSafeInteger(config.minObservations) ||
    config.minObservations < 2 ||
    !Number.isSafeInteger(config.maxObservations) ||
    config.maxObservations < config.minObservations ||
    !isPositiveSafeInteger(config.maxStalenessSeconds)
  ) {
    throw new TwapWindowError(
      "INVALID_CONFIG",
      "TWAP window configuration is invalid",
    );
  }
}

export class OracleTwapWindowAdapter<S extends TwapObservationSource> {
  private readonly config: TwapWindowConfig;
  private readonly source: S;
  private readonly telemetry: TwapWindowTelemetry;

  constructor(
    source: S,
    config: Partial<TwapWindowConfig> = {},
    telemetry: TwapWindowTelemetry = NOOP_TWAP_WINDOW_TELEMETRY,
  ) {
    this.source = source;
    this.config = Object.freeze({ ...DEFAULT_TWAP_WINDOW_CONFIG, ...config });
    this.telemetry = telemetry;
    validateConfig(this.config);
  }

  compute(asset: string, nowSeconds: number): TwapWindowResult {
    try {
      const result = this.computeValidated(asset, nowSeconds);
      this.telemetry.onSuccess(result);
      return result;
    } catch (error) {
      if (error instanceof TwapWindowError) {
        this.telemetry.onFailure(asset, error);
      }
      throw error;
    }
  }

  private computeValidated(
    asset: string,
    nowSeconds: number,
  ): TwapWindowResult {
    if (
      typeof asset !== "string" ||
      asset.length === 0 ||
      asset.trim() !== asset
    ) {
      throw new TwapWindowError(
        "INVALID_ASSET",
        "asset must be a non-empty trimmed string",
      );
    }
    if (!isPositiveSafeInteger(nowSeconds)) {
      throw new TwapWindowError(
        "INVALID_TIME",
        "current time must be a positive safe integer",
      );
    }
    if (nowSeconds < this.config.windowSeconds) {
      throw new TwapWindowError(
        "WINDOW_START_UNDERFLOW",
        "current time is earlier than the configured TWAP window",
      );
    }

    const windowStartSeconds = nowSeconds - this.config.windowSeconds;
    let observations: readonly PriceObservation[];
    try {
      observations = this.source.getObservations(
        asset,
        windowStartSeconds,
        nowSeconds,
      );
    } catch (cause) {
      throw new TwapWindowError(
        "SOURCE_UNAVAILABLE",
        "oracle observation source failed",
        {
          cause,
        },
      );
    }

    if (!Array.isArray(observations)) {
      throw new TwapWindowError(
        "SOURCE_UNAVAILABLE",
        "oracle source returned no observation list",
      );
    }
    if (observations.length < this.config.minObservations) {
      throw new TwapWindowError(
        "INSUFFICIENT_OBSERVATIONS",
        `received ${observations.length} observations; ${this.config.minObservations} required`,
      );
    }
    if (observations.length > this.config.maxObservations) {
      throw new TwapWindowError(
        "TOO_MANY_OBSERVATIONS",
        `received ${observations.length} observations; maximum is ${this.config.maxObservations}`,
      );
    }

    let weightedSum = 0n;
    let previous: PriceObservation | undefined;

    for (let index = 0; index < observations.length; index += 1) {
      const current = observations[index];
      if (
        !current ||
        typeof current.price !== "bigint" ||
        current.price <= 0n
      ) {
        throw new TwapWindowError(
          "INVALID_PRICE",
          "oracle observations must have positive prices",
        );
      }
      if (!isPositiveSafeInteger(current.timestampSeconds)) {
        throw new TwapWindowError(
          "INVALID_TIMESTAMP",
          "observation timestamp is invalid",
        );
      }
      if (current.timestampSeconds > nowSeconds) {
        throw new TwapWindowError(
          "FUTURE_OBSERVATION",
          "observation timestamp is in the future",
        );
      }
      if (index === 0 && current.timestampSeconds > windowStartSeconds) {
        throw new TwapWindowError(
          "MISSING_WINDOW_ANCHOR",
          "source must include an observation at or before the window start",
        );
      }
      if (
        index === 0 &&
        windowStartSeconds - current.timestampSeconds >
          this.config.maxStalenessSeconds
      ) {
        const anchorAge = windowStartSeconds - current.timestampSeconds;
        throw new TwapWindowError(
          "STALE_OBSERVATION",
          `window anchor is ${anchorAge}s old; maximum is ${this.config.maxStalenessSeconds}s`,
        );
      }
      if (previous && current.timestampSeconds <= previous.timestampSeconds) {
        throw new TwapWindowError(
          "NON_MONOTONIC_OBSERVATIONS",
          "observation timestamps must be strictly increasing",
        );
      }
      if (index > 0 && current.timestampSeconds < windowStartSeconds) {
        throw new TwapWindowError(
          "INVALID_TIMESTAMP",
          "only the first observation may precede the TWAP window",
        );
      }

      if (previous) {
        const intervalStart = Math.max(
          previous.timestampSeconds,
          windowStartSeconds,
        );
        const duration = current.timestampSeconds - intervalStart;
        weightedSum += previous.price * BigInt(duration);
      }
      previous = current;
    }

    if (!previous) {
      throw new TwapWindowError(
        "SOURCE_UNAVAILABLE",
        "oracle source returned no observations",
      );
    }
    const latestTimestamp = previous.timestampSeconds;
    const latestAge = nowSeconds - latestTimestamp;
    if (latestAge > this.config.maxStalenessSeconds) {
      throw new TwapWindowError(
        "STALE_OBSERVATION",
        `latest observation is ${latestAge}s old; maximum is ${this.config.maxStalenessSeconds}s`,
      );
    }

    const finalIntervalStart = Math.max(latestTimestamp, windowStartSeconds);
    weightedSum += previous.price * BigInt(nowSeconds - finalIntervalStart);

    return Object.freeze({
      asset,
      twap: weightedSum / BigInt(this.config.windowSeconds),
      windowStartSeconds,
      windowEndSeconds: nowSeconds,
      dataPoints: observations.length,
    });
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
