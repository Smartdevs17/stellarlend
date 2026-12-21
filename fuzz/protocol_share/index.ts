import {
  MAX_AMOUNT,
  MAX_RECIPIENTS,
  ProtocolShareError,
  splitProtocolShare,
  type ShareRecipient,
} from '../../contracts/rate_model/protocol_share';

/**
 * Deterministic fuzz harness for `contracts/rate_model/protocol_share.ts` (issue #1972).
 *
 * Each iteration draws an amount and a recipient set from a seeded PRNG and
 * checks the split's invariants. A second pass feeds hostile values and checks
 * they are refused with a ProtocolShareError, never a crash or a silent split.
 * The same seed always produces the same report, so a failure reproduces.
 */

export interface FuzzReport {
  seed: number;
  iterations: number;
  passed: boolean;
  failures: string[];
}

/** mulberry32: small, seedable, good enough for input generation. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const HOSTILE_AMOUNTS: unknown[] = ['-1', '1.0', '1e3', '', ' 1', '+1', '0x1', Number.NaN, Infinity, 2 ** 53, -1n, MAX_AMOUNT + 1n, null, undefined, [], {}];

function randomAmount(rand: () => number): bigint {
  const bits = BigInt(Math.floor(rand() * 127));
  const base = (1n << bits) - 1n;
  return base - (base > 0n ? BigInt(Math.floor(rand() * 1000)) % base : 0n);
}

function randomRecipients(rand: () => number): ShareRecipient[] {
  const count = Math.floor(rand() * (MAX_RECIPIENTS + 1));
  let budget = 10_000;
  return Array.from({ length: count }, (_, i) => {
    const bps = Math.floor(rand() * (budget + 1));
    budget -= bps;
    return { id: `r${i}`, bps };
  });
}

export function runProtocolShareFuzz({ seed, iterations }: { seed: number; iterations: number }): FuzzReport {
  const rand = prng(seed);
  const failures: string[] = [];

  for (let i = 0; i < iterations && failures.length < 10; i++) {
    const amount = randomAmount(rand);
    const recipients = randomRecipients(rand);
    const where = `iteration ${i} amount=${amount} recipients=${JSON.stringify(recipients)}`;
    try {
      const split = splitProtocolShare(amount, recipients);
      const shares = Object.values(split.recipients);
      const total = shares.reduce((sum, s) => sum + s, 0n) + split.suppliers;
      if (total !== amount) failures.push(`conservation broken: ${where}`);
      if (split.suppliers < 0n || shares.some((s) => s < 0n)) failures.push(`negative share: ${where}`);
      for (const r of recipients) {
        const exact = amount * BigInt(r.bps);
        const share = split.recipients[r.id]!;
        if (share * 10_000n > exact || (share + 1n) * 10_000n <= exact) failures.push(`not floored for ${r.id}: ${where}`);
      }
      const bigger = splitProtocolShare(amount + 1n > MAX_AMOUNT ? amount : amount + 1n, recipients);
      if (recipients.some((r) => bigger.recipients[r.id]! < split.recipients[r.id]!)) failures.push(`not monotonic: ${where}`);
    } catch (error) {
      failures.push(`threw on valid input: ${where}: ${(error as Error).message}`);
    }
  }

  for (const value of HOSTILE_AMOUNTS) {
    try {
      splitProtocolShare(value, []);
      failures.push(`accepted hostile amount ${String(value)}`);
    } catch (error) {
      if (!(error instanceof ProtocolShareError)) failures.push(`crashed on hostile amount ${String(value)}`);
    }
  }

  return { seed, iterations, passed: failures.length === 0, failures };
}
