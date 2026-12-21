import { Router, Request, Response } from 'express';
import { ExitBatchService } from '../services/exitBatch.service';
import { Logger } from '../utils/logger';

const router = Router();
const logger = new Logger('ExitBatchRoutes');
const exitBatchService = new ExitBatchService(logger);

router.post('/policy', async (req: Request, res: Response) => {
  try {
    const { tenantId, maxBatchSize, cooldownMs, priorityLevel, enabled } = req.body;

    if (!tenantId || typeof tenantId !== 'string') {
      return res.status(400).json({ error: 'Valid tenantId is required' });
    }

    if (typeof maxBatchSize !== 'number' || maxBatchSize <= 0) {
      return res.status(400).json({ error: 'Valid maxBatchSize is required' });
    }

    exitBatchService.setTenantPolicy({
      tenantId,
      maxBatchSize,
      cooldownMs: cooldownMs ?? 60000,
      priorityLevel: priorityLevel ?? 0,
      enabled: enabled ?? true,
    });

    res.status(201).json({ success: true, tenantId });
  } catch (error) {
    logger.error('Failed to set tenant policy', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/policy/:tenantId', async (req: Request, res: Response) => {
  try {
    const { tenantId } = req.params;
    const policy = exitBatchService.getTenantPolicy(tenantId);

    if (!policy) {
      return res.status(404).json({ error: 'Tenant policy not found' });
    }

    res.status(200).json(policy);
  } catch (error) {
    logger.error('Failed to retrieve tenant policy', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.delete('/policy/:tenantId', async (req: Request, res: Response) => {
  try {
    const { tenantId } = req.params;
    const removed = exitBatchService.removeTenantPolicy(tenantId);

    if (!removed) {
      return res.status(404).json({ error: 'Tenant policy not found' });
    }

    res.status(200).json({ success: true, tenantId });
  } catch (error) {
    logger.error('Failed to remove tenant policy', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/queue', async (req: Request, res: Response) => {
  try {
    const { userId, tenantId, positionId, amount } = req.body;

    if (!userId || !tenantId || !positionId || !amount) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    exitBatchService.queueExit({
      userId,
      tenantId,
      positionId,
      amount,
      timestamp: Date.now(),
    });

    res.status(202).json({ success: true, message: 'Exit queued for processing' });
  } catch (error) {
    logger.error('Failed to queue exit', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/process/:tenantId', async (req: Request, res: Response) => {
  try {
    const { tenantId } = req.params;
    const result = await exitBatchService.processBatch(tenantId);

    if (!result) {
      return res.status(400).json({ error: 'Unable to process batch at this time' });
    }

    res.status(200).json(result);
  } catch (error) {
    logger.error('Failed to process batch', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/process-all', async (req: Request, res: Response) => {
  try {
    const results = await exitBatchService.processAllBatches();
    res.status(200).json({ results, processedTenants: results.length });
  } catch (error) {
    logger.error('Failed to process all batches', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/stats', async (req: Request, res: Response) => {
  try {
    const stats = exitBatchService.getStats();
    res.status(200).json(stats);
  } catch (error) {
    logger.error('Failed to retrieve stats', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
