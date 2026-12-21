import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  SupplyCapError,
  SupplyCapGovernor,
  supplyCapMessage,
  type SupplyCapAuditEvent,
  type SupplyCapIntent,
} from './supply_cap';

const council = generateKeyPairSync('ed25519');
const outsider = generateKeyPairSync('ed25519');
const pem = council.publicKey.export({ type: 'spki', format: 'pem' }).toString();

const intent = (over: Partial<SupplyCapIntent> = {}): SupplyCapIntent => ({
  asset: 'USDC',
  currentCap: '1000000',
  newCap: '1200000',
  nonce: 'cap-1',
  expiresAt: 2_000,
  signer: 'council',
  ...over,
});
const signed = (i: SupplyCapIntent, key = council.privateKey) => ({ intent: i, signature: sign(null, supplyCapMessage(i), key).toString('base64') });
const state = { cap: 1_000_000n, totalSupplied: 800_000n };
const setup = () => {
  const events: SupplyCapAuditEvent[] = [];
  return { gov: new SupplyCapGovernor({ signers: { council: pem }, maxIncreaseBps: 2_500 }, (e) => events.push(e)), events };
};
const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return (e as SupplyCapError).code;
  }
  return 'APPLIED';
};

describe('supply cap signed intents (#1971)', () => {
  it('applies a signed increase within the step limit and audits it', () => {
    const { gov, events } = setup();
    expect(gov.apply(state, signed(intent()), 1_000)).toEqual({ cap: 1_200_000n, totalSupplied: 800_000n });
    expect(events).toEqual([{ asset: 'USDC', signer: 'council', nonce: 'cap-1', outcome: 'applied', previousCap: '1000000', newCap: '1200000' }]);
  });

  it('refuses a replayed nonce', () => {
    const { gov } = setup();
    const s = signed(intent({ newCap: '1000000' }));
    gov.apply(state, s, 1_000);
    expect(code(() => gov.apply(state, s, 1_001))).toBe('NONCE_REPLAYED');
  });

  it('refuses a tampered cap, an outsider key and an unknown signer', () => {
    const { gov, events } = setup();
    const s = signed(intent());
    expect(code(() => gov.apply(state, { ...s, intent: { ...s.intent, newCap: '1250000' } }, 1_000))).toBe('BAD_SIGNATURE');
    expect(code(() => gov.apply(state, signed(intent(), outsider.privateKey), 1_000))).toBe('BAD_SIGNATURE');
    expect(code(() => gov.apply(state, signed(intent({ signer: 'mallory' })), 1_000))).toBe('UNKNOWN_SIGNER');
    expect(events.map((e) => e.outcome)).toEqual(['BAD_SIGNATURE', 'BAD_SIGNATURE', 'UNKNOWN_SIGNER']);
  });

  it('a rejected intent does not burn its nonce', () => {
    const { gov } = setup();
    expect(code(() => gov.apply({ ...state, cap: 900_000n }, signed(intent()), 1_000))).toBe('STALE_CURRENT_CAP');
    expect(code(() => gov.apply(state, signed(intent()), 1_000))).toBe('APPLIED');
  });

  it.each([
    ['EXPIRED', intent({ expiresAt: 1_000 })],
    ['STEP_TOO_LARGE', intent({ newCap: '1250001' })],
    ['BELOW_SUPPLIED', intent({ newCap: '700000' })],
    ['MALFORMED_INTENT', intent({ newCap: '1.2e6' })],
    ['MALFORMED_INTENT', intent({ newCap: '-5' })],
    ['MALFORMED_INTENT', intent({ nonce: '' })],
  ])('refuses %s', (expected, i) => {
    expect(code(() => setup().gov.apply(state, signed(i), 1_000))).toBe(expected);
  });

  it('allows a cut below supplied only when the intent says so', () => {
    const next = setup().gov.apply(state, signed(intent({ newCap: '500000', allowBelowSupplied: true })), 1_000);
    expect(next.cap).toBe(500_000n);
  });

  it('refuses hostile envelopes without throwing anything but SupplyCapError', () => {
    const { gov } = setup();
    expect(code(() => gov.apply(state, null as never, 1_000))).toBe('MALFORMED_INTENT');
    expect(code(() => gov.apply(state, { intent: intent(), signature: 5 } as never, 1_000))).toBe('MALFORMED_INTENT');
  });
});
