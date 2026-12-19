import { describe, expect, it } from 'vitest';
import { BucketAuthorizer, issueBucketToken, type BucketClaims } from './index';
import { updateLtvBucket } from '../../../workers/src/jobs/LTV_bucket';
import { updateInterestRate } from '../../../workers/src/jobs/interest_rate_model/index';

const key = Buffer.alloc(32, 7);
const claims: BucketClaims = { subject: 'operator', pool: 'usdc', audience: 'worker', origin: 'https://app.example',
  scope: 'ltv:update', valueBps: 7500, nonce: 'one', issuedAt: 100, expiresAt: 200 };
const context = { subject: claims.subject, pool: claims.pool, audience: claims.audience,
  origin: claims.origin, allowedOrigins: [claims.origin, 'https://other.example'], now: 150 };
const token = (patch: Partial<BucketClaims> = {}) => issueBucketToken({ ...claims, ...patch }, key);

describe('scoped LTV and rate updates', () => {
  it('applies the exact signed value once and rejects replay', async () => {
    const seen = new Set<string>();
    const store = { applyOnce: async (c: Readonly<BucketClaims>) => {
      expect(c.valueBps).toBe(7500);
      const id = JSON.stringify([c.subject, c.nonce]);
      if (seen.has(id)) return false;
      seen.add(id); return true;
    } };
    const auth = new BucketAuthorizer(key, () => {});
    await updateLtvBucket(token(), context, auth, store);
    await expect(updateLtvBucket(token(), context, auth, store)).rejects.toThrow('NONCE_REPLAYED');
  });

  it.each([
    { pool: 'other' }, { subject: 'other' }, { audience: 'other' },
    { origin: 'https://other.example' }, { scope: 'rate:update' as const },
    { issuedAt: 151 }, { expiresAt: 150 }, { expiresAt: 401 },
    { valueBps: -1 }, { valueBps: 10001 }, { valueBps: 1.5 }, { nonce: '' },
  ])('rejects invalid or mismatched claims: %j', patch => {
    const events: string[] = [];
    const auth = new BucketAuthorizer(key, e => events.push(e.outcome));
    expect(() => auth.verify(token(patch), { ...context, scope: 'ltv:update' })).toThrow();
    expect(events).toHaveLength(1);
    expect(events[0]).not.toBe('accepted');
  });

  it('rejects forged tokens and untrusted request origins', () => {
    const auth = new BucketAuthorizer(key, () => {});
    for (const invalid of ['', 'x.y.z', `${token()}x`, 'a'.repeat(4097)]) {
      expect(() => auth.verify(invalid, { ...context, scope: 'ltv:update' })).toThrow();
    }
    expect(() => auth.verify(token(), { ...context, allowedOrigins: [], scope: 'ltv:update' })).toThrow('WRONG_ORIGIN');
  });

  it('uses the same validation for operator and worker rate updates', async () => {
    const auth = new BucketAuthorizer(key, () => { throw new Error('sink down'); });
    let writes = 0;
    const store = { applyOnce: async () => { writes++; return true; } };
    await expect(updateInterestRate(token(), context, auth, store)).rejects.toThrow('WRONG_SCOPE');
    expect(writes).toBe(0);
    await updateInterestRate(token({ scope: 'rate:update' }), context, auth, store);
    expect(writes).toBe(1);
  });
});
