import { Request, Response } from 'express';
import { attestationSignerService } from '../services/attestation/signer.service';
import { ValidationError } from '../utils/errors';

class AttestationController {
  async signAttestation(req: Request, res: Response): Promise<void> {
    try {
      const { borrower, portfolioHash, timestamp, nonce } = req.body as {
        borrower?: string;
        portfolioHash?: string;
        timestamp?: number;
        nonce?: string;
      };

      if (!borrower || !portfolioHash || !timestamp || !nonce) {
        throw new ValidationError('borrower, portfolioHash, timestamp, and nonce are required');
      }

      const signed = attestationSignerService.sign({
        borrower,
        portfolioHash,
        timestamp,
        nonce,
      });

      res.json({ success: true, data: signed });
    } catch (error) {
      this.handleError(res, error, 'Failed to sign attestation');
    }
  }

  async deliverAttestation(req: Request, res: Response): Promise<void> {
    try {
      const { attestationId } = req.body as { attestationId?: string };

      if (!attestationId) {
        throw new ValidationError('attestationId is required');
      }

      const receipt = attestationSignerService.deliver(attestationId);
      res.json({ success: true, data: receipt });
    } catch (error) {
      this.handleError(res, error, 'Failed to deliver attestation');
    }
  }

  async getDeliveryStatus(req: Request, res: Response): Promise<void> {
    try {
      const attestationId = req.params['attestationId'] as string;

      if (!attestationId) {
        throw new ValidationError('attestationId is required');
      }

      const status = attestationSignerService.getDeliveryStatus(attestationId);

      if (!status) {
        res.status(404).json({
          success: false,
          error: { code: 'NOT_FOUND', message: 'Attestation not found' },
        });
        return;
      }

      res.json({ success: true, data: status });
    } catch (error) {
      this.handleError(res, error, 'Failed to get delivery status');
    }
  }

  async getSignerMetadata(req: Request, res: Response): Promise<void> {
    try {
      const metadata = attestationSignerService.getMetadata();
      res.json({ success: true, data: metadata });
    } catch (error) {
      this.handleError(res, error, 'Failed to get signer metadata');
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

export const attestationController = new AttestationController();
