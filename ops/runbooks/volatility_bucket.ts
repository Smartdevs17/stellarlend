/**
 * Operator entry point for volatility bucket migration and refreshes (#1916);
 * delegates all classification, authorization and persistence to the shared service.
 */

import {
  UNKNOWN_ASSET_HAIRCUT_BPS,
  VolatilityBucketError,
  VolatilityBucketService,
  normalizeAssetSymbol,
  resolveHaircutBps,
  type AssetVolatilityProfile,
  type LegacyAssetRiskProfile,
  type RefreshAssetResult,
  type VolatilityBucket,
  type VolatilityBucketBindings,
  type VolatilityBucketConfig,
  type VolatilitySample,
  type VolatilityStats,
} from "../../contracts/migration/volatility_bucket/index";

export {
  DEFAULT_MAX_SAMPLES,
  DEFAULT_MAX_SAMPLE_AGE_SECONDS,
  DEFAULT_MIN_SAMPLES,
  DEFAULT_VOLATILITY_THRESHOLDS,
  HAIRCUT_BPS,
  InMemoryVolatilityProfileStore,
  MockVolatilitySampleSource,
  UNKNOWN_ASSET_HAIRCUT_BPS,
  VolatilityBucket,
  VolatilityBucketError,
  VolatilityBucketService,
  applyHaircutToValue,
  classifyVolatility,
  computeVolatilityStats,
  createMockVolatilityBucketBindings,
  evaluateVolatilityWindow,
  normalizeAssetSymbol,
  normalizeCustomHaircutBps,
  normalizeVolatilityThresholds,
  resolveHaircutBps,
} from "../../contracts/migration/volatility_bucket/index";

export interface VolatilityBucketRunbookOptions {
  /** Admin actor used for every mutation; authorization is enforced by the service. */
  readonly actor: string;
  readonly config?: VolatilityBucketConfig;
  readonly bindings?: VolatilityBucketBindings;
  /** Reuse an existing service when the caller already owns its bindings. */
  readonly service?: VolatilityBucketService;
}

export interface VolatilityBucketStatusView {
  readonly asset: string;
  readonly profile: AssetVolatilityProfile | undefined;
  readonly haircutBps: number;
}

export interface VolatilityBucketPreview {
  readonly asset: string;
  readonly bucket: VolatilityBucket;
  readonly haircutBps: number;
  readonly stats: VolatilityStats;
}

export class VolatilityBucketRunbook {
  readonly service: VolatilityBucketService;
  private readonly actor: string;

  constructor(options: VolatilityBucketRunbookOptions) {
    if (!options || typeof options !== "object") {
      throw new VolatilityBucketError(
        "INVALID_CONFIG",
        "runbook options must be an object",
      );
    }
    if (
      typeof options.actor !== "string" ||
      options.actor.trim().length === 0
    ) {
      throw new VolatilityBucketError(
        "INVALID_CONFIG",
        "runbook actor must be a non-empty string",
      );
    }
    if (
      options.service !== undefined &&
      !(options.service instanceof VolatilityBucketService)
    ) {
      throw new VolatilityBucketError(
        "INVALID_CONFIG",
        "service must be a VolatilityBucketService",
      );
    }
    this.actor = options.actor;
    this.service =
      options.service ??
      new VolatilityBucketService(options.config ?? {}, options.bindings ?? {});
  }

  async status(asset: string): Promise<VolatilityBucketStatusView> {
    const normalizedAsset = normalizeAssetSymbol(asset);
    const profile = await this.service.getProfile(normalizedAsset);
    const haircutBps = profile
      ? resolveHaircutBps(profile.bucket, profile.customHaircutBps)
      : UNKNOWN_ASSET_HAIRCUT_BPS;
    return Object.freeze({ asset: normalizedAsset, profile, haircutBps });
  }

  async statusAll(
    assets: readonly string[],
  ): Promise<readonly VolatilityBucketStatusView[]> {
    if (!Array.isArray(assets)) {
      throw new VolatilityBucketError(
        "INVALID_CONFIG",
        "assets must be an array",
      );
    }
    const views: VolatilityBucketStatusView[] = [];
    for (const asset of assets) {
      views.push(await this.status(asset));
    }
    return Object.freeze(views);
  }

  async listProfiles(): Promise<readonly AssetVolatilityProfile[]> {
    return this.service.listProfiles();
  }

  async setBucket(
    asset: string,
    bucket: VolatilityBucket | string,
    customHaircutBps?: number | null,
  ): Promise<AssetVolatilityProfile> {
    return this.service.configureAsset(asset, bucket, {
      actor: this.actor,
      ...(customHaircutBps !== undefined ? { customHaircutBps } : {}),
    });
  }

  async refresh(asset: string): Promise<RefreshAssetResult> {
    return this.service.refreshAsset(asset, this.actor);
  }

  async refreshAll(
    assets: readonly string[],
  ): Promise<readonly RefreshAssetResult[]> {
    if (!Array.isArray(assets)) {
      throw new VolatilityBucketError(
        "INVALID_CONFIG",
        "assets must be an array",
      );
    }
    const results: RefreshAssetResult[] = [];
    for (const asset of assets) {
      results.push(await this.service.refreshAsset(asset, this.actor));
    }
    return Object.freeze(results);
  }

  async migrateLegacy(
    profiles: readonly LegacyAssetRiskProfile[],
  ): Promise<readonly AssetVolatilityProfile[]> {
    return this.service.migrateLegacyProfiles(profiles, this.actor);
  }

  preview(
    asset: string,
    samples: readonly VolatilitySample[],
  ): VolatilityBucketPreview {
    const normalizedAsset = normalizeAssetSymbol(asset);
    const evaluation = this.service.evaluateSamples(samples);
    return Object.freeze({
      asset: normalizedAsset,
      bucket: evaluation.bucket,
      haircutBps: resolveHaircutBps(evaluation.bucket),
      stats: evaluation.stats,
    });
  }
}

export function createVolatilityBucketRunbook(
  options: VolatilityBucketRunbookOptions,
): VolatilityBucketRunbook {
  return new VolatilityBucketRunbook(options);
}
