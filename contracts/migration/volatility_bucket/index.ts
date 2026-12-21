/**
 * Volatility bucket rewrite with mock-friendly bindings (#1916).
 *
 * Preserves the legacy bucket haircut semantics used by
 * `backend/src/services/risk.ts` and `contracts/risk/src/haircut.rs`:
 * LOW=500 bps, MEDIUM=1500 bps, HIGH=3000 bps, EXTREME=5000 bps, with unknown
 * assets failing safe to EXTREME. All store/sample/clock/admin dependencies are
 * injected so migration and operator flows can be exercised without live RPC.
 */

export const BPS_DENOMINATOR = 10_000n;
export const MAX_HAIRCUT_BPS = 10_000;
export const DEFAULT_MIN_SAMPLES = 2;
export const DEFAULT_MAX_SAMPLES = 256;
export const MAX_CONFIGURED_SAMPLES = 10_000;
export const DEFAULT_MAX_SAMPLE_AGE_SECONDS = 3_600;
export const UNKNOWN_ASSET_HAIRCUT_BPS = 5_000;

export enum VolatilityBucket {
  LOW = "LOW",
  MEDIUM = "MEDIUM",
  HIGH = "HIGH",
  EXTREME = "EXTREME",
}

export const HAIRCUT_BPS: Readonly<Record<VolatilityBucket, number>> =
  Object.freeze({
    [VolatilityBucket.LOW]: 500,
    [VolatilityBucket.MEDIUM]: 1_500,
    [VolatilityBucket.HIGH]: 3_000,
    [VolatilityBucket.EXTREME]: 5_000,
  });

export type VolatilityBucketErrorCode =
  | "INVALID_ASSET"
  | "INVALID_BUCKET"
  | "INVALID_HAIRCUT"
  | "INVALID_AMOUNT"
  | "INVALID_CONFIG"
  | "INVALID_THRESHOLDS"
  | "INVALID_SAMPLES"
  | "INSUFFICIENT_SAMPLES"
  | "TOO_MANY_SAMPLES"
  | "NON_MONOTONIC_SAMPLES"
  | "STALE_SAMPLES"
  | "FUTURE_SAMPLES"
  | "NO_SAMPLE_SOURCE"
  | "SAMPLE_SOURCE_FAILED"
  | "UNAUTHORIZED"
  | "STORE_FAILED"
  | "INVALID_LEGACY_PROFILE";

export class VolatilityBucketError extends Error {
  readonly code: VolatilityBucketErrorCode;
  readonly cause?: unknown;

  constructor(
    code: VolatilityBucketErrorCode,
    message: string,
    cause?: unknown,
  ) {
    super(message);
    this.name = "VolatilityBucketError";
    this.code = code;
    this.cause = cause;
  }
}

const ASSET_PATTERN = /^[A-Za-z0-9:_.-]{1,128}$/;
const PRICE_PATTERN = /^[0-9]+$/;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function normalizeAssetSymbol(asset: string): string {
  if (typeof asset !== "string") {
    throw new VolatilityBucketError(
      "INVALID_ASSET",
      "asset symbol must be a string",
    );
  }
  const normalized = asset.trim().toUpperCase();
  if (!ASSET_PATTERN.test(normalized)) {
    throw new VolatilityBucketError(
      "INVALID_ASSET",
      `asset symbol must match ${ASSET_PATTERN.source} after normalization`,
    );
  }
  return normalized;
}

export function parseVolatilityBucket(value: unknown): VolatilityBucket {
  if (typeof value !== "string") {
    throw new VolatilityBucketError(
      "INVALID_BUCKET",
      "volatility bucket must be a string",
    );
  }
  switch (value.trim().toUpperCase()) {
    case VolatilityBucket.LOW:
      return VolatilityBucket.LOW;
    case VolatilityBucket.MEDIUM:
      return VolatilityBucket.MEDIUM;
    case VolatilityBucket.HIGH:
      return VolatilityBucket.HIGH;
    case VolatilityBucket.EXTREME:
      return VolatilityBucket.EXTREME;
    default:
      throw new VolatilityBucketError(
        "INVALID_BUCKET",
        `unknown volatility bucket: ${value}`,
      );
  }
}

export function normalizeCustomHaircutBps(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isNonNegativeSafeInteger(value) || value > MAX_HAIRCUT_BPS) {
    throw new VolatilityBucketError(
      "INVALID_HAIRCUT",
      `customHaircutBps must be an integer in [0, ${MAX_HAIRCUT_BPS}]`,
    );
  }
  return value;
}

export function resolveHaircutBps(
  bucket: VolatilityBucket,
  customHaircutBps?: number | null,
): number {
  const parsedBucket = parseVolatilityBucket(bucket);
  const custom = normalizeCustomHaircutBps(customHaircutBps);
  return custom !== undefined ? custom : HAIRCUT_BPS[parsedBucket];
}

/**
 * Floor haircut matching the legacy risk service: raw * (10_000 - bps) / 10_000.
 */
export function applyHaircutToValue(
  rawValue: bigint,
  haircutBps: number,
): bigint {
  if (typeof rawValue !== "bigint" || rawValue < 0n) {
    throw new VolatilityBucketError(
      "INVALID_AMOUNT",
      "rawValue must be a non-negative bigint",
    );
  }
  const bps = normalizeCustomHaircutBps(haircutBps);
  if (bps === undefined) {
    throw new VolatilityBucketError(
      "INVALID_HAIRCUT",
      "haircutBps is required",
    );
  }
  return (rawValue * (BPS_DENOMINATOR - BigInt(bps))) / BPS_DENOMINATOR;
}

