import { Router, Request, Response } from 'express';
import { CallbackAllowlistService } from '../services/callbackAllowlist.service';
import { Logger } from '../utils/logger';

const router = Router();
const logger = new Logger('CallbackAllowlistRoutes');

const callbackService = new CallbackAllowlistService(
  {
    maxAttempts: 5,
    initialDelayMs: 1000,
    maxDelayMs: 60000,
    backoffMultiplier: 2,
  },
  logger,
);

callbackService.startRetryProcessor();

router.post('/allowlist', async (req: Request, res: Response) => {
  try {
    const { domain, maxRetries } = req.body;

    if (!domain || typeof domain !== 'string') {
      return res.status(400).json({ error: 'Valid domain is required' });
    }

    callbackService.addToAllowlist(domain, maxRetries);
    res.status(201).json({ success: true, domain });
  } catch (error) {
    logger.error('Failed to add domain to allowlist', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.delete('/allowlist/:domain', async (req: Request, res: Response) => {
  try {
    const { domain } = req.params;
    const removed = callbackService.removeFromAllowlist(domain);

    if (!removed) {
      return res.status(404).json({ error: 'Domain not found in allowlist' });
    }

    res.status(200).json({ success: true, domain });
  } catch (error) {
    logger.error('Failed to remove domain from allowlist', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/execute', async (req: Request, res: Response) => {
  try {
    const { url, payload, secret } = req.body;

    if (!url || typeof url !== 'string') {
      return res.status(400).json({ error: 'Valid URL is required' });
    }

    const success = await callbackService.executeCallback(url, payload, secret);

    if (!success) {
      return res.status(400).json({ error: 'Callback execution failed or URL not allowed' });
    }

    res.status(200).json({ success: true });
  } catch (error) {
    logger.error('Failed to execute callback', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/stats', async (req: Request, res: Response) => {
  try {
    const stats = callbackService.getStats();
    res.status(200).json(stats);
  } catch (error) {
    logger.error('Failed to retrieve stats', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
