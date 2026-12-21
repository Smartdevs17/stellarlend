import { Router } from 'express';
import { attestationController } from '../controllers/attestation.controller';

const router: Router = Router();

router.post('/sign', attestationController.signAttestation.bind(attestationController));
router.post('/deliver', attestationController.deliverAttestation.bind(attestationController));
router.get('/status/:attestationId', attestationController.getDeliveryStatus.bind(attestationController));
router.get('/metadata', attestationController.getSignerMetadata.bind(attestationController));

export default router;