export interface VolatilityThresholds {
  /** Maximum step return (bps) still classified as LOW (inclusive). */
  readonly lowMaxBps: number;
  /** Maximum step return (bps) still classified as MEDIUM (inclusive). */
  readonly mediumMaxBps: number;
  /** Maximum step return (bps) still classified as HIGH (inclusive). */
  readonly highMaxBps: number;
}

export const DEFAULT_VOLATILITY_THRESHOLDS: VolatilityThresholds =
  Object.freeze({
    lowMaxBps: 100,
    mediumMaxBps: 500,
    highMaxBps: 1_500,
  });

export function normalizeVolatilityThresholds(
  thresholds: Partial<VolatilityThresholds> = {},
): VolatilityThresholds {
  if (!thresholds || typeof thresholds !== "object") {
    throw new VolatilityBucketError(
      "INVALID_THRESHOLDS",
      "thresholds must be an object",
    );
  }
  const merged: VolatilityThresholds = {
    lowMaxBps: thresholds.lowMaxBps ?? DEFAULT_VOLATILITY_THRESHOLDS.lowMaxBps,
    mediumMaxBps:
      thresholds.mediumMaxBps ?? DEFAULT_VOLATILITY_THRESHOLDS.mediumMaxBps,
    highMaxBps:
      thresholds.highMaxBps ?? DEFAULT_VOLATILITY_THRESHOLDS.highMaxBps,
  };
  if (
    !isNonNegativeSafeInteger(merged.lowMaxBps) ||
    !isNonNegativeSafeInteger(merged.mediumMaxBps) ||
    !isNonNegativeSafeInteger(merged.highMaxBps) ||
    !(
      merged.lowMaxBps < merged.mediumMaxBps &&
      merged.mediumMaxBps < merged.highMaxBps
    )
  ) {
    throw new VolatilityBucketError(
      "INVALID_THRESHOLDS",
      "thresholds must be non-negative integers with lowMaxBps < mediumMaxBps < highMaxBps",
    );
  }
  return Object.freeze(merged);
}

export function classifyVolatility(
  maxAbsReturnBps: number,
  thresholds: Partial<VolatilityThresholds> = DEFAULT_VOLATILITY_THRESHOLDS,
): VolatilityBucket {
  if (!isNonNegativeSafeInteger(maxAbsReturnBps)) {
    throw new VolatilityBucketError(
      "INVALID_SAMPLES",
      "maxAbsReturnBps must be a non-negative safe integer",
    );
  }
  const resolved = normalizeVolatilityThresholds(thresholds);
  if (maxAbsReturnBps <= resolved.lowMaxBps) return VolatilityBucket.LOW;
  if (maxAbsReturnBps <= resolved.mediumMaxBps) return VolatilityBucket.MEDIUM;
  if (maxAbsReturnBps <= resolved.highMaxBps) return VolatilityBucket.HIGH;
  return VolatilityBucket.EXTREME;
}

export interface VolatilitySample {
  /** Unix timestamp in seconds. */
  readonly timestamp: number;
  /** Positive integer price encoded as a base-10 string (no decimals). */
  readonly price: string;
}

export interface VolatilityStats {
  readonly sampleCount: number;
  readonly maxAbsReturnBps: number;
  readonly meanAbsReturnBps: number;
  readonly latestPrice: string;
  readonly latestTimestamp: number;
}

export interface SampleValidationOptions {
  readonly minSamples?: number;
  readonly maxSamples?: number;
  readonly nowSeconds?: number;
  readonly maxSampleAgeSeconds?: number;
}

export interface EvaluateVolatilityWindowOptions
  extends SampleValidationOptions {
  readonly thresholds?: Partial<VolatilityThresholds>;
}

export interface VolatilityWindowEvaluation {
  readonly stats: VolatilityStats;
  readonly bucket: VolatilityBucket;
}

function resolveSampleLimits(options: SampleValidationOptions): {
  minSamples: number;
  maxSamples: number;
  nowSeconds?: number;
  maxSampleAgeSeconds: number;
} {
  const minSamples = options.minSamples ?? DEFAULT_MIN_SAMPLES;
  if (!Number.isSafeInteger(minSamples) || minSamples < 2) {
    throw new VolatilityBucketError(
      "INVALID_CONFIG",
      "minSamples must be an integer >= 2",
    );
  }
  const maxSamples = options.maxSamples ?? DEFAULT_MAX_SAMPLES;
  if (
    !Number.isSafeInteger(maxSamples) ||
    maxSamples < minSamples ||
    maxSamples > MAX_CONFIGURED_SAMPLES
  ) {
    throw new VolatilityBucketError(
      "INVALID_CONFIG",
      `maxSamples must be an integer in [${minSamples}, ${MAX_CONFIGURED_SAMPLES}]`,
    );
  }
  const maxSampleAgeSeconds =
    options.maxSampleAgeSeconds ?? DEFAULT_MAX_SAMPLE_AGE_SECONDS;
  if (!Number.isSafeInteger(maxSampleAgeSeconds) || maxSampleAgeSeconds < 1) {
    throw new VolatilityBucketError(
      "INVALID_CONFIG",
      "maxSampleAgeSeconds must be an integer >= 1",
    );
  }
  if (
    options.nowSeconds !== undefined &&
    !isNonNegativeSafeInteger(options.nowSeconds)
  ) {
    throw new VolatilityBucketError(
      "INVALID_CONFIG",
      "nowSeconds must be a non-negative safe integer",
    );
  }
  return {
    minSamples,
    maxSamples,
    nowSeconds: options.nowSeconds,
    maxSampleAgeSeconds,
  };
}

function parseSamplePrice(price: unknown, index: number): bigint {
  if (typeof price !== "string" || !PRICE_PATTERN.test(price)) {
    throw new VolatilityBucketError(
      "INVALID_SAMPLES",
      `sample ${index} price must be a base-10 integer string`,
    );
  }
  let value: bigint;
  try {
    value = BigInt(price);
  } catch (error) {
    throw new VolatilityBucketError(
      "INVALID_SAMPLES",
      `sample ${index} price is not a valid integer`,
      error,
    );
  }
  if (value <= 0n) {
    throw new VolatilityBucketError(
      "INVALID_SAMPLES",
      `sample ${index} price must be positive`,
    );
  }
  return value;
}

