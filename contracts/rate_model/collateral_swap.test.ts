import { afterEach, describe, expect, it, vi } from 'vitest';
import { EgressDeniedError } from '../../backend/src/lib/volatility_replay';
import {
  CollateralSwapEgressError,
  fetchCollateralSwapQuote,
  MAX_COLLATERAL_SWAP_REDIRECTS,
} from './collateral_swap';

afterEach(() => {
  vi.unstubAllGlobals();
});

function response(
  url: string,
  status: number,
  headers: Record<string, string> = {},
): Response {
  const result = new Response(null, { status, headers });
  Object.defineProperty(result, 'url', { value: url });
  return result;
}

function mockFetch(handler: (url: string, options?: RequestInit) => Response) {
  const fetcher = vi.fn((input: RequestInfo | URL, options?: RequestInit) =>
    Promise.resolve(handler(String(input), options)),
  );
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

const config = { allowedHosts: ['quotes.example.com', 'api.example.com'] };

describe('collateral swap quote egress allow-list (#1963)', () => {
  it('fetches an allowed HTTPS quote with manual redirect mode', async () => {
    const fetcher = mockFetch((url) => response(url, 200));
    const result = await fetchCollateralSwapQuote(
      'https://quotes.example.com/swap',
      config,
    );

    expect(result.status).toBe(200);
    expect(fetcher).toHaveBeenCalledWith(
      'https://quotes.example.com/swap',
      { redirect: 'manual' },
    );
  });

  it.each([
    'https://evil.example.net/swap',
    'http://quotes.example.com/swap',
    'https://user:password@quotes.example.com/swap',
    'https://127.0.0.1/swap',
  ])('refuses an unsafe quote URL before network access: %s', async (url) => {
    const fetcher = mockFetch(() => response('', 200));
    await expect(fetchCollateralSwapQuote(url, config)).rejects.toBeInstanceOf(EgressDeniedError);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('does not allow HTTP even if the shared config opts into insecure HTTP', async () => {
    const fetcher = mockFetch(() => response('', 200));
    await expect(
      fetchCollateralSwapQuote(
        'http://quotes.example.com/swap',
        { ...config, allowInsecureHttp: true },
      ),
    ).rejects.toBeInstanceOf(EgressDeniedError);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('revalidates every redirect before making the next request', async () => {
    const fetcher = mockFetch((url) => (
      url === 'https://quotes.example.com/swap'
        ? response(url, 302, { location: 'https://evil.example.net/steal' })
        : response(url, 200)
    ));

    await expect(
      fetchCollateralSwapQuote('https://quotes.example.com/swap', config),
    ).rejects.toBeInstanceOf(EgressDeniedError);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('reports allow and deny decisions through the configured metrics hooks', async () => {
    const onEgressAllowed = vi.fn();
    const onEgressDenied = vi.fn();
    const metricsConfig = {
      ...config,
      metrics: { onEgressAllowed, onEgressDenied },
    };

    mockFetch((url) => response(url, 200));
    await fetchCollateralSwapQuote('https://quotes.example.com/swap', metricsConfig);
    expect(onEgressAllowed).toHaveBeenCalledWith(
      'quotes.example.com',
      'https://quotes.example.com/swap',
    );

    await expect(
      fetchCollateralSwapQuote('https://evil.example.net/swap', metricsConfig),
    ).rejects.toBeInstanceOf(EgressDeniedError);
    expect(onEgressDenied).toHaveBeenCalledWith(
      'https://evil.example.net/swap',
      'host_not_allowlisted:evil.example.net',
    );
  });

  it('follows an allowed redirect and rejects fetchers that auto-follow it', async () => {
    const fetcher = mockFetch((url) => (
      url === 'https://quotes.example.com/swap'
        ? response(url, 307, { location: 'https://api.example.com/quote' })
        : response(url, 200)
    ));
    const result = await fetchCollateralSwapQuote(
      'https://quotes.example.com/swap',
      config,
    );
    expect(result.url).toBe('https://api.example.com/quote');
    expect(fetcher).toHaveBeenCalledTimes(2);

    const autoFollowingFetcher = mockFetch(() => response('https://api.example.com/quote', 200));
    await expect(
      fetchCollateralSwapQuote('https://quotes.example.com/swap', config),
    ).rejects.toMatchObject({
      code: 'REDIRECT_FOLLOWED_AUTOMATICALLY',
    } satisfies Partial<CollateralSwapEgressError>);
  });

  it('caps redirect loops and requires a successful upstream response', async () => {
    const loopingFetcher = mockFetch((url) => (
      response(url, 302, { location: '/swap' })
    ));
    await expect(
      fetchCollateralSwapQuote('https://quotes.example.com/swap', config),
    ).rejects.toMatchObject({ code: 'TOO_MANY_REDIRECTS' });
    expect(loopingFetcher).toHaveBeenCalledTimes(MAX_COLLATERAL_SWAP_REDIRECTS + 1);

    vi.unstubAllGlobals();
    mockFetch((url) => response(url, 302));
    await expect(
      fetchCollateralSwapQuote('https://quotes.example.com/swap', config),
    ).rejects.toMatchObject({ code: 'MISSING_REDIRECT_LOCATION' });

    vi.unstubAllGlobals();
    mockFetch((url) => response(url, 503));
    await expect(
      fetchCollateralSwapQuote('https://quotes.example.com/swap', config),
    ).rejects.toMatchObject({ code: 'UPSTREAM_HTTP_ERROR' });
  });
});
