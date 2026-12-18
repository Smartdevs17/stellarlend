// Run: make accrual-index-test
//   (node --experimental-strip-types --test contracts/migration/accrual_index/accrual_index.test.ts)
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  DEFAULT_INDEX_PATH,
  DEFAULT_RATES_PATH,
  RAY,
  ScheduleError,
  checkPublished,
  computeIndex,
  fromScaled,
  grow,
  indexAt,
  loadSchedule,
  main,
  parseSchedule,
  perSecondRates,
  scheduleHash,
  serialize,
  toScaled,
  type AssetSchedule,
  type RateSchedule,
} from '../../pool/accrual_index.ts';

const YEAR = 31_536_000;

function schedule(overrides: Partial<RateSchedule> = {}): RateSchedule {
  return {
    version: 1,
    asOf: 1_000 + YEAR,
    assets: [
      {
        asset: 'XLM',
        reserveFactorBps: 1_000,
        segments: [{ from: 1_000, borrowRateBps: 1_000, utilizationBps: 5_000 }],
      },
    ],
    ...overrides,
  };
}

function problems(input: unknown): string[] {
  try {
    parseSchedule(input);
    return [];
  } catch (error) {
    assert.ok(error instanceof ScheduleError);
    return error.problems;
  }
}

describe('committed snapshot', () => {
  it('index.json is up to date with rates.json (what accrual-index-check enforces)', () => {
    const expected = computeIndex(loadSchedule(DEFAULT_RATES_PATH));
    assert.deepEqual(checkPublished(expected, readFileSync(DEFAULT_INDEX_PATH, 'utf8')), { ok: true });
  });
});

describe('parseSchedule', () => {
  it('accepts a valid schedule', () => {
    assert.deepEqual(problems(schedule()), []);
  });

  it('rejects wrong top-level shapes', () => {
    assert.deepEqual(problems(null), ['schedule must be a JSON object']);
    const p = problems({ version: 2, asOf: 0, assets: [] });
    assert.ok(p.includes('version must be 1'));
    assert.ok(p.some((m) => m.startsWith('asOf')));
    assert.ok(p.includes('assets must be a non-empty array'));
  });

  it('validates assets and reserve factors', () => {
    const base = schedule().assets[0]!;
    const p = problems(schedule({ assets: [base, { ...base }, { ...base, asset: 'xlm', reserveFactorBps: 10_001 }, 'x' as never] }));
    assert.ok(p.includes('XLM: duplicate asset'));
    assert.ok(p.includes('assets[2].asset must be an uppercase asset code'));
    assert.ok(p.some((m) => m.includes('reserveFactorBps')));
    assert.ok(p.includes('assets[3] must be an object'));
  });

  it('validates segments: order, bounds, units', () => {
    const asset = (segments: unknown[]): RateSchedule => schedule({ assets: [{ asset: 'XLM', reserveFactorBps: 0, segments } as AssetSchedule] });
    assert.ok(problems(asset([])).includes('XLM: segments must be a non-empty array'));
    const p = problems(
      asset([
        { from: 2_000, borrowRateBps: 100, utilizationBps: 100 },
        { from: 2_000, borrowRateBps: 100_001, utilizationBps: 10_001 },
        { from: 0, borrowRateBps: 1, utilizationBps: 1 },
        { from: 2 * YEAR, borrowRateBps: 1, utilizationBps: 1 },
        7,
      ]),
    );
    assert.ok(p.some((m) => m.includes('segments[1].from must be after')));
    assert.ok(p.some((m) => m.includes('basis points, not percent')));
    assert.ok(p.some((m) => m.includes('segments[1].utilizationBps')));
    assert.ok(p.some((m) => m.includes('segments[2].from must be a positive integer')));
    assert.ok(p.some((m) => m.includes('segments[3].from is after asOf')));
    assert.ok(p.some((m) => m.includes('segments[4] must be an object')));
    assert.match(new ScheduleError(['a', 'b']).message, /invalid rate schedule:\n {2}- a\n {2}- b/);
  });
});

