import { describe, expect, it, vi } from 'vitest';
import { BackupOracleError, MAX_QUOTE_AGE_SECS, MAX_QUOTE_BYTES, readBoundedQuoteBody, routeBackupOracleQuote, type BoundedResponse } from './backup_oracle_routing';

const encoder = new TextEncoder();
const sources = [
  { id: 1, host: 'primary.example.com', url: 'https://primary.example.com/q' },
  { id: 2, host: 'backup.example.com', url: 'https://backup.example.com/q' },
];
const quote = (sourceId: number, price: string, publishedAtSecs: number) => JSON.stringify({ sourceId, price, publishedAtSecs });

function response(text: string | null, contentLength?: string | null): BoundedResponse & { cancel: ReturnType<typeof vi.fn> } {
  const bytes = text === null ? [] : [encoder.encode(text)];
  const declared = contentLength === undefined ? String(bytes[0]?.byteLength ?? 0) : contentLength;
  return {
    headers: { get: () => declared },
    body: (async function* () { for (const chunk of bytes) yield chunk; })(),
    cancel: vi.fn(),
  };
}

const options = (overrides: Partial<Parameters<typeof routeBackupOracleQuote>[0]> = {}) => ({ sources, nowSecs: 100, ...overrides });

describe('backup oracle routing (#1978)', () => {
  it('uses the first valid source and reports it', async () => {
    const accepted = vi.fn();
    const result = await routeBackupOracleQuote({ ...options(), metrics: { accepted } }, async () => response(quote(1, '123', 99)));
    expect(result).toMatchObject({ sourceId: 1, price: 123n, skippedSources: 0 });
    expect(accepted).toHaveBeenCalledWith(1, 0);
  });

  it('falls through an oversized primary to the backup', async () => {
    let calls = 0;
    const result = await routeBackupOracleQuote(options(), async () => {
      calls++;
      return calls === 1 ? response('x'.repeat(MAX_QUOTE_BYTES + 1)) : response(quote(2, '77', 99));
    });
    expect(result).toMatchObject({ sourceId: 2, price: 77n, skippedSources: 1 });
  });

  it('requires valid Content-Length and exact streamed bytes', async () => {
    await expect(readBoundedQuoteBody(response('x', null))).rejects.toMatchObject({ code: 'missing_content_length' });
    await expect(readBoundedQuoteBody(response('x', '1, 1'))).rejects.toMatchObject({ code: 'invalid_content_length' });
    await expect(readBoundedQuoteBody(response('x', '100'))).rejects.toMatchObject({ code: 'body_length_mismatch' });
  });

  it('cancels a stream as soon as it passes its declared size', async () => {
    const oversize = response('x'.repeat(21), '1');
    await expect(readBoundedQuoteBody(oversize, 20)).rejects.toBeInstanceOf(BackupOracleError);
    expect(oversize.cancel).toHaveBeenCalledOnce();
  });

  it('skips stale, future, zero-price and mismatched-source quotes', async () => {
    for (const body of [quote(1, '1', 0), quote(1, '1', 101), quote(2, '1', 99), quote(1, '0', 99)]) {
      await expect(routeBackupOracleQuote({ ...options(), sources: sources.slice(0, 1) }, async () => response(body)))
        .rejects.toMatchObject({ code: 'no_usable_quote' });
    }
  });

  it('blocks unapproved egress before fetching', async () => {
    const fetcher = vi.fn();
    await expect(routeBackupOracleQuote({ ...options(), sources: [{ id: 1, host: 'primary.example.com', url: 'http://127.0.0.1/x' }] }, fetcher))
      .rejects.toMatchObject({ code: 'no_usable_quote' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('enforces a hard quote-age ceiling', async () => {
    await expect(routeBackupOracleQuote({ ...options(), maxQuoteAgeSecs: MAX_QUOTE_AGE_SECS + 1 }, async () => response(quote(1, '1', 99))))
      .rejects.toMatchObject({ code: 'invalid_config' });
  });

  it('rejects duplicate or unbounded source configuration', async () => {
    const tooMany = Array.from({ length: 9 }, (_, i) => ({ id: i + 1, host: 'x.example', url: 'https://x.example' }));
    await expect(routeBackupOracleQuote({ ...options(), sources: tooMany }, async () => response('')))
      .rejects.toMatchObject({ code: 'invalid_config' });
    await expect(routeBackupOracleQuote({ ...options(), sources: [{ id: 1, host: 'primary.example.com', url: 'https://primary.example.com/q' }, { id: 1, host: 'backup.example.com', url: 'https://backup.example.com/q' }] }, async () => response('')))
      .rejects.toMatchObject({ code: 'invalid_config' });
  });
});