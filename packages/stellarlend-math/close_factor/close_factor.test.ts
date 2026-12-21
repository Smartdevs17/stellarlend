import { describe, expect, it } from 'vitest';
import {
  CloseFactorError,
  signCloseFactorClaims,
  scopedMaxRepay,
  verifyCloseFactorClaims,
  type CloseFactorClaims,
} from './index';

const key = Buffer.alloc(32, 7);
const ctx = { audience: 'pool:xlm-usdc', allowedOrigins: ['https://app.stellarlend.io'], nowSecs: 1_000 };
const claims = (over: Partial<CloseFactorClaims> = {}): CloseFactorClaims => ({
  aud: 'pool:xlm-usdc',
  origin: 'https://app.stellarlend.io',
  market: 'xlm-usdc',
  borrower: 'GBORROWER',
  closeFactorBps: 5_000,
  iat: 990,
  exp: 1_050,
  nonce: 'n-1',
  ...over,
});
const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    return (error as CloseFactorError).code;
  }
  return 'NO_ERROR';
};

describe('close factor audience and origin claims (#1969)', () => {
  it('bounds a repayment by the quoted close factor', () => {
    const token = signCloseFactorClaims(claims(), key);
    const req = { market: 'xlm-usdc', borrower: 'GBORROWER', totalDebt: 1_000n, requested: 900n };
    expect(scopedMaxRepay(token, key, ctx, req)).toBe(500n);
    expect(scopedMaxRepay(token, key, ctx, { ...req, requested: 200n })).toBe(200n);
  });

  it.each([
    ['WRONG_AUDIENCE', claims({ aud: 'pool:btc-usdc' })],
    ['ORIGIN_NOT_ALLOWED', claims({ origin: 'https://evil.example' })],
    ['EXPIRED', claims({ iat: 900, exp: 990 })],
    ['NOT_YET_VALID', claims({ iat: 1_100, exp: 1_150 })],
    ['TTL_TOO_LONG', claims({ iat: 990, exp: 990 + 3_600 })],
    ['INVALID_CLOSE_FACTOR', claims({ closeFactorBps: 10_001 })],
    ['INVALID_CLOSE_FACTOR', claims({ closeFactorBps: 0.5 })],
  ])('refuses %s', (expected, c) => {
    expect(code(() => verifyCloseFactorClaims(signCloseFactorClaims(c, key), key, ctx))).toBe(expected);
  });

  it('refuses a tampered claim, a foreign key and a malformed token', () => {
    const token = signCloseFactorClaims(claims(), key);
    const [, sig] = token.split('.');
    const forged = `${Buffer.from(JSON.stringify(claims({ closeFactorBps: 10_000 }))).toString('base64url')}.${sig}`;
    expect(code(() => verifyCloseFactorClaims(forged, key, ctx))).toBe('BAD_SIGNATURE');
    expect(code(() => verifyCloseFactorClaims(token, Buffer.alloc(32, 8), ctx))).toBe('BAD_SIGNATURE');
    expect(code(() => verifyCloseFactorClaims('not-a-token', key, ctx))).toBe('MALFORMED_TOKEN');
    expect(code(() => verifyCloseFactorClaims(42 as unknown as string, key, ctx))).toBe('MALFORMED_TOKEN');
  });

  it('refuses a quote used for another borrower or market', () => {
    const token = signCloseFactorClaims(claims(), key);
    const req = { market: 'xlm-usdc', borrower: 'GOTHER', totalDebt: 1_000n, requested: 900n };
    expect(code(() => scopedMaxRepay(token, key, ctx, req))).toBe('SUBJECT_MISMATCH');
    expect(code(() => scopedMaxRepay(token, key, ctx, { ...req, borrower: 'GBORROWER', market: 'btc-usdc' }))).toBe('SUBJECT_MISMATCH');
  });

  it('allows the configured clock skew at the edges', () => {
    const token = signCloseFactorClaims(claims({ iat: 1_003, exp: 1_060 }), key);
    expect(verifyCloseFactorClaims(token, key, ctx).nonce).toBe('n-1');
    const late = signCloseFactorClaims(claims({ iat: 950, exp: 998 }), key);
    expect(verifyCloseFactorClaims(late, key, ctx).exp).toBe(998);
  });
});
