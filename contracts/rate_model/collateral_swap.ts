/**
 * Restricts collateral-swap quote requests to configured HTTPS egress hosts.
 * Every redirect is handled manually and checked before following it.
 */
import {
  assertEgressAllowed,
  type EgressAllowListConfig,
} from '../../backend/src/lib/volatility_replay';

export const MAX_COLLATERAL_SWAP_REDIRECTS = 3;

export type CollateralSwapEgressErrorCode =
  | 'MISSING_REDIRECT_LOCATION'
  | 'INVALID_REDIRECT_LOCATION'
  | 'TOO_MANY_REDIRECTS'
  | 'REDIRECT_FOLLOWED_AUTOMATICALLY'
  | 'UPSTREAM_HTTP_ERROR';

export class CollateralSwapEgressError extends Error {
  constructor(
    readonly code: CollateralSwapEgressErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'CollateralSwapEgressError';
  }
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Fetch a quote without allowing untrusted input or redirects to expand
 * outbound access beyond the configured HTTPS host allow-list.
 */
export async function fetchCollateralSwapQuote(
  quoteUrl: string,
  config: EgressAllowListConfig,
): Promise<Response> {
  const egressConfig = { ...config, allowInsecureHttp: false };
  let current = assertEgressAllowed(quoteUrl, egressConfig);

  for (let redirects = 0; ; redirects += 1) {
    const requestUrl = current.toString();
    const response = await fetch(requestUrl, { redirect: 'manual' });

    let responseUrl: URL;
    try {
      responseUrl = new URL(response.url);
    } catch {
      throw new CollateralSwapEgressError(
        'REDIRECT_FOLLOWED_AUTOMATICALLY',
        'Quote fetch returned an invalid response URL',
      );
    }
    if (responseUrl.toString() !== requestUrl) {
      throw new CollateralSwapEgressError(
        'REDIRECT_FOLLOWED_AUTOMATICALLY',
        'Quote fetcher followed a redirect despite manual redirect mode',
      );
    }

    if (REDIRECT_STATUSES.has(response.status)) {
      if (redirects >= MAX_COLLATERAL_SWAP_REDIRECTS) {
        throw new CollateralSwapEgressError(
          'TOO_MANY_REDIRECTS',
          `Quote endpoint exceeded ${MAX_COLLATERAL_SWAP_REDIRECTS} redirects`,
        );
      }

      const location = response.headers.get('location');
      if (!location) {
        throw new CollateralSwapEgressError(
          'MISSING_REDIRECT_LOCATION',
          'Quote endpoint returned a redirect without a Location header',
        );
      }

      let redirectUrl: URL;
      try {
        redirectUrl = new URL(location, current);
      } catch {
        throw new CollateralSwapEgressError(
          'INVALID_REDIRECT_LOCATION',
          'Quote endpoint returned an invalid redirect Location',
        );
      }
      current = assertEgressAllowed(redirectUrl.toString(), egressConfig);
      continue;
    }

    if (response.status < 200 || response.status >= 300) {
      throw new CollateralSwapEgressError(
        'UPSTREAM_HTTP_ERROR',
        `Quote endpoint returned HTTP ${response.status}`,
      );
    }
    return response;
  }
}
