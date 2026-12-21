import logger from '../../utils/logger';

export interface RegionConfig {
  region: string;
  endpoint: string;
  weight: number;
  enabled: boolean;
}

export interface RiskWeightBucket {
  bucketId: string;
  minWeight: number;
  maxWeight: number;
  regions: string[];
  routingStrategy: 'round-robin' | 'weighted' | 'least-loaded';
}

export interface RoutingDecision {
  region: string;
  endpoint: string;
  bucket: string;
  decidedAt: number;
}

class RegionRouterService {
  private regions: Map<string, RegionConfig> = new Map();
  private buckets: Map<string, RiskWeightBucket> = new Map();
  private roundRobinCounters: Map<string, number> = new Map();

  constructor() {
    this.initializeDefaultRegions();
    this.initializeDefaultBuckets();
  }

  private initializeDefaultRegions(): void {
    const defaultRegions: RegionConfig[] = [
      { region: 'us-east-1', endpoint: 'https://us-east-1.stellarlend.io', weight: 100, enabled: true },
      { region: 'eu-west-1', endpoint: 'https://eu-west-1.stellarlend.io', weight: 80, enabled: true },
      { region: 'ap-southeast-1', endpoint: 'https://ap-southeast-1.stellarlend.io', weight: 60, enabled: true },
    ];

    for (const region of defaultRegions) {
      this.regions.set(region.region, region);
    }
  }

  private initializeDefaultBuckets(): void {
    const defaultBuckets: RiskWeightBucket[] = [
      {
        bucketId: 'low-risk',
        minWeight: 0,
        maxWeight: 3000,
        regions: ['us-east-1', 'eu-west-1', 'ap-southeast-1'],
        routingStrategy: 'round-robin',
      },
      {
        bucketId: 'medium-risk',
        minWeight: 3001,
        maxWeight: 7000,
        regions: ['us-east-1', 'eu-west-1'],
        routingStrategy: 'weighted',
      },
      {
        bucketId: 'high-risk',
        minWeight: 7001,
        maxWeight: 10000,
        regions: ['us-east-1'],
        routingStrategy: 'least-loaded',
      },
    ];

    for (const bucket of defaultBuckets) {
      this.buckets.set(bucket.bucketId, bucket);
      this.roundRobinCounters.set(bucket.bucketId, 0);
    }
  }

  route(riskWeight: number): RoutingDecision {
    const bucket = this.selectBucket(riskWeight);
    
    if (!bucket) {
      logger.warn('No bucket found for risk weight, using default', { riskWeight });
      const defaultRegion = this.regions.get('us-east-1')!;
      return {
        region: defaultRegion.region,
        endpoint: defaultRegion.endpoint,
        bucket: 'default',
        decidedAt: Date.now(),
      };
    }

    const region = this.selectRegion(bucket);
    const regionConfig = this.regions.get(region)!;

    const decision: RoutingDecision = {
      region: regionConfig.region,
      endpoint: regionConfig.endpoint,
      bucket: bucket.bucketId,
      decidedAt: Date.now(),
    };

    logger.debug('Routing decision made', { riskWeight, decision });
    return decision;
  }

  private selectBucket(riskWeight: number): RiskWeightBucket | null {
    for (const bucket of this.buckets.values()) {
      if (riskWeight >= bucket.minWeight && riskWeight <= bucket.maxWeight) {
        return bucket;
      }
    }
    return null;
  }

  private selectRegion(bucket: RiskWeightBucket): string {
    const availableRegions = bucket.regions.filter((r) => {
      const region = this.regions.get(r);
      return region && region.enabled;
    });

    if (availableRegions.length === 0) {
      return 'us-east-1';
    }

    switch (bucket.routingStrategy) {
      case 'round-robin':
        return this.roundRobinSelect(bucket.bucketId, availableRegions);
      case 'weighted':
        return this.weightedSelect(availableRegions);
      case 'least-loaded':
        return this.leastLoadedSelect(availableRegions);
      default:
        return availableRegions[0];
    }
  }

  private roundRobinSelect(bucketId: string, regions: string[]): string {
    const counter = this.roundRobinCounters.get(bucketId) || 0;
    const selected = regions[counter % regions.length];
    this.roundRobinCounters.set(bucketId, counter + 1);
    return selected;
  }

  private weightedSelect(regions: string[]): string {
    const totalWeight = regions.reduce((sum, r) => {
      const region = this.regions.get(r);
      return sum + (region?.weight || 0);
    }, 0);

    let random = Math.random() * totalWeight;
    
    for (const r of regions) {
      const region = this.regions.get(r);
      if (region) {
        random -= region.weight;
        if (random <= 0) {
          return r;
        }
      }
    }

    return regions[0];
  }

  private leastLoadedSelect(regions: string[]): string {
    return regions[0];
  }

  addBucket(bucket: RiskWeightBucket): void {
    this.buckets.set(bucket.bucketId, bucket);
    this.roundRobinCounters.set(bucket.bucketId, 0);
    logger.info('Risk weight bucket added', { bucketId: bucket.bucketId });
  }

  updateBucket(bucketId: string, updates: Partial<RiskWeightBucket>): void {
    const existing = this.buckets.get(bucketId);
    if (!existing) {
      throw new Error(`Bucket ${bucketId} not found`);
    }

    this.buckets.set(bucketId, { ...existing, ...updates });
    logger.info('Risk weight bucket updated', { bucketId, updates });
  }

  getBucket(bucketId: string): RiskWeightBucket | null {
    return this.buckets.get(bucketId) || null;
  }

  getAllBuckets(): RiskWeightBucket[] {
    return Array.from(this.buckets.values());
  }

  addRegion(region: RegionConfig): void {
    this.regions.set(region.region, region);
    logger.info('Region added', { region: region.region });
  }

  updateRegion(regionName: string, updates: Partial<RegionConfig>): void {
    const existing = this.regions.get(regionName);
    if (!existing) {
      throw new Error(`Region ${regionName} not found`);
    }

    this.regions.set(regionName, { ...existing, ...updates });
    logger.info('Region updated', { region: regionName, updates });
  }

  getRegion(regionName: string): RegionConfig | null {
    return this.regions.get(regionName) || null;
  }

  getAllRegions(): RegionConfig[] {
    return Array.from(this.regions.values());
  }
}

export const regionRouterService = new RegionRouterService();
