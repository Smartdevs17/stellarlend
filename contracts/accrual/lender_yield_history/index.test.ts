/**
 * contracts/accrual/lender_yield_history/index.test.ts
 *
 * Unit tests for the lender yield history module (issue #1911).
 * Covers: stream reading, payload validation, signature verification,
 *         boundary conditions, and the deterministic fuzz sweep.
 */
import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_YIELD_BPS,
  MAX_YIELD_HISTORY_BYTES,
  readYieldHistoryBody,
  runYieldHistoryFuzz,
  validateYieldHistory,
  verifySignedYieldHistory,
} from './index';

// ── test helpers ─────────────────────────────────────────────────────────────

const keys = generateKeyPairSync('ed25519');
const NOW = 1_000;

function payload(points: Array<[number, number]>): Uint8Array {
  const bytes = new Uint8Array(points.length * 16);
  const view = new DataView(bytes.buffer);
  points.forEach(([timestamp, yieldBps], i) => {
    view.setBigUint64(i * 16, BigInt(timestamp), false);
    view.setBigUint64(i * 16 + 8, BigInt(yieldBps), false);
  });
  return bytes;
}

const signed = (bytes: Uint8Array): Uint8Array =>
  new Uint8Array(sign(null, Buffer.from(bytes), keys.privateKey));

const valid = payload([[900, 500], [NOW, 700]]);

// ── verifySignedYieldHistory ─────────────────────────────────────────────────

describe('verifySignedYieldHistory', () => {
  it('accepts a fresh valid signature and returns decoded points', () => {
    const onDecision = vi.fn();
    const result = verifySignedYieldHistory(
      valid.length,
      valid,
      signed(valid),
      keys.publicKey,
      NOW,
      200,
      onDecision,
    );
    expect(result).toEqual([
      { timestampSecs: 900, yieldBps: 500 },
      { timestampSecs: NOW, yieldBps: 700 },
    ]);
    expect(onDecision).toHaveBeenCalledOnce();
    expect(onDecision).toHaveBeenCalledWith('accepted');
  });

  it('reports only the decision code — never payload data', () => {
    const decisions: string[] = [];
    expect(() =>
      verifySignedYieldHistory(valid.length, valid, new Uint8Array(64), keys.publicKey, NOW, 200, c =>
        decisions.push(c),
      ),
    ).toThrow();
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toBe('bad_signature');
  });

  it('checks byte ceiling before signature', () => {
    expect(() =>
      verifySignedYieldHistory(
        MAX_YIELD_HISTORY_BYTES + 1,
        new Uint8Array(),
        new Uint8Array(),
        keys.publicKey,
        NOW,
        200,
      ),
    ).toThrow(/ceiling/);
  });

  it('rejects declared-length mismatch', () => {
    expect(() =>
      verifySignedYieldHistory(valid.length + 1, valid, signed(valid), keys.publicKey, NOW, 200),
    ).toThrow(/differs/);
  });

  it('rejects a forged or bit-flipped payload', () => {
    const altered = valid.slice();
    altered[20] ^= 1;
    expect(() =>
      verifySignedYieldHistory(altered.length, altered, signed(valid), keys.publicKey, NOW, 200),
    ).toThrow(/signature/);
  });

  it('rejects a signature of wrong length', () => {
    expect(() =>
      verifySignedYieldHistory(valid.length, valid, new Uint8Array(63), keys.publicKey, NOW, 200),
    ).toThrow(/signature/);
  });

  it('caps yield rates and reports the audit code without payload content', () => {
    const bad = payload([[900, 1], [NOW, MAX_YIELD_BPS + 1]]);
    const onDecision = vi.fn();
    expect(() =>
      verifySignedYieldHistory(bad.length, bad, signed(bad), keys.publicKey, NOW, 200, onDecision),
    ).toThrow(/ceiling/);
    expect(onDecision).toHaveBeenCalledWith('yield_out_of_bounds');
  });
});

// ── validateYieldHistory ─────────────────────────────────────────────────────

