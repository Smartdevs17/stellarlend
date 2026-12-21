import { describe, expect, it, vi } from 'vitest';
import { signCloseFactorClaims } from '../../packages/stellarlend-math/close_factor/index';
import { handleCloseFactorPreview, type CloseFactorDeps } from './close_factor';

const key = Buffer.alloc(32, 3);
const APP = 'https://app.stellarlend.io';
const token = signCloseFactorClaims(
  { aud: 'portal', origin: APP, market: 'xlm-usdc', borrower: 'GB', closeFactorBps: 5_000, iat: 1_000, exp: 1_060, nonce: 'x' },
  key,
);

const deps = (): CloseFactorDeps => ({
  key,
  audience: 'portal',
  allowedOrigins: [APP, 'https://docs.stellarlend.io'],
  now: () => 1_010_000,
  logger: { info: vi.fn(), warn: vi.fn() },
  metrics: { increment: vi.fn() },
});
const req = { originHeader: APP, token, market: 'xlm-usdc', borrower: 'GB', totalDebt: '1000', requested: '800' };

describe('portal close factor preview (#1969)', () => {
  it('returns the bounded repayment and records success', () => {
    const d = deps();
    expect(handleCloseFactorPreview(req, d)).toEqual({ status: 200, body: { maxRepay: '500' } });
    expect(d.metrics.increment).toHaveBeenCalledWith('close_factor.preview', { outcome: 'ok', code: 'OK' });
  });

  it('refuses a quote replayed from another allowed origin', () => {
    const d = deps();
    const res = handleCloseFactorPreview({ ...req, originHeader: 'https://docs.stellarlend.io' }, d);
    expect(res).toMatchObject({ status: 403, body: { code: 'ORIGIN_NOT_ALLOWED' } });
    expect(d.logger.warn).toHaveBeenCalledWith('close_factor.preview.refused', expect.objectContaining({ code: 'ORIGIN_NOT_ALLOWED' }));
  });

  it('refuses a request with no Origin header', () => {
    expect(handleCloseFactorPreview({ ...req, originHeader: undefined }, deps())).toMatchObject({ status: 403 });
  });

  it('rejects hostile amounts before verifying anything', () => {
    for (const totalDebt of ['-1', '1e9', '12.5', '', '9'.repeat(40)]) {
      expect(handleCloseFactorPreview({ ...req, totalDebt }, deps())).toMatchObject({ status: 400, body: { code: 'INVALID_AMOUNT' } });
    }
  });

  it('never logs the token', () => {
    const d = deps();
    handleCloseFactorPreview({ ...req, token: `${token}x` }, d);
    handleCloseFactorPreview(req, d);
    const logged = JSON.stringify([...(d.logger.warn as any).mock.calls, ...(d.logger.info as any).mock.calls]);
    expect(logged).not.toContain(token.split('.')[1]);
  });
});
