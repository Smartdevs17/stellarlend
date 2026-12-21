import { createHmac, timingSafeEqual } from 'node:crypto';
import { maxRepayable } from '../src/index.js';

/**
 * Close factor quotes scoped by audience and origin claims (issue #1969).
 *
 * A quote says how much of a borrower's debt one liquidation may repay. It is
 * signed with HMAC-SHA256 and bound to one audience (the market service that
 * may honour it), one origin, one market and one borrower, with a short
 * lifetime. A quote minted for one market, origin or borrower is refused
 * everywhere else.
 */

export const DEFAULT_MAX_TTL_SECS = 120;
export const DEFAULT_CLOCK_SKEW_SECS = 5;

export type CloseFactorErrorCode =
  | 'MALFORMED_TOKEN'
  | 'BAD_SIGNATURE'
  | 'WRONG_AUDIENCE'
  | 'ORIGIN_NOT_ALLOWED'
  | 'EXPIRED'
  | 'NOT_YET_VALID'
  | 'TTL_TOO_LONG'
  | 'INVALID_CLOSE_FACTOR'
  | 'SUBJECT_MISMATCH';

export class CloseFactorError extends Error {
  constructor(
    public readonly code: CloseFactorErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'CloseFactorError';
  }
}

export interface CloseFactorClaims {
  aud: string;
  origin: string;
  market: string;
  borrower: string;
  /** Integer basis points, 1..=10000. */
  closeFactorBps: number;
  iat: number;
  exp: number;
  nonce: string;
}

export interface VerifyContext {
  audience: string;
  allowedOrigins: readonly string[];
  nowSecs: number;
  maxTtlSecs?: number;
  clockSkewSecs?: number;
}

const b64 = (value: Buffer | string): string => Buffer.from(value).toString('base64url');
const mac = (body: string, key: Buffer): Buffer => createHmac('sha256', key).update(body).digest();

export function signCloseFactorClaims(claims: CloseFactorClaims, key: Buffer): string {
  const body = b64(JSON.stringify(claims));
  return `${body}.${b64(mac(body, key))}`;
}

export function verifyCloseFactorClaims(token: string, key: Buffer, ctx: VerifyContext): CloseFactorClaims {
  const parts = typeof token === 'string' ? token.split('.') : [];
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new CloseFactorError('MALFORMED_TOKEN', 'Token must be <claims>.<signature>');
  }
  const [body, signature] = parts as [string, string];
  const expected = mac(body, key);
  const given = Buffer.from(signature, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw new CloseFactorError('BAD_SIGNATURE', 'Signature does not match');
  }

  let claims: CloseFactorClaims;
  try {
    claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as CloseFactorClaims;
  } catch {
    throw new CloseFactorError('MALFORMED_TOKEN', 'Claims are not valid JSON');
  }
  if (
    !claims ||
    typeof claims.aud !== 'string' ||
    typeof claims.origin !== 'string' ||
    typeof claims.market !== 'string' ||
    typeof claims.borrower !== 'string' ||
    typeof claims.nonce !== 'string' ||
    !Number.isInteger(claims.iat) ||
    !Number.isInteger(claims.exp)
  ) {
    throw new CloseFactorError('MALFORMED_TOKEN', 'Claims are missing required fields');
  }

  const skew = ctx.clockSkewSecs ?? DEFAULT_CLOCK_SKEW_SECS;
  if (claims.aud !== ctx.audience) {
    throw new CloseFactorError('WRONG_AUDIENCE', `Token is for ${claims.aud}, not ${ctx.audience}`);
  }
  if (!ctx.allowedOrigins.includes(claims.origin)) {
    throw new CloseFactorError('ORIGIN_NOT_ALLOWED', `Origin ${claims.origin} is not allowed`);
  }
  if (claims.exp - claims.iat > (ctx.maxTtlSecs ?? DEFAULT_MAX_TTL_SECS) || claims.exp <= claims.iat) {
    throw new CloseFactorError('TTL_TOO_LONG', 'Token lifetime is outside the allowed window');
  }
  if (claims.iat > ctx.nowSecs + skew) {
    throw new CloseFactorError('NOT_YET_VALID', 'Token was issued in the future');
  }
  if (ctx.nowSecs >= claims.exp + skew) {
    throw new CloseFactorError('EXPIRED', 'Token has expired');
  }
  if (!Number.isInteger(claims.closeFactorBps) || claims.closeFactorBps < 1 || claims.closeFactorBps > 10_000) {
    throw new CloseFactorError('INVALID_CLOSE_FACTOR', 'closeFactorBps must be an integer in 1..=10000');
  }
  return claims;
}

export interface ScopedRepayRequest {
  market: string;
  borrower: string;
  totalDebt: bigint;
  requested: bigint;
}

/** Verifies the quote, checks it names this market and borrower, then bounds the repayment. */
export function scopedMaxRepay(token: string, key: Buffer, ctx: VerifyContext, request: ScopedRepayRequest): bigint {
  const claims = verifyCloseFactorClaims(token, key, ctx);
  if (claims.market !== request.market || claims.borrower !== request.borrower) {
    throw new CloseFactorError('SUBJECT_MISMATCH', 'Token was issued for another market or borrower');
  }
  return maxRepayable(request.totalDebt, BigInt(claims.closeFactorBps), request.requested);
}
