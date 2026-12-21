import { describe, expect, it, vi } from 'vitest';
import {
  assertEgressAllowed,
  EgressDeniedError,
  runVolatilityReplay,
} from './volatility_replay';

describe('volatility_replay egress allow-list (#1984)', () => {
  it('allows an allow-listed HTTPS endpoint and invokes onEgressAllowed', async () => {
    const onEgressAllowed = vi.fn();
    const samples = await runVolatilityReplay(
      'https://feeds.stellarlend.io/v1/xlm-usdc.json',
      { allowedHosts: ['feeds.stellarlend.io'], metrics: { onEgressAllowed } },
      async () => [
        { timestamp: 1_700_000_000, price: 0.12 },
        { timestamp: -1, price: Number.NaN },
      ],
    );

    expect(samples).toEqual([{ timestamp: 1_700_000_000, price: 0.12 }]);
    expect(onEgressAllowed).toHaveBeenCalledWith(
      'feeds.stellarlend.io',
      'https://feeds.stellarlend.io/v1/xlm-usdc.json',
    );
  });

  it('rejects non-allowlisted hosts, insecure schemes, credentials, and private/loopback IPs', () => {
    const onEgressDenied = vi.fn();
    const cfg = {
      allowedHosts: ['feeds.stellarlend.io', '127.0.0.1', '169.254.169.254'],
      metrics: { onEgressDenied },
    };

    expect(() => assertEgressAllowed('https://evil.example/data', cfg)).toThrow(EgressDeniedError);
    expect(() => assertEgressAllowed('http://feeds.stellarlend.io/data', cfg)).toThrow(EgressDeniedError);
    expect(() => assertEgressAllowed('https://user:pass@feeds.stellarlend.io/data', cfg)).toThrow(EgressDeniedError);
    expect(() => assertEgressAllowed('https://127.0.0.1/internal', cfg)).toThrow(EgressDeniedError);
    expect(() => assertEgressAllowed('https://169.254.169.254/latest/meta-data', cfg)).toThrow(EgressDeniedError);
    expect(onEgressDenied).toHaveBeenCalledTimes(5);
  });
});