function bigintBpsToSafeNumber(value: bigint): number {
  return value > MAX_SAFE_BIGINT ? Number.MAX_SAFE_INTEGER : Number(value);
}

/**
 * Validates an ordered sample window and computes step returns in bps:
 * `floor(|price_i - price_{i-1}| * 10_000 / price_{i-1})`. The classification
 * uses the worst (maximum) step return; mean is the floor of the average.
 */
export function computeVolatilityStats(
  samples: readonly VolatilitySample[],
  options: SampleValidationOptions = {},
): VolatilityStats {
  if (!Array.isArray(samples)) {
    throw new VolatilityBucketError(
      "INVALID_SAMPLES",
      "samples must be an array",
    );
  }
  if (!options || typeof options !== "object") {
    throw new VolatilityBucketError(
      "INVALID_CONFIG",
      "sample validation options must be an object",
    );
  }
  const limits = resolveSampleLimits(options);

  if (samples.length < limits.minSamples) {
    throw new VolatilityBucketError(
      "INSUFFICIENT_SAMPLES",
      `at least ${limits.minSamples} samples are required; received ${samples.length}`,
    );
  }
  if (samples.length > limits.maxSamples) {
    throw new VolatilityBucketError(
      "TOO_MANY_SAMPLES",
      `at most ${limits.maxSamples} samples are allowed; received ${samples.length}`,
    );
  }

  let previousTimestamp = -1;
  let previousPrice = 0n;
  let latestPriceString = "";
  let maxStepBps = 0n;
  let sumStepBps = 0n;

  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index];
    if (!sample || typeof sample !== "object") {
      throw new VolatilityBucketError(
        "INVALID_SAMPLES",
        `sample ${index} must be an object`,
      );
    }
    if (!isNonNegativeSafeInteger(sample.timestamp)) {
      throw new VolatilityBucketError(
        "INVALID_SAMPLES",
        `sample ${index} timestamp must be a non-negative safe integer`,
      );
    }
    if (
      limits.nowSeconds !== undefined &&
      sample.timestamp > limits.nowSeconds
    ) {
      throw new VolatilityBucketError(
        "FUTURE_SAMPLES",
        `sample ${index} timestamp ${sample.timestamp} is after now ${limits.nowSeconds}`,
      );
    }
    if (index > 0 && sample.timestamp <= previousTimestamp) {
      throw new VolatilityBucketError(
        "NON_MONOTONIC_SAMPLES",
        `sample ${index} timestamp ${sample.timestamp} is not strictly after ${previousTimestamp}`,
      );
    }
    const price = parseSamplePrice(sample.price, index);
    if (index > 0) {
      const difference =
        price >= previousPrice ? price - previousPrice : previousPrice - price;
      const stepBps = (difference * BPS_DENOMINATOR) / previousPrice;
      if (stepBps > maxStepBps) maxStepBps = stepBps;
      sumStepBps += stepBps;
    }
    previousTimestamp = sample.timestamp;
    previousPrice = price;
    latestPriceString = sample.price;
  }

  if (limits.nowSeconds !== undefined) {
    const age = limits.nowSeconds - previousTimestamp;
    if (age > limits.maxSampleAgeSeconds) {
      throw new VolatilityBucketError(
        "STALE_SAMPLES",
        `latest sample is ${age}s old; maximum allowed age is ${limits.maxSampleAgeSeconds}s`,
      );
    }
  }

  const stepCount = BigInt(samples.length - 1);
  const meanStepBps = sumStepBps / stepCount;

  return Object.freeze({
    sampleCount: samples.length,
    maxAbsReturnBps: bigintBpsToSafeNumber(maxStepBps),
    meanAbsReturnBps: bigintBpsToSafeNumber(meanStepBps),
    latestPrice: latestPriceString,
    latestTimestamp: previousTimestamp,
  });
}

export function evaluateVolatilityWindow(
  samples: readonly VolatilitySample[],
  options: EvaluateVolatilityWindowOptions = {},
): VolatilityWindowEvaluation {
  if (!options || typeof options !== "object") {
    throw new VolatilityBucketError(
      "INVALID_CONFIG",
      "evaluation options must be an object",
    );
  }
  const thresholds = normalizeVolatilityThresholds(options.thresholds);
  const stats = computeVolatilityStats(samples, options);
  return Object.freeze({
    stats,
    bucket: classifyVolatility(stats.maxAbsReturnBps, thresholds),
  });
}

export type VolatilityProfileSource = "manual" | "samples" | "migrated";

export interface AssetVolatilityProfile {
  readonly asset: string;
  readonly bucket: VolatilityBucket;
  readonly customHaircutBps?: number;
  readonly updatedAt: number;
  readonly updatedBy: string;
  readonly source: VolatilityProfileSource;
}

export interface LegacyAssetRiskProfile {
  readonly assetSymbol: string;
  /** Legacy buckets may be stored in lower/mixed case. */
  readonly bucket: string;
  readonly customHaircutBps?: number | null;
}

export interface VolatilityProfileStore {
  get(
    asset: string,
  ):
    | Promise<AssetVolatilityProfile | undefined>
    | AssetVolatilityProfile
    | undefined;
  set(profile: AssetVolatilityProfile): Promise<void> | void;
  list?():
    | Promise<readonly AssetVolatilityProfile[]>
    | readonly AssetVolatilityProfile[];
}

export interface VolatilitySampleSource {
  fetchSamples(
    asset: string,
    limit: number,
  ): Promise<readonly VolatilitySample[]> | readonly VolatilitySample[];
}

