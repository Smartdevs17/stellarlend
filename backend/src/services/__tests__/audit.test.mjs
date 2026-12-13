import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createPoolAdminAuditService } from '../audit.ts';

describe('PoolAdminAuditService', () => {
  it('records privileged actions and verifies their chain', () => {
    const service = createPoolAdminAuditService();
    const entry = service.recordAction({
      action: 'POOL_PAUSED',
      actor: 'GADMIN',
      status: 'success',
      resource: 'pool:USDC',
      requestId: 'req-123',
    });
    assert.equal(entry.sequence, 1);
    assert.equal(entry.data.action, 'POOL_PAUSED');
    assert.equal(service.count(), 1);
    assert.equal(service.verify().valid, true);
  });

  it('rejects missing actor/action and invalid status', () => {
    const service = createPoolAdminAuditService();
    assert.throws(() => service.recordAction({ action: '', actor: 'GADMIN', status: 'success' }), /action/);
    assert.throws(() => service.recordAction({ action: 'POOL_PAUSED', actor: ' ', status: 'success' }), /actor/);
    assert.throws(() => service.recordAction({ action: 'POOL_PAUSED', actor: 'GADMIN', status: 'other' }), /status/);
    assert.equal(service.count(), 0);
  });

  it('reports tampering from an exported snapshot', () => {
    const service = createPoolAdminAuditService();
    service.recordAction({ action: 'ADMIN_ROLE_GRANTED', actor: 'GADMIN', status: 'success' });
    const snapshot = service.snapshot();
    snapshot.entries[0].data.actor = 'ATTACKER';
    assert.equal(service.verify(snapshot).valid, false);
    assert.equal(service.verify().valid, true);
  });

  it('emits structured logs and metrics for recording and integrity failures', () => {
    const logs = [];
    const metrics = [];
    const service = createPoolAdminAuditService({
      logger: { info: (message, context) => logs.push({ message, context }), error: (message, context) => logs.push({ message, context }) },
      metrics: { increment: (name, labels) => metrics.push({ name, labels }) },
    });
    service.recordAction({ action: 'POOL_PAUSED', actor: 'GADMIN', status: 'success' });
    const snapshot = service.snapshot();
    snapshot.entries[0].data.action = 'FORGED';
    service.verify(snapshot);
    assert.equal(logs.some((log) => log.message === 'pool.admin.audit_integrity_failure'), true);
    assert.equal(metrics.some((metric) => metric.name === 'pool_admin_audit_recorded_total'), true);
    assert.equal(metrics.some((metric) => metric.name === 'pool_admin_audit_verification_total'), true);
  });
});
