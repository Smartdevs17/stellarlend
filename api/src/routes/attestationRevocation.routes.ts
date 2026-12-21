import { Router, Request, Response } from 'express';
import { AttestationRevocationService } from '../services/attestationRevocation.service';
import { Logger } from '../utils/logger';

const router = Router();
const logger = new Logger('AttestationRevocationRoutes');
const attestationService = new AttestationRevocationService(logger);

router.post('/attestation', async (req: Request, res: Response) => {
  try {
    const { id, issuer, subject, claims, issuedAt, expiresAt, signature } = req.body;

    if (!id || !issuer || !subject || !claims || !issuedAt || !expiresAt || !signature) {
      return res.status(400).json({ error: 'Missing required attestation fields' });
    }

    const success = attestationService.issueAttestation({
      id,
      issuer,
      subject,
      claims,
      issuedAt,
      expiresAt,
      signature,
    });

    if (!success) {
      return res.status(409).json({ error: 'Attestation already exists' });
    }

    res.status(201).json({ success: true, id });
  } catch (error) {
    logger.error('Failed to issue attestation', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/attestation/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const attestation = attestationService.getAttestation(id);

    if (!attestation) {
      return res.status(404).json({ error: 'Attestation not found, revoked, or expired' });
    }

    res.status(200).json(attestation);
  } catch (error) {
    logger.error('Failed to retrieve attestation', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/attestation/:id/revoke', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { reason, revokedBy, nonce } = req.body;

    if (!reason || !revokedBy) {
      return res.status(400).json({ error: 'reason and revokedBy are required' });
    }

    const revocation = attestationService.revokeAttestation(id, reason, revokedBy, nonce);

    if (!revocation) {
      return res.status(400).json({ error: 'Unable to revoke attestation' });
    }

    res.status(200).json(revocation);
  } catch (error) {
    logger.error('Failed to revoke attestation', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/attestation/:id/verify', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const valid = attestationService.verifyAttestation(id);

    res.status(200).json({ id, valid });
  } catch (error) {
    logger.error('Failed to verify attestation', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/attestation/:id/status', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const revoked = attestationService.isRevoked(id);

    res.status(200).json({ id, revoked });
  } catch (error) {
    logger.error('Failed to check revocation status', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/replay', async (req: Request, res: Response) => {
  try {
    const { fromTimestamp } = req.query;

    if (!fromTimestamp || isNaN(Number(fromTimestamp))) {
      return res.status(400).json({ error: 'Valid fromTimestamp is required' });
    }

    const entries = attestationService.replayOperations(Number(fromTimestamp));
    res.status(200).json({ entries, count: entries.length });
  } catch (error) {
    logger.error('Failed to replay operations', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/replay/validate', async (req: Request, res: Response) => {
  try {
    const valid = attestationService.validateReplayLog();
    res.status(200).json({ valid });
  } catch (error) {
    logger.error('Failed to validate replay log', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/stats', async (req: Request, res: Response) => {
  try {
    const stats = attestationService.getStats();
    res.status(200).json(stats);
  } catch (error) {
    logger.error('Failed to retrieve stats', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