export interface VolatilityBucketConfig {
  readonly thresholds?: Partial<VolatilityThresholds>;
  readonly minSamples?: number;
  readonly maxSamples?: number;
  readonly maxSampleAgeSeconds?: number;
}

export interface ResolvedVolatilityBucketConfig {
  readonly thresholds: VolatilityThresholds;
  readonly minSamples: number;
  readonly maxSamples: number;
  readonly maxSampleAgeSeconds: number;
}

export interface RefreshAssetResult {
  readonly asset: string;
  readonly changed: boolean;
  readonly previousBucket: VolatilityBucket | null;
  readonly bucket: VolatilityBucket;
  readonly stats: VolatilityStats;
  readonly profile: AssetVolatilityProfile;
}

export interface VolatilityBucketMetrics {
  readonly configured: number;
  readonly migrated: number;
  readonly refreshed: number;
  readonly updated: number;
  readonly unchanged: number;
  readonly rejected: number;
}

export type VolatilityBucketEvent =
  | {
      readonly type: "profile_configured";
      readonly asset: string;
      readonly bucket: VolatilityBucket;
      readonly haircutBps: number;
      readonly actor: string;
      readonly at: number;
    }
  | {
      readonly type: "profiles_migrated";
      readonly asset: string;
      readonly bucket: VolatilityBucket;
      readonly haircutBps: number;
      readonly actor: string;
      readonly at: number;
    }
  | {
      readonly type: "bucket_updated";
      readonly asset: string;
      readonly previousBucket: VolatilityBucket | null;
      readonly bucket: VolatilityBucket;
      readonly stats: VolatilityStats;
      readonly actor: string;
      readonly at: number;
    }
  | {
      readonly type: "bucket_unchanged";
      readonly asset: string;
      readonly bucket: VolatilityBucket;
      readonly stats: VolatilityStats;
      readonly actor: string;
      readonly at: number;
    }
  | {
      readonly type: "rejected";
      readonly operation: string;
      readonly asset?: string;
      readonly actor?: string;
      readonly code: VolatilityBucketErrorCode;
      readonly message: string;
      readonly at: number;
    };

export interface VolatilityBucketBindings {
  readonly store?: VolatilityProfileStore;
  readonly sampleSource?: VolatilitySampleSource;
  readonly nowSeconds?: () => number;
  /** Defaults to deny-all; wire an admin predicate explicitly. */
  readonly isAdmin?: (actor: string) => boolean;
  readonly onEvent?: (event: VolatilityBucketEvent) => void;
}

function resolveConfig(
  config: VolatilityBucketConfig = {},
): ResolvedVolatilityBucketConfig {
  if (!config || typeof config !== "object") {
    throw new VolatilityBucketError(
      "INVALID_CONFIG",
      "config must be an object",
    );
  }
  const thresholds = normalizeVolatilityThresholds(config.thresholds);
  const limits = resolveSampleLimits({
    minSamples: config.minSamples,
    maxSamples: config.maxSamples,
    maxSampleAgeSeconds: config.maxSampleAgeSeconds,
  });
  return Object.freeze({
    thresholds,
    minSamples: limits.minSamples,
    maxSamples: limits.maxSamples,
    maxSampleAgeSeconds: limits.maxSampleAgeSeconds,
  });
}

function freezeProfileRecord(
  raw: AssetVolatilityProfile,
  expectedAsset?: string,
): AssetVolatilityProfile {
  if (!raw || typeof raw !== "object") {
    throw new VolatilityBucketError(
      "INVALID_ASSET",
      "profile must be an object",
    );
  }
  const asset = normalizeAssetSymbol(raw.asset);
  if (expectedAsset !== undefined && asset !== expectedAsset) {
    throw new VolatilityBucketError(
      "INVALID_ASSET",
      "profile asset does not match the requested asset",
    );
  }
  const bucket = parseVolatilityBucket(raw.bucket);
  const custom = normalizeCustomHaircutBps(raw.customHaircutBps);
  if (!isNonNegativeSafeInteger(raw.updatedAt)) {
    throw new VolatilityBucketError(
      "INVALID_CONFIG",
      "profile updatedAt must be a non-negative safe integer",
    );
  }
  if (typeof raw.updatedBy !== "string" || raw.updatedBy.trim().length === 0) {
    throw new VolatilityBucketError(
      "INVALID_CONFIG",
      "profile updatedBy must be a non-empty string",
    );
  }
  if (
    raw.source !== "manual" &&
    raw.source !== "samples" &&
    raw.source !== "migrated"
  ) {
    throw new VolatilityBucketError(
      "INVALID_CONFIG",
      "profile source is invalid",
    );
  }
  return Object.freeze({
    asset,
    bucket,
    ...(custom !== undefined ? { customHaircutBps: custom } : {}),
    updatedAt: raw.updatedAt,
    updatedBy: raw.updatedBy,
    source: raw.source,
  });
}

export class InMemoryVolatilityProfileStore implements VolatilityProfileStore {
  private readonly profiles = new Map<string, AssetVolatilityProfile>();

  constructor(initial: readonly AssetVolatilityProfile[] = []) {
    if (!Array.isArray(initial)) {
      throw new VolatilityBucketError(
        "INVALID_CONFIG",
        "initial profiles must be an array",
      );
    }
    for (const profile of initial) {
      const frozen = freezeProfileRecord(profile);
      this.profiles.set(frozen.asset, frozen);
    }
  }

  get(asset: string): Promise<AssetVolatilityProfile | undefined> {
    const normalized = normalizeAssetSymbol(asset);
    return Promise.resolve(this.profiles.get(normalized));
  }

  set(profile: AssetVolatilityProfile): Promise<void> {
    const frozen = freezeProfileRecord(profile);
    this.profiles.set(frozen.asset, frozen);
    return Promise.resolve();
  }

