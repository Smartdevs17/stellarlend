import { redisCacheService } from '../redisCache.service';
import { dynamicLiquidationService } from '../risk-engine/dynamicLiquidation.service';
import logger from '../../utils/logger';

export interface CollateralFactorExposure {
  asset: string;
  baseFactor: number;
  adjustedFactor: number;
  volatilityAdjustment: number;
  effectiveAt: string;
  exposedAt: string;
}

export interface SelfServeFlowConfig {
  minCollateralFactor: number;
  maxCollateralFactor: number;
  allowedAssets: string[];
  requiresApproval: boolean;
}

class CollateralFactorExposureService {
  private readonly cachePrefix = 'collateral:factor';
  private readonly cacheTtlSeconds = 300;

  private selfServeConfig: SelfServeFlowConfig = {
    minCollateralFactor: 5000,
    maxCollateralFactor: 9000,
    allowedAssets: ['XLM', 'USDC', 'BTC', 'ETH', 'AQUA', 'yXLM'],
    requiresApproval: false,
  };

  async getCollateralFactor(asset: string): Promise<CollateralFactorExposure> {
    const cacheKey = redisCacheService.buildKey(this.cachePrefix, asset);
    const cached = await redisCacheService.get<CollateralFactorExposure>(cacheKey);

    if (cached) {
      return cached;
    }

    const adjustedLtv = await dynamicLiquidationService.getVolatilityAdjustedLtv(asset);
    const baseFactor = adjustedLtv.currentLtv;
    const adjustedFactor = adjustedLtv.recommendedLtv;
    const volatilityAdjustment = baseFactor - adjustedFactor;

    const exposure: CollateralFactorExposure = {
      asset,
      baseFactor,
      adjustedFactor,
      volatilityAdjustment,
      effectiveAt: new Date().toISOString(),
      exposedAt: new Date().toISOString(),
    };

    await redisCacheService.set(cacheKey, exposure, this.cacheTtlSeconds);
    logger.info('Collateral factor exposed', { asset, adjustedFactor });

    return exposure;
  }

  async getAllFactors(): Promise<CollateralFactorExposure[]> {
    const assets = this.selfServeConfig.allowedAssets;
    const factors = await Promise.all(
      assets.map((asset) => this.getCollateralFactor(asset))
    );
    return factors;
  }

  getSelfServeConfig(): SelfServeFlowConfig {
    return { ...this.selfServeConfig };
  }

  updateSelfServeConfig(config: Partial<SelfServeFlowConfig>): SelfServeFlowConfig {
    this.selfServeConfig = {
      ...this.selfServeConfig,
      ...config,
    };

    logger.info('Self-serve flow config updated', { config: this.selfServeConfig });
    return this.selfServeConfig;
  }

  validateFactorForSelfServe(asset: string, proposedFactor: number): {
    valid: boolean;
    reason?: string;
  } {
    if (!this.selfServeConfig.allowedAssets.includes(asset)) {
      return {
        valid: false,
        reason: `Asset ${asset} is not enabled for self-serve flows`,
      };
    }

    if (
      proposedFactor < this.selfServeConfig.minCollateralFactor ||
      proposedFactor > this.selfServeConfig.maxCollateralFactor
    ) {
      return {
        valid: false,
        reason: `Proposed factor ${proposedFactor} is outside allowed range [${this.selfServeConfig.minCollateralFactor}, ${this.selfServeConfig.maxCollateralFactor}]`,
      };
    }

    return { valid: true };
  }

  async clearCache(asset?: string): Promise<void> {
    if (asset) {
      const cacheKey = redisCacheService.buildKey(this.cachePrefix, asset);
      await redisCacheService.del(cacheKey);
    } else {
      const assets = this.selfServeConfig.allowedAssets;
      await Promise.all(
        assets.map((a) =>
          redisCacheService.del(redisCacheService.buildKey(this.cachePrefix, a))
        )
      );
    }
  }
}

export const collateralFactorExposureService = new CollateralFactorExposureService();
