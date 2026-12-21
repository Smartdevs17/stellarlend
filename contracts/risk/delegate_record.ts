import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export type DelegateScope = 'read' | 'borrow' | 'repay' | 'liquidate';

export const MAX_DELEGATE_TOKEN_TTL_SECONDS = 300;

export interface DelegateTokenClaims {
  delegator: string;
  delegatee: string;
  scopes: DelegateScope[];
  nonce: string;
  iat: number;
  exp: number;
}

export interface DelegateTokenHooks {
  onIssued?: (claims: DelegateTokenClaims) => void;
  onVerified?: (claims: DelegateTokenClaims, requiredScope: DelegateScope) => void;
  onRejected?: (reason: string) => void;
  onRevoked?: (nonce: string) => void;
}

export class DelegateTokenError extends Error {
  readonly reason: string;

  constructor(reason: string, message: string) {
    super(message);
    this.name = 'DelegateTokenError';
    this.reason = reason;
  }
}

/**
 * Issues and verifies short-lived HMAC-SHA256 scoped tokens for delegate
 * records (#1981), bounding TTL to 300s and supporting immediate revocation.
 */
export class ScopedDelegateTokenService {
  private readonly secret: string;
  private readonly revokedNonces = new Set<string>();
  private readonly hooks?: DelegateTokenHooks;
  private readonly gracefulFallback: boolean;

  constructor(secret: string, hooks?: DelegateTokenHooks, gracefulFallback = true) {
    if (!secret || secret.length < 16) {
      throw new Error('Delegate token signing secret must be at least 16 characters');
    }
    this.secret = secret;
    this.hooks = hooks;
    this.gracefulFallback = gracefulFallback;
  }

  issue(params: {
    delegator: string;
    delegatee: string;
    scopes: readonly DelegateScope[];
    ttlSeconds?: number;
    nowSeconds?: number;
  }): { token: string; claims: DelegateTokenClaims } {
    const ttl = params.ttlSeconds ?? 60;
    if (!Number.isInteger(ttl) || ttl <= 0 || ttl > MAX_DELEGATE_TOKEN_TTL_SECONDS) {
      throw new DelegateTokenError(
        'invalid_ttl',
        `ttlSeconds must be between 1 and ${MAX_DELEGATE_TOKEN_TTL_SECONDS}`,
      );
    }
    if (!params.delegator.trim() || !params.delegatee.trim() || params.scopes.length === 0) {
      throw new DelegateTokenError('invalid_claims', 'delegator, delegatee, and scopes are required');
    }
    const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);
    const claims: DelegateTokenClaims = {
      delegator: params.delegator,
      delegatee: params.delegatee,
      scopes: [...new Set(params.scopes)],
      nonce: randomBytes(12).toString('hex'),
      iat: now,
      exp: now + ttl,
    };
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const sig = this.sign(payload);
    this.hooks?.onIssued?.(claims);
    return { token: `${payload}.${sig}`, claims };
  }

  verify(
    token: string,
    expectedDelegatee: string,
    requiredScope: DelegateScope,
    nowSeconds = Math.floor(Date.now() / 1000),
  ): DelegateTokenClaims | null {
    const reject = (reason: string, msg: string): DelegateTokenClaims | null => {
      this.hooks?.onRejected?.(reason);
      if (this.gracefulFallback) {
        return null;
      }
      throw new DelegateTokenError(reason, msg);
    };

    const parts = token.split('.');
    if (parts.length !== 2) {
      return reject('malformed_token', 'Malformed delegate token');
    }
    const [payload, sig] = parts;
    const expectedSig = this.sign(payload);
    const a = Buffer.from(sig);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return reject('invalid_signature', 'Invalid delegate token signature');
    }

    let claims: DelegateTokenClaims;
    try {
      claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as DelegateTokenClaims;
    } catch {
      return reject('invalid_payload', 'Corrupt delegate token payload');
    }

    if (this.revokedNonces.has(claims.nonce)) {
      return reject('revoked', 'Delegate token has been revoked');
    }
    if (nowSeconds >= claims.exp) {
      return reject('expired', 'Delegate token has expired');
    }
    if (claims.delegatee !== expectedDelegatee) {
      return reject('delegatee_mismatch', 'Delegate token does not match caller');
    }
    if (!claims.scopes.includes(requiredScope)) {
      return reject('insufficient_scope', `Delegate token lacks required scope "${requiredScope}"`);
    }

    this.hooks?.onVerified?.(claims, requiredScope);
    return claims;
  }

  revoke(nonce: string): void {
    this.revokedNonces.add(nonce);
    this.hooks?.onRevoked?.(nonce);
  }

  private sign(payload: string): string {
    return createHmac('sha256', this.secret).update(payload).digest('base64url');
  }
}