describe('index math', () => {
  it('derives supply rate from borrow rate, utilization and reserve factor', () => {
    const { borrow, supply } = perSecondRates({ from: 1, borrowRateBps: 1_000, utilizationBps: 5_000 }, 1_000);
    assert.equal(borrow, RAY / 10n / 31_536_000n);
    assert.equal(supply, (borrow * 45n) / 100n); // 50 % utilization × 90 % after reserves
  });

  it('matches simple interest over one year (cross-checked against closed form)', () => {
    const point = indexAt(schedule().assets[0]!, 1_000 + YEAR);
    // Closed form: 1 + rate × time. Per-second rate truncation costs < 1e-12 relative.
    const close = (actual: string, expected: bigint) => {
      const diff = BigInt(actual) - expected;
      assert.ok((diff < 0n ? -diff : diff) < RAY / 10n ** 12n, `${actual} vs ${expected}`);
    };
    close(point.borrowIndex, (RAY * 110n) / 100n);
    close(point.supplyIndex, RAY + (RAY * 10n * 50n * 90n) / 1_000_000n); // 10 % × 50 % × 90 %
  });

  it('compounds at segment boundaries', () => {
    const asset: AssetSchedule = {
      asset: 'XLM',
      reserveFactorBps: 0,
      segments: [
        { from: 0 + 1, borrowRateBps: 1_000, utilizationBps: 10_000 },
        { from: 1 + YEAR, borrowRateBps: 1_000, utilizationBps: 10_000 },
      ],
    };
    const end = indexAt(asset, 1 + 2 * YEAR);
    // (1.1)^2 = 1.21 rather than 1.2 for a single two-year segment.
    const diff = BigInt(end.borrowIndex) - (RAY * 121n) / 100n;
    assert.ok((diff < 0n ? -diff : diff) < RAY / 10n ** 12n);
    // Full utilization and no reserve factor: supply equals borrow up to rounding direction.
    const gap = BigInt(end.borrowIndex) - BigInt(end.supplyIndex);
    assert.ok(gap >= 0n && gap <= 2n);
  });

  it('rounds borrow up and supply down, so borrowIndex >= supplyIndex', () => {
    assert.equal(grow(RAY, 1n, 1n, false), RAY + 1n);
    assert.equal(grow(RAY + 1n, 1n, 1n, true), RAY + 2n + 1n);
    assert.equal(grow(RAY + 1n, 1n, 1n, false), RAY + 2n);
    const published = computeIndex(loadSchedule(DEFAULT_RATES_PATH));
    for (const a of published.assets) {
      for (const c of a.checkpoints) assert.ok(BigInt(c.borrowIndex) >= BigInt(c.supplyIndex));
    }
  });

  it('is flat at the start, monotonic over time and rejects earlier timestamps', () => {
    const asset = schedule().assets[0]!;
    assert.deepEqual(indexAt(asset, 1_000), { timestamp: 1_000, supplyIndex: RAY.toString(), borrowIndex: RAY.toString() });
    let previous = RAY;
    for (const t of [1_001, 5_000, 1_000_000, 1_000 + YEAR]) {
      const next = BigInt(indexAt(asset, t).borrowIndex);
      assert.ok(next > previous);
      previous = next;
    }
    assert.throws(() => indexAt(asset, 999), RangeError);
    assert.throws(() => indexAt({ ...asset, segments: [] }, 1_000), RangeError);
  });

  it('zero rates keep the index at 1 RAY', () => {
    const asset: AssetSchedule = { asset: 'X', reserveFactorBps: 10_000, segments: [{ from: 1, borrowRateBps: 0, utilizationBps: 0 }] };
    assert.deepEqual(indexAt(asset, 1 + YEAR), { timestamp: 1 + YEAR, supplyIndex: RAY.toString(), borrowIndex: RAY.toString() });
  });
});

describe('scaled balances (migration helpers)', () => {
  it('round-trips without creating value', () => {
    const index = 1_016_712_999_000_473_893_263_935_810n;
    for (const amount of [0n, 1n, 7n, 123_456_789n, 10n ** 20n]) {
      const back = fromScaled(toScaled(amount, index), index);
      assert.ok(back <= amount && amount - back <= 1n, `${amount} -> ${back}`);
    }
  });

  it('rejects indices below 1 RAY', () => {
    assert.throws(() => toScaled(1n, RAY - 1n), RangeError);
    assert.throws(() => fromScaled(1n, 0n), RangeError);
  });
});

