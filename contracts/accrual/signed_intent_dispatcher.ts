import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Off-chain mirror of `contracts/pool/signed_intent_dispatcher` (issue #1970).
 *
 * Issues short-lived scoped tokens and dispatches HMAC-signed intents with the
 * same check order and error codes as the Rust crate. Each attempt is passed
 * to the audit sink with its outcome; the sink is where logs or metrics hook in.
 */

export type IntentAction = 'supply' | 'withdraw' | 'borrow' | 'repay';

export type DispatchErrorCode =
  | 'BAD_SIGNATURE'
  | 'TOKEN_TTL_TOO_LONG'
  | 'TOKEN_NOT_YET_VALID'
  | 'TOKEN_EXPIRED'
  | 'HOLDER_MISMATCH'
  | 'POOL_MISMATCH'
  | 'SCOPE_MISSING'
  | 'INTENT_EXPIRED'
  | 'INVALID_AMOUNT'
  | 'NONCE_REPLAYED';

export class DispatchError extends Error {
  constructor(public readonly code: DispatchErrorCode) {
    super(code);
    this.name = 'DispatchError';
  }
}

export interface ScopedToken {
  holder: string;
  pool: string;
  scopes: IntentAction[];
  issuedAt: number;
  expiresAt: number;
}

export interface Intent {
  holder: string;
  pool: string;
  action: IntentAction;
  /** Integer string, so large amounts survive JSON. */
  amount: string;
  nonce: string;
  deadline: number;
}

export interface AuditEvent {
  at: number;
  holder: string;
  pool: string;
  action: IntentAction;
  nonce: string;
  outcome: 'accepted' | DispatchErrorCode;
}

export const DEFAULT_MAX_TOKEN_TTL_SECS = 300;

/** Canonical bytes signed by the holder: fixed field order, no whitespace. */
export function intentMessage(intent: Intent): string {
  return JSON.stringify([intent.holder, intent.pool, intent.action, intent.amount, intent.nonce, intent.deadline]);
}

export function signIntent(intent: Intent, key: Buffer): string {
  return createHmac('sha256', key).update(intentMessage(intent)).digest('base64url');
}

export function issueScopedToken(
  holder: string,
  pool: string,
  scopes: IntentAction[],
  nowSecs: number,
  ttlSecs: number,
  maxTtlSecs = DEFAULT_MAX_TOKEN_TTL_SECS,
): ScopedToken {
  if (!Number.isInteger(ttlSecs) || ttlSecs <= 0 || ttlSecs > maxTtlSecs) {
    throw new DispatchError('TOKEN_TTL_TOO_LONG');
  }
  return { holder, pool, scopes: [...new Set(scopes)], issuedAt: nowSecs, expiresAt: nowSecs + ttlSecs };
}

export class SignedIntentDispatcher {
  private readonly usedNonces = new Set<string>();

  constructor(
    private readonly keyFor: (holder: string) => Buffer | undefined,
    private readonly audit: (event: AuditEvent) => void,
    private readonly maxTokenTtlSecs = DEFAULT_MAX_TOKEN_TTL_SECS,
  ) {}

  dispatch(token: ScopedToken, intent: Intent, signature: string, nowSecs: number): void {
    let outcome: AuditEvent['outcome'] = 'accepted';
    try {
      this.check(token, intent, signature, nowSecs);
      this.usedNonces.add(`${intent.holder}:${intent.nonce}`);
    } catch (error) {
      if (!(error instanceof DispatchError)) throw error;
      outcome = error.code;
      throw error;
    } finally {
      this.audit({ at: nowSecs, holder: intent.holder, pool: intent.pool, action: intent.action, nonce: intent.nonce, outcome });
    }
  }

  private check(token: ScopedToken, intent: Intent, signature: string, now: number): void {
    const key = this.keyFor(intent.holder);
    const expected = key ? createHmac('sha256', key).update(intentMessage(intent)).digest() : undefined;
    const given = Buffer.from(typeof signature === 'string' ? signature : '', 'base64url');
    if (!expected || given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new DispatchError('BAD_SIGNATURE');
    }
    if (token.expiresAt <= token.issuedAt || token.expiresAt - token.issuedAt > this.maxTokenTtlSecs) {
      throw new DispatchError('TOKEN_TTL_TOO_LONG');
    }
    if (now < token.issuedAt) throw new DispatchError('TOKEN_NOT_YET_VALID');
    if (now >= token.expiresAt) throw new DispatchError('TOKEN_EXPIRED');
    if (token.holder !== intent.holder) throw new DispatchError('HOLDER_MISMATCH');
    if (token.pool !== intent.pool) throw new DispatchError('POOL_MISMATCH');
    if (!token.scopes.includes(intent.action)) throw new DispatchError('SCOPE_MISSING');
    if (now > intent.deadline) throw new DispatchError('INTENT_EXPIRED');
    if (!/^[1-9]\d{0,38}$/.test(intent.amount)) throw new DispatchError('INVALID_AMOUNT');
    if (this.usedNonces.has(`${intent.holder}:${intent.nonce}`)) throw new DispatchError('NONCE_REPLAYED');
  }
}
