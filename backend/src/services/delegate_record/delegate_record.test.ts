import { describe, expect, it, vi } from 'vitest';
import {
  DelegateTokenError,
  MAX_DELEGATE_TOKEN_TTL_SECONDS,
  ScopedDelegateTokenService,
} from './index';

describe('ScopedDelegateTokenService (#1981)', () => {
  const secret = 'test-signing-secret-at-least-32-chars!!';

  it('issues and verifies short-lived scoped delegate tokens and blocks expiry, wrong scope, tampering, and revocation', () => {
    const onRejected = vi.fn();
    const svc = new ScopedDelegateTokenService(secret, { onRejected });

    expect(() =>
      svc.issue({
        delegator: 'GDELEGATOR',
        delegatee: 'GDELEGATEE',
        scopes: ['read'],
        ttlSeconds: MAX_DELEGATE_TOKEN_TTL_SECONDS + 1,
      }),
    ).toThrow(DelegateTokenError);

    const { token, claims } = svc.issue({
      delegator: 'GDELEGATOR',
      delegatee: 'GDELEGATEE',
      scopes: ['read', 'repay'],
      ttlSeconds: 60,
      nowSeconds: 1000,
    });

    expect(svc.verify(token, 'GDELEGATEE', 'repay', 1059).delegator).toBe('GDELEGATOR');
    expect(() => svc.verify(token, 'GDELEGATEE', 'borrow', 1010)).toThrow(/lacks required scope/);
    expect(() => svc.verify(token, 'GOTHER', 'read', 1010)).toThrow(/does not match caller/);
    expect(() => svc.verify(token, 'GDELEGATEE', 'read', 1060)).toThrow(/expired/);
    expect(() => svc.verify(`${token}x`, 'GDELEGATEE', 'read', 1010)).toThrow(/Invalid delegate token signature/);

    svc.revoke(claims.nonce);
    expect(() => svc.verify(token, 'GDELEGATEE', 'read', 1010)).toThrow(/revoked/);
    expect(onRejected).toHaveBeenCalledTimes(5);
  });
});
