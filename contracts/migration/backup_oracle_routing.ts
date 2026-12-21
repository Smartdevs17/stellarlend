import { assertEgressAllowed, EgressDeniedError } from '../../backend/src/lib/volatility_replay';

export const MAX_BACKUP_SOURCES = 8;
export const MAX_QUOTE_BYTES = 8 * 1024;
export const DEFAULT_MAX_QUOTE_AGE_SECS = 60;
export const MAX_QUOTE_AGE_SECS = 3_600;

export type BackupRejectCode = 'invalid_config' | 'egress_denied' | 'missing_content_length' | 'invalid_content_length' | 'content_too_large' | 'body_length_mismatch' | 'invalid_quote' | 'stale_quote' | 'future_quote' | 'fetch_failed' | 'no_usable_quote';

export class BackupOracleError extends Error {
  readonly code: BackupRejectCode;
  constructor(code: BackupRejectCode, message: string) {
    super(message);
    this.name = 'BackupOracleError';
    this.code = code;
  }
}

export interface BackupOracleSource { id: number; host: string; url: string }
export interface BackupOracleQuote { sourceId: number; price: bigint; publishedAtSecs: number; skippedSources: number }
export interface BoundedResponse { headers: { get(name: string): string | null }; body: AsyncIterable<Uint8Array> | null; cancel?: () => void }
export interface BackupRouterMetrics {
  accepted?: (sourceId: number, skipped: number) => void;
  rejected?: (sourceId: number, code: BackupRejectCode) => void;
  egressAllowed?: (host: string, url: string) => void;
  egressDenied?: (url: string, reason: string) => void;
}
export interface BackupRouterOptions { sources: readonly BackupOracleSource[]; maxQuoteAgeSecs?: number; nowSecs: number; metrics?: BackupRouterMetrics }

function validateSources(sources: readonly BackupOracleSource[]): void {
  if (!Array.isArray(sources) || sources.length === 0 || sources.length > MAX_BACKUP_SOURCES) {
    throw new BackupOracleError('invalid_config', 'source list must contain 1..8 entries');
  }
  const ids = new Set<number>();
  for (const source of sources) {
    if (!Number.isSafeInteger(source.id) || source.id <= 0 || ids.has(source.id) || typeof source.host !== 'string' || !source.host.trim() || typeof source.url !== 'string') {
      throw new BackupOracleError('invalid_config', 'source ids must be unique and each source needs a host and URL');
    }
    ids.add(source.id);
  }
}

/** Read a quote body while enforcing its declared length and the hard byte ceiling. */
export async function readBoundedQuoteBody(response: BoundedResponse, maxBytes = MAX_QUOTE_BYTES): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_QUOTE_BYTES) throw new BackupOracleError('invalid_config', 'maxBytes must be in 1..=8192');
  const rawLength = response.headers.get('content-length');
  if (rawLength === null) throw new BackupOracleError('missing_content_length', 'Content-Length is required for backup quotes');
  if (!/^\d{1,10}$/.test(rawLength.trim())) throw new BackupOracleError('invalid_content_length', 'Content-Length must be a plain non-negative integer');
  const declaredLength = Number(rawLength.trim());
  if (!Number.isSafeInteger(declaredLength) || declaredLength > maxBytes) throw new BackupOracleError('content_too_large', `quote length exceeds ${maxBytes} bytes`);

  const chunks: Uint8Array[] = [];
  let total = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      total += chunk.byteLength;
      if (total > declaredLength || total > maxBytes) {
        response.cancel?.();
        throw new BackupOracleError(total > maxBytes ? 'content_too_large' : 'body_length_mismatch', 'quote body exceeds its declared or allowed length');
      }
      chunks.push(chunk);
    }
  }
  if (total !== declaredLength) throw new BackupOracleError('body_length_mismatch', 'quote body length differs from Content-Length');
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.byteLength; }
  return output;
}

function parseQuote(bytes: Uint8Array, sourceId: number): { price: bigint; publishedAtSecs: number } {
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new BackupOracleError('invalid_quote', 'quote must be UTF-8 JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BackupOracleError('invalid_quote', 'quote must be an object');
  const quote = value as Record<string, unknown>;
  if (quote.sourceId !== sourceId || typeof quote.price !== 'string' || !/^[1-9]\d{0,37}$/.test(quote.price) || !Number.isSafeInteger(quote.publishedAtSecs) || Number(quote.publishedAtSecs) < 0) {
    throw new BackupOracleError('invalid_quote', 'quote fields are malformed or source id does not match');
  }
  return { price: BigInt(quote.price), publishedAtSecs: Number(quote.publishedAtSecs) };
}

/** Fetch sources in configured priority order; any bad source falls through to the next. */
export async function routeBackupOracleQuote(options: BackupRouterOptions, fetcher: (url: string) => Promise<BoundedResponse>): Promise<BackupOracleQuote> {
  validateSources(options.sources);
  const maxAge = options.maxQuoteAgeSecs ?? DEFAULT_MAX_QUOTE_AGE_SECS;
  if (!Number.isSafeInteger(options.nowSecs) || options.nowSecs < 0 || !Number.isSafeInteger(maxAge) || maxAge < 1 || maxAge > MAX_QUOTE_AGE_SECS) throw new BackupOracleError('invalid_config', 'clock and quote age must be within the hard bounds');

  let skipped = 0;
  for (const source of options.sources) {
    try {
      const url = assertEgressAllowed(source.url, {
        allowedHosts: [source.host],
        metrics: {
          onEgressAllowed: (host, safeUrl) => options.metrics?.egressAllowed?.(host, safeUrl),
          onEgressDenied: (rawUrl, reason) => options.metrics?.egressDenied?.(rawUrl, reason),
        },
      });
      const quote = parseQuote(await readBoundedQuoteBody(await fetcher(url.toString())), source.id);
      if (quote.publishedAtSecs > options.nowSecs) { options.metrics?.rejected?.(source.id, 'future_quote'); skipped++; continue; }
      if (options.nowSecs - quote.publishedAtSecs > maxAge) { options.metrics?.rejected?.(source.id, 'stale_quote'); skipped++; continue; }
      options.metrics?.accepted?.(source.id, skipped);
      return { ...quote, sourceId: source.id, skippedSources: skipped };
    } catch (error) {
      const code = error instanceof BackupOracleError ? error.code : error instanceof EgressDeniedError ? 'egress_denied' : 'fetch_failed';
      options.metrics?.rejected?.(source.id, code);
      skipped++;
    }
  }
  throw new BackupOracleError('no_usable_quote', 'no usable quote among ' + options.sources.length + ' configured sources');
}