import { createHmac, timingSafeEqual } from 'node:crypto';

export interface BucketClaims {
  subject: string;
  pool: string;
  audience: string;
  origin: string;
  scope: 'ltv:update' | 'rate:update';
  valueBps: number;
  nonce: string;
  issuedAt: number;
  expiresAt: number;
}

export interface BucketContext {
  subject: string;
  pool: string;
  audience: string;
  /** Actual request origin, obtained from the trusted transport. */
  origin: string;
  allowedOrigins: readonly string[];
  scope: BucketClaims['scope'];
  now: number;
}

export interface BucketAudit { outcome: string; scope: BucketClaims['scope'] }

/** Keep the issuing key outside worker processes; workers receive only the verifier. */
export function issueBucketToken(claims: BucketClaims, key: Buffer): string {
  if (key.length < 32) throw new Error('INVALID_KEY');
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${body}.${createHmac('sha256', key).update(body).digest('base64url')}`;
}

export class BucketAuthorizer {
  private readonly key: Buffer;

  constructor(key: Buffer, private readonly audit: (event: BucketAudit) => void) {
    if (key.length < 32) throw new Error('INVALID_KEY');
    this.key = Buffer.from(key);
  }

  verify(token: string, context: BucketContext): Readonly<BucketClaims> {
    let outcome = 'accepted';
    try {
      if (typeof token !== 'string' || token.length > 4096) throw new Error('MALFORMED_TOKEN');
      const parts = token.split('.');
      if (parts.length !== 2 || !parts.every(p => /^[A-Za-z0-9_-]+$/.test(p))) throw new Error('MALFORMED_TOKEN');
      const body = parts[0]!;
      const signature = Buffer.from(parts[1]!, 'base64url');
      const expected = createHmac('sha256', this.key).update(body).digest();
      if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) throw new Error('BAD_SIGNATURE');
      let c: BucketClaims;
      try { c = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); }
      catch { throw new Error('MALFORMED_TOKEN'); }
      if (!c || ![c.subject, c.pool, c.audience, c.origin, c.nonce].every(v => typeof v === 'string' && v.length > 0 && v.length <= 256)
        || !Number.isSafeInteger(c.valueBps) || c.valueBps < 0 || c.valueBps > 10000
        || !Number.isSafeInteger(c.issuedAt) || !Number.isSafeInteger(c.expiresAt)
        || c.issuedAt < 0 || !Number.isSafeInteger(context.now) || context.now < 0) throw new Error('INVALID_CLAIMS');
      if (c.expiresAt <= c.issuedAt || c.expiresAt - c.issuedAt > 300) throw new Error('INVALID_TTL');
      if (context.now < c.issuedAt || context.now >= c.expiresAt) throw new Error('TOKEN_INACTIVE');
      if (!context.allowedOrigins.includes(context.origin) || c.origin !== context.origin) throw new Error('WRONG_ORIGIN');
      if (c.subject !== context.subject || c.pool !== context.pool || c.audience !== context.audience
        || c.scope !== context.scope) throw new Error('WRONG_SCOPE');
      return Object.freeze(c);
    } catch (error) {
      outcome = error instanceof Error ? error.message : 'REJECTED';
      throw error;
    } finally {
      // Telemetry must never turn a rejection into success or a committed write into failure.
      try { this.audit({ outcome, scope: context.scope }); } catch { /* sink isolation */ }
    }
  }
}

export interface BucketStore {
  /** Atomically consume the subject+nonce and write the value; false means replay. */
  applyOnce(claims: Readonly<BucketClaims>): Promise<boolean>;
}