  list(): Promise<readonly AssetVolatilityProfile[]> {
    return Promise.resolve(Object.freeze([...this.profiles.values()]));
  }
}

export class MockVolatilitySampleSource implements VolatilitySampleSource {
  private readonly samples = new Map<string, readonly VolatilitySample[]>();
  private readonly failures = new Map<string, number>();

  constructor(initial: Record<string, readonly VolatilitySample[]> = {}) {
    if (!initial || typeof initial !== "object") {
      throw new VolatilityBucketError(
        "INVALID_CONFIG",
        "initial samples must be an object",
      );
    }
    for (const [asset, list] of Object.entries(initial)) {
      this.setSamples(asset, list);
    }
  }

  setSamples(asset: string, samples: readonly VolatilitySample[]): void {
    if (!Array.isArray(samples)) {
      throw new VolatilityBucketError(
        "INVALID_SAMPLES",
        "mock samples must be an array",
      );
    }
    const normalized = normalizeAssetSymbol(asset);
    const copy = Object.freeze(
      samples.map((sample) =>
        Object.freeze({
          timestamp: sample.timestamp,
          price: sample.price,
        }),
      ),
    );
    this.samples.set(normalized, copy);
  }

  /** Makes the next `times` fetches for `asset` (or '*' for any asset) throw. */
  failNext(asset: string, times = 1): void {
    if (!Number.isSafeInteger(times) || times < 1) {
      throw new VolatilityBucketError(
        "INVALID_CONFIG",
        "failNext times must be an integer >= 1",
      );
    }
    const key = asset === "*" ? "*" : normalizeAssetSymbol(asset);
    this.failures.set(key, (this.failures.get(key) ?? 0) + times);
  }

  fetchSamples(
    asset: string,
    limit: number,
  ): Promise<readonly VolatilitySample[]> {
    const normalized = normalizeAssetSymbol(asset);
    const remaining = this.failures.get(normalized) ?? 0;
    if (remaining > 0) {
      this.failures.set(normalized, remaining - 1);
      return Promise.reject(
        new VolatilityBucketError(
          "SAMPLE_SOURCE_FAILED",
          `mock sample source failure for ${normalized}`,
        ),
      );
    }
    const wildcard = this.failures.get("*") ?? 0;
    if (wildcard > 0) {
      this.failures.set("*", wildcard - 1);
      return Promise.reject(
        new VolatilityBucketError(
          "SAMPLE_SOURCE_FAILED",
          `mock sample source failure for ${normalized}`,
        ),
      );
    }
    const list = this.samples.get(normalized) ?? [];
    return Promise.resolve(Object.freeze(list.slice(0, Math.max(0, limit))));
  }
}

export interface MockVolatilityBucketOptions {
  readonly nowSeconds?: () => number;
  readonly adminActors?: readonly string[];
  readonly profiles?: readonly AssetVolatilityProfile[];
  readonly samples?: Record<string, readonly VolatilitySample[]>;
}

export interface MockVolatilityBucketBindings extends VolatilityBucketBindings {
  readonly store: InMemoryVolatilityProfileStore;
  readonly sampleSource: MockVolatilitySampleSource;
  readonly nowSeconds: () => number;
  readonly isAdmin: (actor: string) => boolean;
  readonly onEvent: (event: VolatilityBucketEvent) => void;
  readonly events: VolatilityBucketEvent[];
}

/**
 * Builds self-contained fake bindings for tests and local migration drills.
 * Admin authorization uses an explicit actor list (defaults to ['admin']).
 */
export function createMockVolatilityBucketBindings(
  options: MockVolatilityBucketOptions = {},
): MockVolatilityBucketBindings {
  if (!options || typeof options !== "object") {
    throw new VolatilityBucketError(
      "INVALID_CONFIG",
      "mock binding options must be an object",
    );
  }
  if (
    options.nowSeconds !== undefined &&
    typeof options.nowSeconds !== "function"
  ) {
    throw new VolatilityBucketError(
      "INVALID_CONFIG",
      "nowSeconds must be a function",
    );
  }
  const events: VolatilityBucketEvent[] = [];
  const admins = new Set<string>();
  for (const actor of options.adminActors ?? ["admin"]) {
    if (typeof actor === "string" && actor.trim().length > 0) admins.add(actor);
  }
  const store = new InMemoryVolatilityProfileStore(options.profiles ?? []);
  const sampleSource = new MockVolatilitySampleSource(options.samples ?? {});
  const nowSeconds = options.nowSeconds ?? (() => 1_000);
  return {
    store,
    sampleSource,
    nowSeconds,
    isAdmin: (actor: string) => admins.has(actor),
    events,
    onEvent: (event: VolatilityBucketEvent) => {
      events.push(event);
    },
  };
}

interface RawVolatilityMetrics {
  configured: number;
  migrated: number;
  refreshed: number;
  updated: number;
  unchanged: number;
  rejected: number;
}

export class VolatilityBucketService {
  private readonly config: ResolvedVolatilityBucketConfig;
  private readonly store: VolatilityProfileStore;
  private readonly sampleSource?: VolatilitySampleSource;
  private readonly nowSeconds: () => number;
  private readonly isAdmin: (actor: string) => boolean;
  private readonly onEvent?: (event: VolatilityBucketEvent) => void;
  private readonly rawMetrics: RawVolatilityMetrics = {
    configured: 0,
    migrated: 0,
    refreshed: 0,
    updated: 0,
    unchanged: 0,
    rejected: 0,
  };

