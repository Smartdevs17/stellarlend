import {
  CloseFactorError,
  scopedMaxRepay,
  type VerifyContext,
} from '../../packages/stellarlend-math/close_factor/index';

/**
 * Developer portal endpoint that previews a liquidation's maximum repayment
 * from a scoped close factor quote (issue #1969).
 *
 * The request's Origin header must match the quote's `origin` claim, so a
 * quote lifted from one site cannot be replayed from another. Every outcome is
 * logged and counted; the raw token is never logged.
 */

export interface CloseFactorRequest {
  originHeader: string | undefined;
  token: string;
  market: string;
  borrower: string;
  totalDebt: string;
  requested: string;
}

export interface PortalLogger {
  info(event: string, fields: Record<string, unknown>): void;
  warn(event: string, fields: Record<string, unknown>): void;
}

export interface PortalMetrics {
  increment(name: string, tags: Record<string, string>): void;
}

export interface CloseFactorDeps {
  key: Buffer;
  audience: string;
  allowedOrigins: readonly string[];
  now: () => number;
  logger: PortalLogger;
  metrics: PortalMetrics;
}

export interface PortalResponse {
  status: number;
  body: { maxRepay: string } | { error: string; code: string };
}

const INTEGER = /^\d{1,39}$/;

export function handleCloseFactorPreview(req: CloseFactorRequest, deps: CloseFactorDeps): PortalResponse {
  const refuse = (status: number, code: string, message: string): PortalResponse => {
    deps.logger.warn('close_factor.preview.refused', { code, market: req.market, origin: req.originHeader ?? null });
    deps.metrics.increment('close_factor.preview', { outcome: 'refused', code });
    return { status, body: { error: message, code } };
  };

  if (!INTEGER.test(req.totalDebt ?? '') || !INTEGER.test(req.requested ?? '')) {
    return refuse(400, 'INVALID_AMOUNT', 'totalDebt and requested must be non-negative integer strings');
  }

  const ctx: VerifyContext = {
    audience: deps.audience,
    allowedOrigins: req.originHeader ? deps.allowedOrigins.filter((o) => o === req.originHeader) : [],
    nowSecs: Math.floor(deps.now() / 1000),
  };

  try {
    const maxRepay = scopedMaxRepay(req.token, deps.key, ctx, {
      market: req.market,
      borrower: req.borrower,
      totalDebt: BigInt(req.totalDebt),
      requested: BigInt(req.requested),
    });
    deps.logger.info('close_factor.preview.ok', { market: req.market });
    deps.metrics.increment('close_factor.preview', { outcome: 'ok', code: 'OK' });
    return { status: 200, body: { maxRepay: maxRepay.toString() } };
  } catch (error) {
    if (error instanceof CloseFactorError) {
      const status = error.code === 'MALFORMED_TOKEN' ? 400 : 403;
      return refuse(status, error.code, error.message);
    }
    throw error;
  }
}
