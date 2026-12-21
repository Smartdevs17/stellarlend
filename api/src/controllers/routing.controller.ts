import { Request, Response } from 'express';
import { regionRouterService } from '../services/routing/region-router.service';
import { ValidationError } from '../utils/errors';

class RoutingController {
  async routeRequest(req: Request, res: Response): Promise<void> {
    try {
      const { riskWeight } = req.body as { riskWeight?: number };

      if (typeof riskWeight !== 'number') {
        throw new ValidationError('riskWeight is required');
      }

      const decision = regionRouterService.route(riskWeight);
      res.json({ success: true, data: decision });
    } catch (error) {
      this.handleError(res, error, 'Failed to route request');
    }
  }

  async getBuckets(_req: Request, res: Response): Promise<void> {
    try {
      const buckets = regionRouterService.getAllBuckets();
      res.json({ success: true, data: buckets });
    } catch (error) {
      this.handleError(res, error, 'Failed to get buckets');
    }
  }

  async getBucket(req: Request, res: Response): Promise<void> {
    try {
      const bucketId = req.params['bucketId'] as string;

      if (!bucketId) {
        throw new ValidationError('bucketId is required');
      }

      const bucket = regionRouterService.getBucket(bucketId);

      if (!bucket) {
        res.status(404).json({
          success: false,
          error: { code: 'NOT_FOUND', message: 'Bucket not found' },
        });
        return;
      }

      res.json({ success: true, data: bucket });
    } catch (error) {
      this.handleError(res, error, 'Failed to get bucket');
    }
  }

  async createBucket(req: Request, res: Response): Promise<void> {
    try {
      const { bucketId, minWeight, maxWeight, regions, routingStrategy } = req.body as {
        bucketId?: string;
        minWeight?: number;
        maxWeight?: number;
        regions?: string[];
        routingStrategy?: 'round-robin' | 'weighted' | 'least-loaded';
      };

      if (
        !bucketId ||
        typeof minWeight !== 'number' ||
        typeof maxWeight !== 'number' ||
        !Array.isArray(regions) ||
        !routingStrategy
      ) {
        throw new ValidationError(
          'bucketId, minWeight, maxWeight, regions, and routingStrategy are required'
        );
      }

      regionRouterService.addBucket({
        bucketId,
        minWeight,
        maxWeight,
        regions,
        routingStrategy,
      });

      res.json({
        success: true,
        data: { message: 'Bucket created successfully', bucketId },
      });
    } catch (error) {
      this.handleError(res, error, 'Failed to create bucket');
    }
  }

  async updateBucket(req: Request, res: Response): Promise<void> {
    try {
      const bucketId = req.params['bucketId'] as string;

      if (!bucketId) {
        throw new ValidationError('bucketId is required');
      }

      regionRouterService.updateBucket(bucketId, req.body);

      res.json({
        success: true,
        data: { message: 'Bucket updated successfully', bucketId },
      });
    } catch (error) {
      this.handleError(res, error, 'Failed to update bucket');
    }
  }

  async getRegions(_req: Request, res: Response): Promise<void> {
    try {
      const regions = regionRouterService.getAllRegions();
      res.json({ success: true, data: regions });
    } catch (error) {
      this.handleError(res, error, 'Failed to get regions');
    }
  }

  async getRegion(req: Request, res: Response): Promise<void> {
    try {
      const regionName = req.params['region'] as string;

      if (!regionName) {
        throw new ValidationError('region is required');
      }

      const region = regionRouterService.getRegion(regionName);

      if (!region) {
        res.status(404).json({
          success: false,
          error: { code: 'NOT_FOUND', message: 'Region not found' },
        });
        return;
      }

      res.json({ success: true, data: region });
    } catch (error) {
      this.handleError(res, error, 'Failed to get region');
    }
  }

  async updateRegion(req: Request, res: Response): Promise<void> {
    try {
      const regionName = req.params['region'] as string;

      if (!regionName) {
        throw new ValidationError('region is required');
      }

      regionRouterService.updateRegion(regionName, req.body);

      res.json({
        success: true,
        data: { message: 'Region updated successfully', region: regionName },
      });
    } catch (error) {
      this.handleError(res, error, 'Failed to update region');
    }
  }

  private handleError(res: Response, error: unknown, fallback: string): void {
    if (error instanceof ValidationError) {
      res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: error.message },
      });
      return;
    }
    const message = error instanceof Error ? error.message : fallback;
    res.status(500).json({
      success: false,
      error: { code: 'INTERNAL_SERVER_ERROR', message },
    });
  }
}

export const routingController = new RoutingController();