  constructor(
    config: VolatilityBucketConfig = {},
    bindings: VolatilityBucketBindings = {},
  ) {
    this.config = resolveConfig(config);
    if (!bindings || typeof bindings !== "object") {
      throw new VolatilityBucketError(
        "INVALID_CONFIG",
        "bindings must be an object",
      );
    }
    if (
      bindings.store !== undefined &&
      (typeof bindings.store !== "object" ||
        typeof bindings.store.get !== "function" ||
        typeof bindings.store.set !== "function")
    ) {
      throw new VolatilityBucketError(
        "INVALID_CONFIG",
        "store binding must implement get/set",
      );
    }
    if (
      bindings.sampleSource !== undefined &&
      (typeof bindings.sampleSource !== "object" ||
        typeof bindings.sampleSource.fetchSamples !== "function")
    ) {
      throw new VolatilityBucketError(
        "INVALID_CONFIG",
        "sampleSource binding must implement fetchSamples",
      );
    }
    if (
      bindings.nowSeconds !== undefined &&
      typeof bindings.nowSeconds !== "function"
    ) {
      throw new VolatilityBucketError(
        "INVALID_CONFIG",
        "nowSeconds must be a function",
      );
    }
    if (
      bindings.isAdmin !== undefined &&
      typeof bindings.isAdmin !== "function"
    ) {
      throw new VolatilityBucketError(
        "INVALID_CONFIG",
        "isAdmin must be a function",
      );
    }
    if (
      bindings.onEvent !== undefined &&
      typeof bindings.onEvent !== "function"
    ) {
      throw new VolatilityBucketError(
        "INVALID_CONFIG",
        "onEvent must be a function",
      );
    }
    this.store = bindings.store ?? new InMemoryVolatilityProfileStore();
    this.sampleSource = bindings.sampleSource;
    this.nowSeconds =
      bindings.nowSeconds ?? (() => Math.floor(Date.now() / 1_000));
    this.isAdmin = bindings.isAdmin ?? (() => false);
    this.onEvent = bindings.onEvent;
  }

  getConfig(): ResolvedVolatilityBucketConfig {
    return this.config;
  }

  getMetrics(): VolatilityBucketMetrics {
    return Object.freeze({
      configured: this.rawMetrics.configured,
      migrated: this.rawMetrics.migrated,
      refreshed: this.rawMetrics.refreshed,
      updated: this.rawMetrics.updated,
      unchanged: this.rawMetrics.unchanged,
      rejected: this.rawMetrics.rejected,
    });
  }

  evaluateSamples(
    samples: readonly VolatilitySample[],
  ): VolatilityWindowEvaluation {
    const now = this.readClock();
    return evaluateVolatilityWindow(samples, {
      thresholds: this.config.thresholds,
      minSamples: this.config.minSamples,
      maxSamples: this.config.maxSamples,
      nowSeconds: now,
      maxSampleAgeSeconds: this.config.maxSampleAgeSeconds,
    });
  }

  async configureAsset(
    asset: string,
    bucket: VolatilityBucket | string,
    options: {
      readonly actor: string;
      readonly customHaircutBps?: number | null;
    },
  ): Promise<AssetVolatilityProfile> {
    let normalizedAsset: string | undefined;
    let actor: unknown;
    try {
      actor = options?.actor;
      normalizedAsset = normalizeAssetSymbol(asset);
      const authorizedActor = this.authorize(
        actor,
        "configure",
        normalizedAsset,
      );
      const parsedBucket = parseVolatilityBucket(bucket);
      const custom = normalizeCustomHaircutBps(options?.customHaircutBps);
      const at = this.readClock();
      const profile: AssetVolatilityProfile = Object.freeze({
        asset: normalizedAsset,
        bucket: parsedBucket,
        ...(custom !== undefined ? { customHaircutBps: custom } : {}),
        updatedAt: at,
        updatedBy: authorizedActor,
        source: "manual",
      });
      await this.writeProfile(profile);
      this.rawMetrics.configured += 1;
      this.emit({
        type: "profile_configured",
        asset: normalizedAsset,
        bucket: parsedBucket,
        haircutBps: resolveHaircutBps(parsedBucket, custom),
        actor: authorizedActor,
        at,
      });
      return profile;
    } catch (error) {
      this.fail(
        "configure",
        normalizedAsset ?? (typeof asset === "string" ? asset : undefined),
        actor,
        error,
        "STORE_FAILED",
      );
    }
  }

  async migrateLegacyProfiles(
    profiles: readonly LegacyAssetRiskProfile[],
    actor: string,
  ): Promise<readonly AssetVolatilityProfile[]> {
    let migratedAsset: string | undefined;
    try {
      const authorizedActor = this.authorize(actor, "migrate");
      if (!Array.isArray(profiles)) {
        throw new VolatilityBucketError(
          "INVALID_LEGACY_PROFILE",
          "legacy profiles must be an array",
        );
      }
      const at = this.readClock();
      const seen = new Set<string>();
      const prepared: AssetVolatilityProfile[] = [];

      for (let index = 0; index < profiles.length; index += 1) {
        const legacy = profiles[index];
        if (!legacy || typeof legacy !== "object") {
          throw new VolatilityBucketError(
            "INVALID_LEGACY_PROFILE",
            `legacy profile ${index} must be an object`,
          );
        }
        let asset: string;
        try {
          asset = normalizeAssetSymbol(legacy.assetSymbol);
        } catch (error) {
          throw new VolatilityBucketError(
            "INVALID_LEGACY_PROFILE",
            `legacy profile ${index} has invalid assetSymbol: ${errorMessage(error)}`,
            error,
          );
        }
        migratedAsset = asset;
        if (seen.has(asset)) {
          throw new VolatilityBucketError(
            "INVALID_LEGACY_PROFILE",
            `duplicate legacy profile for asset ${asset}`,
          );
        }
        seen.add(asset);

        let bucket: VolatilityBucket;
        try {
          bucket = parseVolatilityBucket(legacy.bucket);
        } catch (error) {
          throw new VolatilityBucketError(
            "INVALID_LEGACY_PROFILE",
            `legacy profile ${index} for ${asset} has invalid bucket: ${errorMessage(error)}`,
            error,
          );
        }
        let custom: number | undefined;
        try {
          custom = normalizeCustomHaircutBps(legacy.customHaircutBps);
        } catch (error) {
          throw new VolatilityBucketError(
            "INVALID_LEGACY_PROFILE",
            `legacy profile ${index} for ${asset} has invalid customHaircutBps: ${errorMessage(error)}`,
            error,
          );
        }
        prepared.push(
          Object.freeze({
            asset,
            bucket,
            ...(custom !== undefined ? { customHaircutBps: custom } : {}),
            updatedAt: at,
            updatedBy: authorizedActor,
            source: "migrated",
          }),
        );
      }

      const written: AssetVolatilityProfile[] = [];
      for (const profile of prepared) {
        migratedAsset = profile.asset;
        await this.writeProfile(profile);
        this.rawMetrics.migrated += 1;
        this.emit({
          type: "profiles_migrated",
          asset: profile.asset,
          bucket: profile.bucket,
          haircutBps: resolveHaircutBps(
            profile.bucket,
            profile.customHaircutBps,
          ),
          actor: authorizedActor,
          at: profile.updatedAt,
        });
        written.push(profile);
      }
      return Object.freeze(written);
    } catch (error) {
      this.fail("migrate", migratedAsset, actor, error, "STORE_FAILED");
    }
  }

