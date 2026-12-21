import { Router, Request, Response } from 'express';
import { BorrowerCreditLineService } from '../services/borrowerCreditLine.service';
import { Logger } from '../utils/logger';

const router = Router();
const logger = new Logger('BorrowerCreditLineRoutes');
const creditLineService = new BorrowerCreditLineService(logger);

router.post('/credit-line', async (req: Request, res: Response) => {
  try {
    const { borrowerId, maxCreditLimit, interestRate, selfServeEnabled, autoApprovalThreshold } = req.body;

    if (!borrowerId || !maxCreditLimit) {
      return res.status(400).json({ error: 'borrowerId and maxCreditLimit are required' });
    }

    creditLineService.createCreditLine({
      borrowerId,
      maxCreditLimit,
      currentUtilization: '0',
      interestRate: interestRate ?? 5.0,
      selfServeEnabled: selfServeEnabled ?? true,
      autoApprovalThreshold: autoApprovalThreshold ?? maxCreditLimit,
    });

    res.status(201).json({ success: true, borrowerId });
  } catch (error) {
    logger.error('Failed to create credit line', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/credit-line/:borrowerId', async (req: Request, res: Response) => {
  try {
    const { borrowerId } = req.params;
    const creditLine = creditLineService.getCreditLine(borrowerId);

    if (!creditLine) {
      return res.status(404).json({ error: 'Credit line not found' });
    }

    res.status(200).json(creditLine);
  } catch (error) {
    logger.error('Failed to retrieve credit line', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.patch('/credit-line/:borrowerId', async (req: Request, res: Response) => {
  try {
    const { borrowerId } = req.params;
    const updates = req.body;

    const success = creditLineService.updateCreditLine(borrowerId, updates);

    if (!success) {
      return res.status(404).json({ error: 'Credit line not found' });
    }

    res.status(200).json({ success: true, borrowerId });
  } catch (error) {
    logger.error('Failed to update credit line', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/request', async (req: Request, res: Response) => {
  try {
    const { borrowerId, requestedAmount, purpose } = req.body;

    if (!borrowerId || !requestedAmount) {
      return res.status(400).json({ error: 'borrowerId and requestedAmount are required' });
    }

    const approval = await creditLineService.requestCredit({
      borrowerId,
      requestedAmount,
      purpose: purpose ?? '',
      timestamp: Date.now(),
    });

    if (!approval) {
      return res.status(202).json({
        success: false,
        message: 'Request queued for manual approval or insufficient credit',
      });
    }

    res.status(200).json(approval);
  } catch (error) {
    logger.error('Failed to request credit', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/approve/:requestId', async (req: Request, res: Response) => {
  try {
    const { requestId } = req.params;
    const { approvedAmount } = req.body;

    if (!approvedAmount) {
      return res.status(400).json({ error: 'approvedAmount is required' });
    }

    const approval = await creditLineService.manualApproval(requestId, approvedAmount);

    if (!approval) {
      return res.status(400).json({ error: 'Unable to approve request' });
    }

    res.status(200).json(approval);
  } catch (error) {
    logger.error('Failed to approve credit request', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/repay', async (req: Request, res: Response) => {
  try {
    const { borrowerId, amount } = req.body;

    if (!borrowerId || !amount) {
      return res.status(400).json({ error: 'borrowerId and amount are required' });
    }

    const success = creditLineService.repayCredit(borrowerId, amount);

    if (!success) {
      return res.status(400).json({ error: 'Repayment failed' });
    }

    res.status(200).json({ success: true, borrowerId, amount });
  } catch (error) {
    logger.error('Failed to repay credit', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/stats', async (req: Request, res: Response) => {
  try {
    const stats = creditLineService.getStats();
    res.status(200).json(stats);
  } catch (error) {
    logger.error('Failed to retrieve stats', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
