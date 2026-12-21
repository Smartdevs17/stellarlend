import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { MAX_YIELD_BPS, MAX_YIELD_HISTORY_BYTES, readYieldHistoryBody, runYieldHistoryFuzz, validateYieldHistory, verifySignedYieldHistory } from './lender_yield_history';

const keys = generateKeyPairSync('ed25519');
const now = 1_000;
function payload(points: Array<[number, number]>): Uint8Array {
  const bytes = new Uint8Array(points.length * 16);
  const view = new DataView(bytes.buffer);
  points.forEach(([timestamp, yieldBps], index) => {
    view.setBigUint64(index * 16, BigInt(timestamp), false);
    view.setBigUint64(index * 16 + 8, BigInt(yieldBps), false);
  });
  return bytes;
}
const valid = payload([[900, 500], [1_000, 700]]);
const signed = (bytes: Uint8Array) => sign(null, Buffer.from(bytes), keys.privateKey);

describe('signed lender yield history (#1979)', () => {
  it('accepts a fresh signature and reports only the decision', () => {
    const onDecision = vi.fn();
    expect(verifySignedYieldHistory(valid.length, valid, signed(valid), keys.publicKey, now, 200, onDecision))
      .toEqual([{ timestampSecs: 900, yieldBps: 500 }, { timestampSecs: 1_000, yieldBps: 700 }]);
    expect(onDecision).toHaveBeenCalledWith('accepted');
  });

  it('checks byte and declared-length ceilings before verification', () => {
    expect(() => verifySignedYieldHistory(MAX_YIELD_HISTORY_BYTES + 1, new Uint8Array(), new Uint8Array(), keys.publicKey, now, 200)).toThrow();
    expect(() => verifySignedYieldHistory(valid.length + 1, valid, signed(valid), keys.publicKey, now, 200)).toThrow(/differs/);
  });

  it('rejects a forged or modified history', () => {
    const altered = valid.slice();
    altered[20] ^= 1;
    expect(() => verifySignedYieldHistory(altered.length, altered, signed(valid), keys.publicKey, now, 200)).toThrow(/signature/);
  });

  it('rejects short, malformed, unordered, future and stale histories', () => {
    expect(() => validateYieldHistory(payload([[1, 1]]), now, 20)).toThrow(/at least two/);
    expect(() => validateYieldHistory(new Uint8Array([1]), now, 20)).toThrow(/whole number/);
    expect(() => validateYieldHistory(payload([[900, 1], [899, 1]]), now, 200)).toThrow(/strictly increase/);
    expect(() => validateYieldHistory(payload([[900, 1], [1_001, 1]]), now, 200)).toThrow(/future/);
    expect(() => validateYieldHistory(payload([[10, 1], [20, 1]]), now, 200)).toThrow(/stale/);
  });

  it('enforces Content-Length and cancels an oversized stream', async () => {
    const encoder = new TextEncoder();
    const cancel = vi.fn();
    const response = {
      headers: { get: () => '1' },
      body: (async function* () { yield encoder.encode('xx'); })(),
      cancel,
    };
    await expect(readYieldHistoryBody(response)).rejects.toMatchObject({ code: 'length_mismatch' });
    expect(cancel).toHaveBeenCalledOnce();
    await expect(readYieldHistoryBody({ headers: { get: () => String(MAX_YIELD_HISTORY_BYTES + 1) }, body: null }))
      .rejects.toMatchObject({ code: 'too_large' });
    await expect(readYieldHistoryBody({ headers: { get: () => null }, body: null }))
      .rejects.toMatchObject({ code: 'length_mismatch' });
  });
  it('caps yield rates and reports an audit code without payload data', () => {
    const bad = payload([[900, 1], [1_000, MAX_YIELD_BPS + 1]]);
    const onDecision = vi.fn();
    expect(() => verifySignedYieldHistory(bad.length, bad, signed(bad), keys.publicKey, now, 200, onDecision)).toThrow(/ceiling/);
    expect(onDecision).toHaveBeenCalledWith('yield_out_of_bounds');
  });

  it('passes a deterministic fuzz sweep', () => {
    expect(runYieldHistoryFuzz(1979, 500)).toMatchObject({ passed: true, failures: [] });
  });
});