  async refreshAsset(
    asset: string,
    actor: string,
  ): Promise<RefreshAssetResult> {
    let normalizedAsset: string | undefined;
    try {
      normalizedAsset = normalizeAssetSymbol(asset);
      const authorizedActor = this.authorize(actor, "refresh", normalizedAsset);
      if (!this.sampleSource) {
        throw new VolatilityBucketError(
          "NO_SAMPLE_SOURCE",
          "refreshAsset requires a sampleSource binding",
        );
      }
      let samples: readonly VolatilitySample[];
      try {
        samples = await this.sampleSource.fetchSamples(
          normalizedAsset,
          this.config.maxSamples,
        );
      } catch (error) {
        if (
          error instanceof VolatilityBucketError &&
          error.code === "SAMPLE_SOURCE_FAILED"
        )
          throw error;
        throw new VolatilityBucketError(
          "SAMPLE_SOURCE_FAILED",
          `sample source failed for ${normalizedAsset}: ${errorMessage(error)}`,
          error,
        );
      }
      if (!Array.isArray(samples)) {
        throw new VolatilityBucketError(
          "SAMPLE_SOURCE_FAILED",
          `sample source returned non-array samples for ${normalizedAsset}`,
        );
      }
      const at = this.readClock();
      const evaluation = evaluateVolatilityWindow(samples, {
        thresholds: this.config.thresholds,
        minSamples: this.config.minSamples,
        maxSamples: this.config.maxSamples,
        nowSeconds: at,
        maxSampleAgeSeconds: this.config.maxSampleAgeSeconds,
      });
      const existing = await this.readProfile(normalizedAsset);
      const previousBucket = existing?.bucket ?? null;
      const changed =
        existing === undefined || existing.bucket !== evaluation.bucket;
      let profile: AssetVolatilityProfile;

      if (existing === undefined) {
        profile = Object.freeze({
          asset: normalizedAsset,
          bucket: evaluation.bucket,
          updatedAt: at,
          updatedBy: authorizedActor,
          source: "samples",
        });
        await this.writeProfile(profile);
      } else if (changed) {
        profile = Object.freeze({
          asset: normalizedAsset,
          bucket: evaluation.bucket,
          ...(existing.customHaircutBps !== undefined
            ? { customHaircutBps: existing.customHaircutBps }
            : {}),
          updatedAt: at,
          updatedBy: authorizedActor,
          source: "samples",
        });
        await this.writeProfile(profile);
      } else {
        profile = existing;
      }

      this.rawMetrics.refreshed += 1;
      if (changed) {
        this.rawMetrics.updated += 1;
        this.emit({
          type: "bucket_updated",
          asset: normalizedAsset,
          previousBucket,
          bucket: evaluation.bucket,
          stats: evaluation.stats,
          actor: authorizedActor,
          at,
        });
      } else {
        this.rawMetrics.unchanged += 1;
        this.emit({
          type: "bucket_unchanged",
          asset: normalizedAsset,
          bucket: evaluation.bucket,
          stats: evaluation.stats,
          actor: authorizedActor,
          at,
        });
      }

      return Object.freeze({
        asset: normalizedAsset,
        changed,
        previousBucket,
        bucket: evaluation.bucket,
        stats: evaluation.stats,
        profile,
      });
    } catch (error) {
      this.fail(
        "refresh",
        normalizedAsset ?? (typeof asset === "string" ? asset : undefined),
        actor,
        error,
        "STORE_FAILED",
      );
    }
  }

  async getProfile(asset: string): Promise<AssetVolatilityProfile | undefined> {
    let normalizedAsset: string | undefined;
    try {
      normalizedAsset = normalizeAssetSymbol(asset);
      return await this.readProfile(normalizedAsset);
    } catch (error) {
      this.fail(
        "get_profile",
        normalizedAsset ?? (typeof asset === "string" ? asset : undefined),
        undefined,
        error,
        "STORE_FAILED",
      );
    }
  }