describe('publishing', () => {
  it('is deterministic, sorted and hash-stable across formatting', () => {
    const s = schedule({
      assets: [
        { asset: 'ZED', reserveFactorBps: 0, segments: [{ from: 1_000, borrowRateBps: 1, utilizationBps: 1 }] },
        ...schedule().assets,
      ],
    });
    const a = computeIndex(s);
    assert.deepEqual(a.assets.map((x) => x.asset), ['XLM', 'ZED']);
    assert.equal(serialize(a), serialize(computeIndex(JSON.parse(JSON.stringify(s, null, 4)) as RateSchedule)));
    const reordered = JSON.parse('{"assets":' + JSON.stringify(s.assets) + ',"asOf":' + s.asOf + ',"version":1}') as RateSchedule;
    assert.equal(scheduleHash(reordered), a.ratesHash);
    assert.notEqual(scheduleHash(schedule({ asOf: s.asOf + 1 })), a.ratesHash);
  });

  it('records a checkpoint at every segment start and at asOf', () => {
    const s = schedule();
    s.assets[0]!.segments.push({ from: 2_000, borrowRateBps: 500, utilizationBps: 2_000 });
    const [asset] = computeIndex(s).assets;
    assert.deepEqual(asset!.checkpoints.map((c) => c.timestamp), [1_000, 2_000, 1_000 + YEAR]);
    assert.equal(asset!.borrowIndex, asset!.checkpoints.at(-1)!.borrowIndex);
    const atAsOf = schedule({ asOf: 1_000 });
    assert.deepEqual(computeIndex(atAsOf).assets[0]!.checkpoints.map((c) => c.timestamp), [1_000]);
  });

  it('explains why a published file is stale', () => {
    const expected = computeIndex(schedule());
    assert.deepEqual(checkPublished(expected, serialize(expected)), { ok: true });
    assert.match(checkPublished(expected, null).reason!, /does not exist/);
    assert.match(checkPublished(expected, '{').reason!, /not valid JSON/);
    assert.match(checkPublished(expected, serialize({ ...expected, ratesHash: 'old' })).reason!, /rates.json changed/);
    assert.match(checkPublished(expected, serialize({ ...expected, asOf: 1 })).reason!, /edited by hand/);
  });
});

describe('CLI (Makefile targets)', () => {
  function run(args: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const code = main(args, (l) => out.push(l), (l) => err.push(l));
    return { code, out, err: err.map((l) => JSON.parse(l) as Record<string, unknown>) };
  }

  function fixture() {
    const dir = mkdtempSync(join(tmpdir(), 'accrual-'));
    const rates = join(dir, 'rates.json');
    const index = join(dir, 'index.json');
    writeFileSync(rates, JSON.stringify(schedule()));
    return { rates, index, args: ['--rates', rates, '--out', index] };
  }

  it('check fails before publish, passes after, and publish is idempotent', () => {
    const f = fixture();
    const before = run(['check', ...f.args]);
    assert.equal(before.code, 1);
    assert.match(before.out[0]!, /does not exist\. Run `make accrual-index`/);
    assert.equal(before.err[0]!.level, 'error');

    const first = run(['publish', ...f.args]);
    assert.equal(first.code, 0);
    assert.equal(first.err[0]!.changed, true);
    assert.match(first.out.at(-1)!, /^published/);

    const second = run(['publish', ...f.args]);
    assert.equal(second.err[0]!.changed, false);
    assert.match(second.out.at(-1)!, /already up to date/);

    const after = run(['check', ...f.args]);
    assert.equal(after.code, 0);
    assert.equal(after.err[0]!.ok, true);
  });

  it('check catches a rates change that was not republished', () => {
    const f = fixture();
    run(['publish', ...f.args]);
    writeFileSync(f.rates, JSON.stringify(schedule({ asOf: 2_000 + YEAR })));
    const result = run(['check', ...f.args]);
    assert.equal(result.code, 1);
    assert.match(result.out[0]!, /rates.json changed/);
  });

  it('reports an invalid schedule and unknown commands', () => {
    const f = fixture();
    writeFileSync(f.rates, JSON.stringify({ version: 1, asOf: 1, assets: [] }));
    const invalid = run(['publish', ...f.args]);
    assert.equal(invalid.code, 1);
    assert.match(invalid.out[0]!, /assets must be a non-empty array/);
    assert.equal(run([]).code, 2);
    assert.equal(run(['frobnicate']).code, 2);
    assert.equal(run(['check', '--rates', join(f.rates, 'missing')]).code, 1);
  });

  it('defaults to the committed files', () => {
    assert.equal(run(['check']).code, 0);
  });
});
