import { describe, expect, it } from 'vitest';
import {
  DispatchError,
  SignedIntentDispatcher,
  issueScopedToken,
  signIntent,
  type AuditEvent,
  type Intent,
} from './signed_intent_dispatcher';

const key = Buffer.alloc(32, 1);
const keys: Record<string, Buffer> = { GHOLDER: key };

const setup = (maxTtl?: number) => {
  const events: AuditEvent[] = [];
  const d = new SignedIntentDispatcher((h) => keys[h], (e) => events.push(e), maxTtl);
  return { d, events };
};
const token = () => issueScopedToken('GHOLDER', 'pool-1', ['supply', 'repay'], 100, 120);
const intent = (over: Partial<Intent> = {}): Intent => ({
  holder: 'GHOLDER',
  pool: 'pool-1',
  action: 'supply',
  amount: '500',
  nonce: 'n1',
  deadline: 200,
  ...over,
});
const code = (fn: () => void): string => {
  try {
    fn();
  } catch (e) {
    return (e as DispatchError).code;
  }
  return 'ACCEPTED';
};

describe('signed intent dispatcher (#1970)', () => {
  it('accepts a signed, in-scope intent and audits it', () => {
    const { d, events } = setup();
    const i = intent();
    expect(code(() => d.dispatch(token(), i, signIntent(i, key), 150))).toBe('ACCEPTED');
    expect(events).toEqual([{ at: 150, holder: 'GHOLDER', pool: 'pool-1', action: 'supply', nonce: 'n1', outcome: 'accepted' }]);
  });

  it('refuses a replay and audits both attempts', () => {
    const { d, events } = setup();
    const i = intent();
    d.dispatch(token(), i, signIntent(i, key), 150);
    expect(code(() => d.dispatch(token(), i, signIntent(i, key), 151))).toBe('NONCE_REPLAYED');
    expect(events.map((e) => e.outcome)).toEqual(['accepted', 'NONCE_REPLAYED']);
  });

  it('refuses tampered amounts, unknown holders and garbage signatures without burning the nonce', () => {
    const { d } = setup();
    const i = intent();
    const sig = signIntent(i, key);
    expect(code(() => d.dispatch(token(), { ...i, amount: '5000' }, sig, 150))).toBe('BAD_SIGNATURE');
    expect(code(() => d.dispatch(token(), i, 'AAAA', 150))).toBe('BAD_SIGNATURE');
    expect(code(() => d.dispatch(token(), i, 42 as unknown as string, 150))).toBe('BAD_SIGNATURE');
    const stranger = intent({ holder: 'GSTRANGER' });
    expect(code(() => d.dispatch(token(), stranger, signIntent(stranger, key), 150))).toBe('BAD_SIGNATURE');
    expect(code(() => d.dispatch(token(), i, sig, 150))).toBe('ACCEPTED');
  });

  it.each([
    ['SCOPE_MISSING', intent({ action: 'borrow' }), 150],
    ['POOL_MISMATCH', intent({ pool: 'pool-2' }), 150],
    ['TOKEN_NOT_YET_VALID', intent(), 99],
    ['TOKEN_EXPIRED', intent(), 220],
    ['INTENT_EXPIRED', intent({ deadline: 140 }), 150],
    ['INVALID_AMOUNT', intent({ amount: '0' }), 150],
    ['INVALID_AMOUNT', intent({ amount: '-1' }), 150],
    ['INVALID_AMOUNT', intent({ amount: '1.5' }), 150],
  ])('refuses %s', (expected, i, now) => {
    const { d } = setup();
    expect(code(() => d.dispatch(token(), i, signIntent(i, key), now))).toBe(expected);
  });

  it('refuses a token for another holder', () => {
    const { d } = setup();
    const t = { ...token(), holder: 'GOTHER' };
    expect(code(() => d.dispatch(t, intent(), signIntent(intent(), key), 150))).toBe('HOLDER_MISMATCH');
  });

  it('keeps tokens short-lived at issue and at dispatch', () => {
    expect(() => issueScopedToken('GHOLDER', 'pool-1', ['supply'], 0, 3_600)).toThrow(DispatchError);
    expect(() => issueScopedToken('GHOLDER', 'pool-1', ['supply'], 0, 0)).toThrow(DispatchError);
    const { d } = setup(60);
    expect(code(() => d.dispatch(token(), intent(), signIntent(intent(), key), 150))).toBe('TOKEN_TTL_TOO_LONG');
  });
});