  async listProfiles(): Promise<readonly AssetVolatilityProfile[]> {
    try {
      if (typeof this.store.list !== "function") {
        throw new VolatilityBucketError(
          "STORE_FAILED",
          "profile store does not support list()",
        );
      }
      let rawList: readonly AssetVolatilityProfile[];
      try {
        rawList = await this.store.list();
      } catch (error) {
        throw new VolatilityBucketError(
          "STORE_FAILED",
          `profile store list failed: ${errorMessage(error)}`,
          error,
        );
      }
      if (!Array.isArray(rawList)) {
        throw new VolatilityBucketError(
          "STORE_FAILED",
          "profile store list returned a non-array",
        );
      }
      const profiles: AssetVolatilityProfile[] = [];
      for (const raw of rawList) {
        try {
          profiles.push(freezeProfileRecord(raw));
        } catch (error) {
          if (
            error instanceof VolatilityBucketError &&
            error.code === "STORE_FAILED"
          )
            throw error;
          throw new VolatilityBucketError(
            "STORE_FAILED",
            `profile store returned an invalid record: ${errorMessage(error)}`,
            error,
          );
        }
      }
      return Object.freeze(profiles);
    } catch (error) {
      this.fail("list", undefined, undefined, error, "STORE_FAILED");
    }
  }

  async getHaircutBps(asset: string): Promise<number> {
    let normalizedAsset: string | undefined;
    try {
      normalizedAsset = normalizeAssetSymbol(asset);
      const profile = await this.readProfile(normalizedAsset);
      if (!profile) return HAIRCUT_BPS[VolatilityBucket.EXTREME];
      return resolveHaircutBps(profile.bucket, profile.customHaircutBps);
    } catch (error) {
      this.fail(
        "get_haircut",
        normalizedAsset ?? (typeof asset === "string" ? asset : undefined),
        undefined,
        error,
        "STORE_FAILED",
      );
    }
  }

  async applyHaircut(asset: string, rawValue: bigint): Promise<bigint> {
    let normalizedAsset: string | undefined;
    try {
      if (typeof rawValue !== "bigint" || rawValue < 0n) {
        throw new VolatilityBucketError(
          "INVALID_AMOUNT",
          "rawValue must be a non-negative bigint",
        );
      }
      normalizedAsset = normalizeAssetSymbol(asset);
      const haircutBps = await this.getHaircutInternals(normalizedAsset);
      return applyHaircutToValue(rawValue, haircutBps);
    } catch (error) {
      this.fail(
        "apply_haircut",
        normalizedAsset ?? (typeof asset === "string" ? asset : undefined),
        undefined,
        error,
        "STORE_FAILED",
      );
    }
  }

  private async getHaircutInternals(normalizedAsset: string): Promise<number> {
    const profile = await this.readProfile(normalizedAsset);
    if (!profile) return HAIRCUT_BPS[VolatilityBucket.EXTREME];
    return resolveHaircutBps(profile.bucket, profile.customHaircutBps);
  }

  private async readProfile(
    normalizedAsset: string,
  ): Promise<AssetVolatilityProfile | undefined> {
    let raw: AssetVolatilityProfile | undefined;
    try {
      raw = await this.store.get(normalizedAsset);
    } catch (error) {
      throw new VolatilityBucketError(
        "STORE_FAILED",
        `profile store read failed for ${normalizedAsset}: ${errorMessage(error)}`,
        error,
      );
    }
    if (raw === undefined || raw === null) return undefined;
    try {
      return freezeProfileRecord(raw, normalizedAsset);
    } catch (error) {
      if (
        error instanceof VolatilityBucketError &&
        error.code === "STORE_FAILED"
      )
        throw error;
      throw new VolatilityBucketError(
        "STORE_FAILED",
        `profile store returned an invalid record for ${normalizedAsset}: ${errorMessage(error)}`,
        error,
      );
    }
  }

  private async writeProfile(profile: AssetVolatilityProfile): Promise<void> {
    try {
      await this.store.set(profile);
    } catch (error) {
      throw new VolatilityBucketError(
        "STORE_FAILED",
        `profile store write failed for ${profile.asset}: ${errorMessage(error)}`,
        error,
      );
    }
  }

  private authorize(actor: unknown, operation: string, asset?: string): string {
    const normalizedActor = typeof actor === "string" ? actor : "";
    let allowed = false;
    if (normalizedActor.trim().length > 0) {
      try {
        allowed = this.isAdmin(normalizedActor) === true;
      } catch {
        allowed = false;
      }
    }
    if (allowed) return normalizedActor;
    throw new VolatilityBucketError(
      "UNAUTHORIZED",
      `${operation}${asset ? ` for ${asset}` : ""} requires an authorised admin actor`,
    );
  }

  private readClock(): number {
    let value: number;
    try {
      value = this.nowSeconds();
    } catch (error) {
      throw new VolatilityBucketError(
        "INVALID_CONFIG",
        `nowSeconds threw: ${errorMessage(error)}`,
        error,
      );
    }
    if (!isNonNegativeSafeInteger(value)) {
      throw new VolatilityBucketError(
        "INVALID_CONFIG",
        "nowSeconds must return a non-negative safe integer",
      );
    }
    return value;
  }

  private safeNow(): number {
    try {
      return this.readClock();
    } catch {
      return 0;
    }
  }

  private fail(
    operation: string,
    asset: string | undefined,
    actor: unknown,
    error: unknown,
    fallbackCode: VolatilityBucketErrorCode,
  ): never {
    const normalized =
      error instanceof VolatilityBucketError
        ? error
        : new VolatilityBucketError(fallbackCode, errorMessage(error), error);
    this.rawMetrics.rejected += 1;
    this.emit({
      type: "rejected",
      operation,
      ...(asset !== undefined ? { asset } : {}),
      ...(typeof actor === "string" ? { actor } : {}),
      code: normalized.code,
      message: normalized.message,
      at: this.safeNow(),
    });
    throw normalized;
  }

  private emit(event: VolatilityBucketEvent): void {
    if (!this.onEvent) return;
    try {
      this.onEvent(event);
    } catch {
      // observability hooks are isolated from state transitions
    }
  }
}