describe('validateYieldHistory', () => {
  it('accepts a minimal two-record history', () => {
    expect(validateYieldHistory(valid, NOW, 200)).toHaveLength(2);
  });

  it('rejects fewer than two records', () => {
    expect(() => validateYieldHistory(payload([[900, 1]]), NOW, 200)).toThrow(/at least two/);
  });

  it('rejects a payload that is not a whole number of records', () => {
    expect(() => validateYieldHistory(new Uint8Array([1]), NOW, 200)).toThrow(/whole number/);
  });

  it('rejects non-monotonic timestamps', () => {
    expect(() => validateYieldHistory(payload([[900, 1], [899, 1]]), NOW, 200)).toThrow(
      /strictly increase/,
    );
    expect(() => validateYieldHistory(payload([[900, 1], [900, 1]]), NOW, 200)).toThrow(
      /strictly increase/,
    );
  });

  it('rejects future records', () => {
    expect(() => validateYieldHistory(payload([[900, 1], [NOW + 1, 1]]), NOW, 200)).toThrow(
      /future/,
    );
  });

  it('rejects stale history (newest record outside the max-age window)', () => {
    expect(() => validateYieldHistory(payload([[10, 1], [20, 1]]), NOW, 200)).toThrow(/stale/);
  });

  it('rejects yield rates above the hard ceiling', () => {
    expect(() =>
      validateYieldHistory(payload([[900, 1], [NOW, MAX_YIELD_BPS + 1]]), NOW, 200),
    ).toThrow(/ceiling/);
  });

  it('rejects an invalid clock or maxAgeSecs', () => {
    expect(() => validateYieldHistory(valid, -1, 200)).toThrow(/non-negative/);
    expect(() => validateYieldHistory(valid, NOW, 0)).toThrow(/non-negative/);
  });
});

// ── readYieldHistoryBody ─────────────────────────────────────────────────────

describe('readYieldHistoryBody', () => {
  it('reads a well-formed body exactly matching Content-Length', async () => {
    const data = new Uint8Array([1, 2, 3, 4]);
    const response = {
      headers: { get: () => String(data.length) },
      body: (async function* () {
        yield data;
      })(),
    };
    expect(await readYieldHistoryBody(response)).toEqual(data);
  });

  it('requires Content-Length', async () => {
    await expect(
      readYieldHistoryBody({ headers: { get: () => null }, body: null }),
    ).rejects.toMatchObject({ code: 'length_mismatch' });
  });

  it('rejects a body exceeding the declared length and calls cancel', async () => {
    const cancel = vi.fn();
    const response = {
      headers: { get: () => '1' },
      body: (async function* () {
        yield new Uint8Array([1, 2]);
      })(),
      cancel,
    };
    await expect(readYieldHistoryBody(response)).rejects.toMatchObject({ code: 'length_mismatch' });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('rejects a Content-Length above the ceiling', async () => {
    await expect(
      readYieldHistoryBody({ headers: { get: () => String(MAX_YIELD_HISTORY_BYTES + 1) }, body: null }),
    ).rejects.toMatchObject({ code: 'too_large' });
  });

  it('rejects a body shorter than the declared length', async () => {
    const response = {
      headers: { get: () => '4' },
      body: (async function* () {
        yield new Uint8Array([1, 2]);
      })(),
    };
    await expect(readYieldHistoryBody(response)).rejects.toMatchObject({ code: 'length_mismatch' });
  });

  it('rejects a non-integer Content-Length', async () => {
    await expect(
      readYieldHistoryBody({ headers: { get: () => 'abc' }, body: null }),
    ).rejects.toMatchObject({ code: 'malformed' });
  });
});

// ── fuzz sweep ───────────────────────────────────────────────────────────────

describe('runYieldHistoryFuzz', () => {
  it('passes a deterministic sweep of 500 iterations', () => {
    expect(runYieldHistoryFuzz(1911, 500)).toMatchObject({ passed: true, failures: [] });
  });
});
