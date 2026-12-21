import { describe, expect, it } from 'vitest';
import { EgressDeniedError } from '../backend/src/lib/volatility_replay';
import {
  ADR_LINKS,
  assertPriceSourceEgress,
  evaluateAuctionHaircut,
  haircutValue,
  MAX_HAIRCUT_BPS,
  PRICE_SCALE,
  runHaircutFuzz,
} from './collateral_haircut';

function config() {
  const allowed: string[] = [];
  const denied: string[] = [];
  return {
    allowed,
    denied,
    cfg: {
      sources: [
        { id: 1, host: 'prices.example.com' },
        { id: 2, host: 'feed.example.org:8443' },
      ],
      metrics: { onEgressAllowed: (host: string) => allowed.push(host), onEgressDenied: (_: string, reason: string) => denied.push(reason) },
    },
  };
}

const reasonOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    if (error instanceof EgressDeniedError) return error.reason;
    throw error;
  }
  return undefined;
};

describe('collateral haircut egress allow-list (#1975)', () => {
  it('allows a source only at its own host and reports it', () => {
    const { cfg, allowed } = config();
    expect(assertPriceSourceEgress(1, 'https://prices.example.com/v1/xlm', cfg).hostname).toBe('prices.example.com');
    expect(assertPriceSourceEgress(2, 'https://feed.example.org:8443/p', cfg).port).toBe('8443');
    expect(allowed).toEqual(['prices.example.com', 'feed.example.org:8443']);
  });

  it('refuses unknown sources and cross-source hosts', () => {
    const { cfg, denied } = config();
    expect(reasonOf(() => assertPriceSourceEgress(9, 'https://prices.example.com/', cfg))).toBe('source_not_allowlisted:9');
    expect(reasonOf(() => assertPriceSourceEgress(1, 'https://feed.example.org:8443/p', cfg))).toMatch(/^host_not_allowlisted/);
    expect(denied).toHaveLength(2);
  });

  it('refuses hostile URLs even for an allow-listed source', () => {
    const { cfg } = config();
    expect(reasonOf(() => assertPriceSourceEgress(1, 'http://prices.example.com/', cfg))).toMatch(/^disallowed_scheme/);
    expect(reasonOf(() => assertPriceSourceEgress(1, 'https://user:pw@prices.example.com/', cfg))).toBe('embedded_credentials_not_allowed');
    expect(reasonOf(() => assertPriceSourceEgress(1, 'https://127.0.0.1/', cfg))).toMatch(/^private_or_local_host/);
    expect(reasonOf(() => assertPriceSourceEgress(1, 'https://prices.example.com.evil.io/', cfg))).toMatch(/^host_not_allowlisted/);
    expect(reasonOf(() => assertPriceSourceEgress(1, 'not a url', cfg))).toBe('invalid_url');
  });
});

describe('collateral haircut math (#1975)', () => {
  it('applies the haircut and floors in the protocol favour', () => {
    expect(haircutValue(100n, 2n * PRICE_SCALE, 2_000)).toBe(160n);
    expect(haircutValue(3n, 2n * PRICE_SCALE, 3_333)).toBe(4n);
  });

  it('rejects invalid inputs', () => {
    expect(() => haircutValue(-1n, PRICE_SCALE, 0)).toThrow(RangeError);
    expect(() => haircutValue(1n, 0n, 0)).toThrow(RangeError);
    expect(() => haircutValue(1n, PRICE_SCALE, MAX_HAIRCUT_BPS + 1)).toThrow(RangeError);
    expect(() => haircutValue(1n, PRICE_SCALE, 1.5)).toThrow(RangeError);
  });

  it('passes a deterministic 1,000-iteration fuzz sweep and emits completion hook', () => {
    const reports: number[] = [];
    const report = runHaircutFuzz({
      seed: 1975,
      iterations: 1_000,
      hooks: { onFuzzCompleted: (r) => reports.push(r.iterations) },
    });
    expect(report.failures).toEqual([]);
    expect(report.passed).toBe(true);
    expect(reports).toEqual([1_000]);
  });
});

describe('auction collateral haircut parity and ADR links (#1990)', () => {
  const policy = {
    minHaircutBps: 500,
    baseHaircutBps: 1_500,
    maxVolatilitySurchargeBps: 2_500,
    maxPriceAgeSecs: 300,
  };

  it('exposes valid ADR links', () => {
    expect(ADR_LINKS.adrProcess).toBe('docs/adr/0001-record-architecture-decisions.md');
    expect(ADR_LINKS.auctionCollateralHaircut).toBe('docs/adr/0002-auction-collateral-haircut.md');
  });

  it('evaluates auction valuations, clamps at MAX_HAIRCUT_BPS, and emits hooks', () => {
    const valuations: number[] = [];
    const rejected: string[] = [];
    const v = evaluateAuctionHaircut(
      policy,
      { amount: 100n, price: 2n * PRICE_SCALE, publishedAtSecs: 1_000, nowSecs: 1_100, volatilitySurchargeBps: 500 },
      { onAuctionValuation: (res) => valuations.push(res.effectiveHaircutBps), onPolicyRejected: (r) => rejected.push(r) },
    );
    expect(v).toEqual({
      grossValue: 200n,
      haircutValue: 160n,
      discountAmount: 40n,
      effectiveHaircutBps: 2_000,
    });
    expect(valuations).toEqual([2_000]);

    const clamped = evaluateAuctionHaircut(
      { minHaircutBps: 500, baseHaircutBps: 8_000, maxVolatilitySurchargeBps: 2_000, maxPriceAgeSecs: 300 },
      { amount: 100n, price: PRICE_SCALE, publishedAtSecs: 100, nowSecs: 100, volatilitySurchargeBps: 2_000 },
    );
    expect(clamped.effectiveHaircutBps).toBe(MAX_HAIRCUT_BPS);
    expect(clamped.haircutValue).toBe(10n);

    expect(() =>
      evaluateAuctionHaircut(
        policy,
        { amount: 10n, price: PRICE_SCALE, publishedAtSecs: 1_000, nowSecs: 1_301, volatilitySurchargeBps: 0 },
        { onPolicyRejected: (r) => rejected.push(r) },
      ),
    ).toThrow(RangeError);
    expect(() =>
      evaluateAuctionHaircut(
        policy,
        { amount: 10n, price: PRICE_SCALE, publishedAtSecs: 1_001, nowSecs: 1_000, volatilitySurchargeBps: 0 },
        { onPolicyRejected: (r) => rejected.push(r) },
      ),
    ).toThrow(RangeError);
    expect(rejected).toEqual(['stale_price:301', 'price_from_future']);
  });
});
