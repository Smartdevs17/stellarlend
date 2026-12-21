import { Request, Response } from 'express';
import { collateralFactorExposureService } from '../services/collateral/factor-exposure.service';
import { ValidationError } from '../utils/errors';

class CollateralController {
  async getCollateralFactor(req: Request, res: Response): Promise<void> {
    try {
      const asset = req.params['asset'] as string;

      if (!asset) {
        throw new ValidationError('asset is required');
      }

      const factor = await collateralFactorExposureService.getCollateralFactor(asset);
      res.json({ success: true, data: factor });
    } catch (error) {
      this.handleError(res, error, 'Failed to get collateral factor');
    }
  }

  async getAllCollateralFactors(_req: Request, res: Response): Promise<void> {
    try {
      const factors = await collateralFactorExposureService.getAllFactors();
      res.json({ success: true, data: factors });
    } catch (error) {
      this.handleError(res, error, 'Failed to get all collateral factors');
    }
  }

  async getSelfServeConfig(_req: Request, res: Response): Promise<void> {
    try {
      const config = collateralFactorExposureService.getSelfServeConfig();
      res.json({ success: true, data: config });
    } catch (error) {
      this.handleError(res, error, 'Failed to get self-serve config');
    }
  }

  async updateSelfServeConfig(req: Request, res: Response): Promise<void> {
    try {
      const config = collateralFactorExposureService.updateSelfServeConfig(req.body);
      res.json({ success: true, data: config });
    } catch (error) {
      this.handleError(res, error, 'Failed to update self-serve config');
    }
  }

  async validateFactor(req: Request, res: Response): Promise<void> {
    try {
      const { asset, proposedFactor } = req.body as {
        asset?: string;
        proposedFactor?: number;
      };

      if (!asset || typeof proposedFactor !== 'number') {
        throw new ValidationError('asset and proposedFactor are required');
      }

      const validation = collateralFactorExposureService.validateFactorForSelfServe(
        asset,
        proposedFactor
      );

      res.json({ success: true, data: validation });
    } catch (error) {
      this.handleError(res, error, 'Failed to validate factor');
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

export const collateralController = new CollateralController();
