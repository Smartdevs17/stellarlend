import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { capAttestationMessage, checkDepositHeadroom, type CapAttestation } from './index';

const gov = generateKeyPairSync('ed25519');
const other = generateKeyPairSync('ed25519');
const governancePublicKeyPem = gov.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const att: CapAttestation = { asset: 'USDC', cap: '1000', totalSupplied: '900', issuedAt: 1_000 };
const sig = (a: CapAttestation, key = gov.privateKey) => sign(null, capAttestationMessage(a), key).toString('base64');
const opts = { governancePublicKeyPem, nowSecs: 1_030 };

describe('portal supply cap headroom (#1971)', () => {
  it('reports headroom and whether a deposit fits', () => {
    const onResult = vi.fn();
    expect(checkDepositHeadroom(att, sig(att), 'USDC', 100n, { ...opts, onResult })).toEqual({ ok: true, headroom: 100n, fits: true });
    expect(checkDepositHeadroom(att, sig(att), 'USDC', 101n, { ...opts, onResult })).toEqual({ ok: true, headroom: 100n, fits: false });
    expect(onResult.mock.calls).toEqual([['USDC', 'fits'], ['USDC', 'exceeds_cap']]);
  });

  it('reports zero headroom when supply is already over the cap', () => {
    const over = { ...att, totalSupplied: '1200' };
    expect(checkDepositHeadroom(over, sig(over), 'USDC', 1n, opts)).toEqual({ ok: true, headroom: 0n, fits: false });
  });

  it('refuses an injected cap or a foreign signature', () => {
    const s = sig(att);
    expect(checkDepositHeadroom({ ...att, cap: '1000000' }, s, 'USDC', 1n, opts)).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    expect(checkDepositHeadroom(att, sig(att, other.privateKey), 'USDC', 1n, opts)).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
  });

  it('refuses another asset, stale or future attestations and malformed input', () => {
    expect(checkDepositHeadroom(att, sig(att), 'XLM', 1n, opts)).toEqual({ ok: false, reason: 'WRONG_ASSET' });
    expect(checkDepositHeadroom(att, sig(att), 'USDC', 1n, { ...opts, nowSecs: 1_061 })).toEqual({ ok: false, reason: 'STALE' });
    const future = { ...att, issuedAt: 1_100 };
    expect(checkDepositHeadroom(future, sig(future), 'USDC', 1n, opts)).toEqual({ ok: false, reason: 'STALE' });
    const bad = { ...att, cap: '1e3' };
    expect(checkDepositHeadroom(bad, sig(bad), 'USDC', 1n, opts)).toEqual({ ok: false, reason: 'MALFORMED' });
    expect(checkDepositHeadroom(att, sig(att), 'USDC', -1n, opts)).toEqual({ ok: false, reason: 'MALFORMED' });
  });
});
