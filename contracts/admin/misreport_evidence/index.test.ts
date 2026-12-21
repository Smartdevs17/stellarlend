import { describe, expect, it, vi } from 'vitest';
import {
  MisreportEvidenceError,
  MisreportEvidenceRegistry,
  misreportDeviationBps,
  misreportEvidenceMessage,
  type MisreportEvidence,
} from './index';
import {
  MisreportEvidenceKeeperClient,
  createMockMisreportEvidenceBinding,
} from '../../../../packages/keeper-sdk/misreport_evidence';

const signature = 'a'.repeat(64);

function evidence(overrides: Partial<MisreportEvidence> = {}): MisreportEvidence {
  return {
    id: 'ev-1',
    reporter: 'keeper-1',
    oracle: 'oracle-1',
    feed: 'XLM/USDC',
    reason: 'price_deviation',
    reportedPrice: '100',
    observedPrice: '105',
    ledger: 42,
    observedAt: 1_000,
    signature,
    ...overrides,
  };
}

function setup(requireSignature = true) {
  const events: string[] = [];
  const verifySignature = vi.fn(() => true);
  const registry = new MisreportEvidenceRegistry(
    { requireSignature, minDeviationBps: 50, maxEvidenceAgeSeconds: 600 },
    {
      nowSeconds: () => 1_100,
      verifySignature,
      isAdmin: (account) => account === 'admin-1',
      onEvent: (event) => events.push(`${event.type}:${event.code ?? 'ok'}`),
    },
  );
  return { registry, events, verifySignature };
}

describe('misreport evidence intake (#1936)', () => {
  it('accepts fresh evidence with a valid signature and audits it', () => {
    const { registry, events, verifySignature } = setup();
    const stored = registry.submit(evidence());
    expect(stored.status).toBe('open');
    expect(stored.deviationBps).toBe(500);
    expect(verifySignature).toHaveBeenCalledWith(evidence(), misreportEvidenceMessage(evidence()));
    expect(events).toEqual(['submitted:ok']);
    expect(registry.listOpen('oracle-1')).toHaveLength(1);
  });

  it('rejects duplicates, stale observations and evidence below the deviation floor', () => {
    const { registry, events } = setup();
    registry.submit(evidence());
    expect(() => registry.submit(evidence())).toThrow(MisreportEvidenceError);
    expect(() => registry.submit(evidence({ id: 'ev-2', observedAt: 100 }))).toThrow(/STALE|older|policy/);
    expect(() => registry.submit(evidence({ id: 'ev-3', reportedPrice: '100', observedPrice: '100' }))).toThrow(/threshold/);
    expect(events.filter((event) => event.startsWith('rejected'))).toHaveLength(3);
  });

  it('rejects malformed evidence, unsupported reasons and bad signatures', () => {
    const { registry } = setup();
    expect(() => registry.submit(evidence({ id: '' }))).toThrow(/identifiers/);
    expect(() => registry.submit(evidence({ id: 'bad id' }))).toThrow(/identifiers/);
    expect(() => registry.submit(evidence({ reason: 'nope' as MisreportEvidence['reason'] }))).toThrow(/reason/);
    expect(() => registry.submit(evidence({ reportedPrice: '-1' }))).toThrow(/unsigned integer/);
    expect(() => registry.submit(evidence({ signature: undefined }))).toThrow(/signature/);
    expect(() => registry.submit(evidence({ reporter: 'oracle-1' }))).toThrow(/itself/);
  });

  it('adjudicates once with an admin and refuses non-admins, then refuses replay', () => {
    const { registry, events } = setup();
    registry.submit(evidence());
    expect(() => registry.adjudicate('ev-1', 'keeper-1', 'upheld')).toThrow(/admin/);
    const resolved = registry.adjudicate('ev-1', 'admin-1', 'upheld', 1_200, 'confirmed');
    expect(resolved.status).toBe('upheld');
    expect(resolved.reviewer).toBe('admin-1');
    expect(() => registry.adjudicate('ev-1', 'admin-1', 'dismissed')).toThrow(/already/);
    expect(events).toEqual(['submitted:ok', 'rejected:UNAUTHORIZED_REVIEWER', 'upheld:ok', 'rejected:ALREADY_RESOLVED']);
  });

  it('computes deviation in basis points and refuses zero prices', () => {
    expect(misreportDeviationBps(100n, 105n)).toBe(500);
    expect(misreportDeviationBps(105n, 100n)).toBe(476);
    expect(() => misreportDeviationBps(0n, 1n)).toThrow(MisreportEvidenceError);
  });
});

describe('misreport evidence keeper bindings (#1936)', () => {
  it('builds signed evidence with mock-friendly bindings and submits it', async () => {
    const binding = createMockMisreportEvidenceBinding(2_000);
    binding.sign = () => signature;
    binding.verifySignature = () => true;
    const client = new MisreportEvidenceKeeperClient(binding, { minDeviationBps: 50, maxEvidenceAgeSeconds: 600 });
    const receipt = await client.submit({
      id: 'keeper-ev-1',
      reporter: 'keeper-1',
      oracle: 'oracle-1',
      feed: 'XLM/USDC',
      reason: 'price_deviation',
      reportedPrice: '100',
      observedPrice: '105',
      ledger: 7,
    });
    expect(receipt.id).toBe('keeper-ev-1');
    expect(receipt.evidence.signature).toBe(signature);
    expect(binding.submitted).toHaveLength(1);
    await expect(
      client.submit({
        id: 'keeper-ev-1',
        reporter: 'keeper-1',
        oracle: 'oracle-1',
        feed: 'XLM/USDC',
        reason: 'price_deviation',
        reportedPrice: '100',
        observedPrice: '105',
        ledger: 7,
      }),
    ).rejects.toThrow(/already exists/);
  });

  it('can use stub bindings to exercise submission failure paths', async () => {
    const binding = createMockMisreportEvidenceBinding(2_000);
    binding.sign = () => signature;
    binding.verifySignature = () => true;
    const events: string[] = [];
    binding.onEvent = (event) => events.push(`${event.type}:${event.code ?? 'ok'}`);
    const client = new MisreportEvidenceKeeperClient(binding);
    binding.failNext(new Error('rpc unavailable'));
    await expect(
      client.submit({
        id: 'keeper-ev-2',
        reporter: 'keeper-1',
        oracle: 'oracle-2',
        feed: 'XLM/USDC',
        reason: 'wrong_feed',
        reportedPrice: '100',
        observedPrice: '110',
        ledger: 8,
      }),
    ).rejects.toThrow('rpc unavailable');
    expect(events).toContain('rejected:INVALID_EVIDENCE');
  });
});
