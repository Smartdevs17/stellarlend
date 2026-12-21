import { createHmac } from 'node:crypto';
import { ValidationError } from '../../utils/errors';
import logger from '../../utils/logger';

export interface AttestationPayload {
  borrower: string;
  portfolioHash: string;
  timestamp: number;
  nonce: string;
}

export interface SignedAttestation {
  payload: AttestationPayload;
  signature: string;
  signedAt: number;
}

export interface DeliveryReceipt {
  attestationId: string;
  deliveredAt: number;
  deliveryCount: number;
}

export interface SignerMetadata {
  algorithm: string;
  version: string;
  deliveryEndpoint: string;
  rolloutPercentage: number;
}

class AttestationSignerService {
  private readonly signingKey: string;
  private readonly deliveryRegistry = new Map<string, DeliveryReceipt>();

  constructor() {
    this.signingKey = process.env.ATTESTATION_SIGNING_KEY || 'default-signing-key-for-dev';
    if (this.signingKey === 'default-signing-key-for-dev') {
      logger.warn('Using default attestation signing key - set ATTESTATION_SIGNING_KEY in production');
    }
  }

  sign(payload: AttestationPayload): SignedAttestation {
    if (!payload.borrower || !payload.portfolioHash) {
      throw new ValidationError('borrower and portfolioHash are required');
    }

    const payloadString = JSON.stringify({
      borrower: payload.borrower,
      portfolioHash: payload.portfolioHash,
      timestamp: payload.timestamp,
      nonce: payload.nonce,
    });

    const signature = createHmac('sha256', this.signingKey)
      .update(payloadString)
      .digest('hex');

    return {
      payload,
      signature,
      signedAt: Date.now(),
    };
  }

  verify(signed: SignedAttestation): boolean {
    const payloadString = JSON.stringify({
      borrower: signed.payload.borrower,
      portfolioHash: signed.payload.portfolioHash,
      timestamp: signed.payload.timestamp,
      nonce: signed.payload.nonce,
    });

    const expectedSignature = createHmac('sha256', this.signingKey)
      .update(payloadString)
      .digest('hex');

    return signature === expectedSignature;
  }

  deliver(attestationId: string): DeliveryReceipt {
    const existing = this.deliveryRegistry.get(attestationId);

    if (existing) {
      logger.info('Idempotent delivery detected', { attestationId, previousDelivery: existing });
      return existing;
    }

    const receipt: DeliveryReceipt = {
      attestationId,
      deliveredAt: Date.now(),
      deliveryCount: 1,
    };

    this.deliveryRegistry.set(attestationId, receipt);
    logger.info('Attestation delivered', { attestationId });

    return receipt;
  }

  getDeliveryStatus(attestationId: string): DeliveryReceipt | null {
    return this.deliveryRegistry.get(attestationId) || null;
  }

  cleanupOldReceipts(maxAgeMs: number = 86400000): number {
    const cutoff = Date.now() - maxAgeMs;
    let cleaned = 0;

    for (const [id, receipt] of this.deliveryRegistry.entries()) {
      if (receipt.deliveredAt < cutoff) {
        this.deliveryRegistry.delete(id);
        cleaned++;
      }
    }

    if (cleaned > 0) {
      logger.info('Cleaned up old attestation receipts', { count: cleaned });
    }

    return cleaned;
  }

  getMetadata(): SignerMetadata {
    return {
      algorithm: 'HMAC-SHA256',
      version: '1.0.0',
      deliveryEndpoint: '/api/attestation/deliver',
      rolloutPercentage: parseFloat(process.env.ATTESTATION_ROLLOUT_PERCENTAGE || '100'),
    };
  }
}

export const attestationSignerService = new AttestationSignerService();
