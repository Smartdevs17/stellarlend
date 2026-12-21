/**
 * Volatility replay fetch with content-length ceilings (issue #1976).
 *
 * `backend/src/lib/volatility_replay.ts` checks *where* a replay is fetched
 * from (egress allow-list) and declares a `maxBytes` setting, but never
 * enforced it: a hostile or compromised source could stream an unbounded body.
 * This module enforces size before and during the read:
 *
 * 1. `Content-Length` must be present (unless `allowMissingContentLength`) and
 *    a plain non-negative integer no larger than the ceiling; checked before a
 *    byte of the body is read.
 * 2. The body is read incrementally and aborted as soon as it passes the
 *    declared length or the ceiling, whichever is smaller.
 * 3. A body shorter than declared is refused (truncated or tampered).
 * 4. At most `maxSamples` samples are accepted, and each must be well-formed.
 *
 * Mirrors the on-chain ceilings in `contracts/flashloan/volatility_replay`.
 */
import { assertEgressAllowed, type EgressAllowListConfig, type VolatilitySample } from '../../backend/src/lib/volatility_replay';

export const DEFAULT_MAX_REPLAY_BYTES = 5 * 1024 * 1024;
export const DEFAULT_MAX_REPLAY_SAMPLES = 256;

export type ReplayCeilingReason =
  | 'missing_content_length'
  | 'invalid_content_length'
  | 'content_too_large'
  | 'body_exceeds_declared_length'
  | 'body_shorter_than_declared'
  | 'too_many_samples'
  | 'malformed_body';

export class ReplayCeilingError extends Error {
  constructor(
    readonly reason: ReplayCeilingReason,
    message: string,
  ) {
    super(message);
    this.name = 'ReplayCeilingError';
  }
}

export interface ReplayResponse {
  headers: { get(name: string): string | null };
  body: AsyncIterable<Uint8Array> | null;
  /** Called to stop the transfer when a ceiling is hit (e.g. AbortController.abort). */
  cancel?: () => void;
}

export interface ReplayCeilingConfig extends EgressAllowListConfig {
  maxSamples?: number;
  allowMissingContentLength?: boolean;
  onCeilingExceeded?: (url: string, reason: ReplayCeilingReason, bytes: number) => void;
  onReplayAccepted?: (url: string, bytes: number, samples: number) => void;
}

/** Read the body within the ceilings; returns the raw bytes. */
export async function readBoundedBody(response: ReplayResponse, maxBytes: number, allowMissing = false): Promise<Uint8Array> {
  const header = response.headers.get('content-length');
  let declared: number | undefined;
  if (header === null) {
    if (!allowMissing) throw new ReplayCeilingError('missing_content_length', 'Content-Length is required');
  } else {
    if (!/^\d{1,16}$/.test(header.trim())) throw new ReplayCeilingError('invalid_content_length', 'Content-Length must be a non-negative integer');
    declared = Number(header.trim());
    if (declared > maxBytes) throw new ReplayCeilingError('content_too_large', `declared ${declared} bytes exceeds ${maxBytes}`);
  }

  const limit = declared ?? maxBytes;
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      total += chunk.byteLength;
      if (total > limit) {
        response.cancel?.();
        throw declared === undefined
          ? new ReplayCeilingError('content_too_large', `body exceeds ${maxBytes} bytes`)
          : new ReplayCeilingError('body_exceeds_declared_length', `body exceeds declared ${declared} bytes`);
      }
      chunks.push(chunk);
    }
  }
  if (declared !== undefined && total < declared) {
    throw new ReplayCeilingError('body_shorter_than_declared', `body has ${total} of ${declared} declared bytes`);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export function parseReplaySamples(bytes: Uint8Array, maxSamples: number): VolatilitySample[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new ReplayCeilingError('malformed_body', 'body is not valid UTF-8 JSON');
  }
  if (!Array.isArray(parsed)) throw new ReplayCeilingError('malformed_body', 'body must be a JSON array');
  if (parsed.length > maxSamples) throw new ReplayCeilingError('too_many_samples', `${parsed.length} samples exceeds ${maxSamples}`);
  return parsed.map((s, i) => {
    if (!s || typeof s !== 'object' || !Number.isFinite((s as VolatilitySample).timestamp) || !Number.isFinite((s as VolatilitySample).price)) {
      throw new ReplayCeilingError('malformed_body', `sample ${i} is malformed`);
    }
    return { timestamp: (s as VolatilitySample).timestamp, price: (s as VolatilitySample).price };
  });
}

/**
 * Fetch a replay window: egress allow-list first, then the size ceilings,
 * then sample validation. Every ceiling hit is reported to `onCeilingExceeded`.
 */
export async function fetchBoundedVolatilityReplay(
  sourceUrl: string,
  config: ReplayCeilingConfig,
  fetcher: (url: string) => Promise<ReplayResponse>,
): Promise<VolatilitySample[]> {
  const url = assertEgressAllowed(sourceUrl, config).toString();
  const maxBytes = config.maxBytes ?? DEFAULT_MAX_REPLAY_BYTES;
  const maxSamples = config.maxSamples ?? DEFAULT_MAX_REPLAY_SAMPLES;
  let bytes: Uint8Array | undefined;
  try {
    bytes = await readBoundedBody(await fetcher(url), maxBytes, config.allowMissingContentLength);
    const samples = parseReplaySamples(bytes, maxSamples).filter((s) => s.timestamp > 0 && s.price > 0);
    config.onReplayAccepted?.(url, bytes.byteLength, samples.length);
    return samples;
  } catch (error) {
    if (error instanceof ReplayCeilingError) config.onCeilingExceeded?.(url, error.reason, bytes?.byteLength ?? 0);
    throw error;
  }
}
