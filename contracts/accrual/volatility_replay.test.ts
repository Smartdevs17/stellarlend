import { describe, expect, it, vi } from 'vitest';
import { EgressDeniedError } from '../../backend/src/lib/volatility_replay';
import {
  ReplayCeilingError,
  fetchBoundedVolatilityReplay,
  parseReplaySamples,
  readBoundedBody,
  type ReplayCeilingReason,
  type ReplayResponse,
} from './volatility_replay';

const enc = new TextEncoder();

function response(body: string | Uint8Array[], contentLength?: string | null): ReplayResponse & { cancel: ReturnType<typeof vi.fn> } {
  const chunks = typeof body === 'string' ? [enc.encode(body)] : body;
  const len = contentLength === undefined ? String(chunks.reduce((n, c) => n + c.byteLength, 0)) : contentLength;
  return {
    headers: { get: (name: string) => (name.toLowerCase() === 'content-length' ? len : null) },
    body: (async function* () {
      for (const c of chunks) yield c;
    })(),
    cancel: vi.fn(),
  };
}

async function reasonOf(promise: Promise<unknown>): Promise<ReplayCeilingReason | undefined> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ReplayCeilingError) return error.reason;
    throw error;
  }
  return undefined;
}

const SAMPLES = JSON.stringify([
  { timestamp: 1, price: 100 },
  { timestamp: 2, price: 101 },
]);

describe('volatility replay content-length ceilings (#1976)', () => {
  it('reads a body within its declared length and the ceiling', async () => {
    expect(new TextDecoder().decode(await readBoundedBody(response(SAMPLES), 1_000))).toBe(SAMPLES);
  });

  it('refuses a missing, invalid or oversized Content-Length before reading', async () => {
    expect(await reasonOf(readBoundedBody(response(SAMPLES, null), 1_000))).toBe('missing_content_length');
    expect(await reasonOf(readBoundedBody(response(SAMPLES, '-1'), 1_000))).toBe('invalid_content_length');
    expect(await reasonOf(readBoundedBody(response(SAMPLES, '12, 12'), 1_000))).toBe('invalid_content_length');
    expect(await reasonOf(readBoundedBody(response(SAMPLES, '1001'), 1_000))).toBe('content_too_large');
  });

  it('aborts a body that runs past the declared length', async () => {
    const r = response([enc.encode('[1,'), enc.encode('2,3]')], '3');
    expect(await reasonOf(readBoundedBody(r, 1_000))).toBe('body_exceeds_declared_length');
    expect(r.cancel).toHaveBeenCalledTimes(1);
  });

  it('refuses a body shorter than declared', async () => {
    expect(await reasonOf(readBoundedBody(response('[1]', '10'), 1_000))).toBe('body_shorter_than_declared');
  });

  it('without Content-Length (when allowed) still stops at the ceiling', async () => {
    const r = response([enc.encode('x'.repeat(600)), enc.encode('x'.repeat(600))], null);
    expect(await reasonOf(readBoundedBody(r, 1_000, true))).toBe('content_too_large');
    expect(r.cancel).toHaveBeenCalled();
    expect(new TextDecoder().decode(await readBoundedBody(response('[]', null), 1_000, true))).toBe('[]');
  });

  it('caps the sample count and refuses malformed bodies', () => {
    expect(parseReplaySamples(enc.encode(SAMPLES), 2)).toHaveLength(2);
    expect(() => parseReplaySamples(enc.encode(SAMPLES), 1)).toThrow(ReplayCeilingError);
    expect(() => parseReplaySamples(enc.encode('{"a":1}'), 10)).toThrow(/JSON array/);
    expect(() => parseReplaySamples(enc.encode('not json'), 10)).toThrow(/valid UTF-8 JSON/);
    expect(() => parseReplaySamples(new Uint8Array([0xff, 0xfe]), 10)).toThrow(ReplayCeilingError);
    expect(() => parseReplaySamples(enc.encode('[{"timestamp":"x","price":1}]'), 10)).toThrow(/sample 0/);
  });
});

describe('fetchBoundedVolatilityReplay (#1976)', () => {
  const base = { allowedHosts: ['replay.example.com'], maxBytes: 1_000, maxSamples: 10 };

  it('fetches, validates and reports an accepted replay', async () => {
    const accepted = vi.fn();
    const samples = await fetchBoundedVolatilityReplay('https://replay.example.com/w', { ...base, onReplayAccepted: accepted }, async () => response(SAMPLES));
    expect(samples).toEqual([{ timestamp: 1, price: 100 }, { timestamp: 2, price: 101 }]);
    expect(accepted).toHaveBeenCalledWith('https://replay.example.com/w', SAMPLES.length, 2);
  });

  it('checks egress before fetching anything', async () => {
    const fetcher = vi.fn();
    await expect(fetchBoundedVolatilityReplay('https://evil.example.net/', base, fetcher)).rejects.toBeInstanceOf(EgressDeniedError);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('reports every ceiling hit to the metrics hook', async () => {
    const exceeded = vi.fn();
    await expect(
      fetchBoundedVolatilityReplay('https://replay.example.com/w', { ...base, onCeilingExceeded: exceeded }, async () => response(SAMPLES, '5000')),
    ).rejects.toBeInstanceOf(ReplayCeilingError);
    expect(exceeded).toHaveBeenCalledWith('https://replay.example.com/w', 'content_too_large', 0);
  });
});
