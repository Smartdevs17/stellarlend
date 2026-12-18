// Run: node --experimental-strip-types --test contracts/risk/pool_invariant_check/pool_invariant_check.test.ts
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  DEFAULT_SNAPSHOT_DIR,
  RAY,
  checkFiles,
  checkSequence,
  checkSnapshot,
  collectSnapshotFiles,
  main,
  mergeReports,
  usdValue,
  type CheckReport,
  type InvariantCode,
  type PoolSnapshot,
} from '../../oracle/pool_invariant_check.ts';

const committed = collectSnapshotFiles([DEFAULT_SNAPSHOT_DIR]);

function base(): PoolSnapshot {
  return JSON.parse(readFileSync(committed[0]!, 'utf8')) as PoolSnapshot;
}

function codes(report: CheckReport): InvariantCode[] {
  return [...report.errors, ...report.warnings].map((v) => v.code);
}

function mutate(fn: (s: PoolSnapshot) => void): CheckReport {
  const s = base();
  fn(s);
  return checkSnapshot(s);
}

describe('committed snapshots', () => {
  it('exist and satisfy every invariant (what pre-push enforces)', () => {
    assert.ok(committed.length >= 2);
    const report = checkFiles([DEFAULT_SNAPSHOT_DIR]);
    assert.deepEqual(report.errors, []);
    assert.equal(report.snapshots, committed.length);
  });
});

describe('checkSnapshot', () => {
  it('passes a consistent snapshot', () => {
    const report = checkSnapshot(base());
    assert.equal(report.ok, true);
    assert.deepEqual(report.byCode, {});
  });

  it('reports schema problems without crashing', () => {
    assert.deepEqual(codes(checkSnapshot(null)), ['schema']);
    const report = checkSnapshot({ pool: '', timestamp: 0, maxPriceAgeSeconds: -1, assets: [], positions: {} });
    assert.equal(report.byCode.schema, 5);
    const assetProblems = checkSnapshot({
      pool: 'p',
      timestamp: 1,
      assets: [{ asset: 'X', decimals: 19, price: {}, utilizationBps: 1.5 }, {}],
      positions: [{}],
    });
    const messages = assetProblems.errors.map((e) => e.message).join('\n');
    assert.match(messages, /decimals must be 0\.\.18/);
    assert.match(messages, /price needs value/);
    assert.match(messages, /utilizationBps must be an integer/);
    assert.match(messages, /assets\[1\]\.asset is required/);
    assert.match(messages, /positions\[0\] needs id/);
  });

  it('rejects negative or malformed amounts', () => {
    const report = mutate((s) => {
      s.assets[0]!.reserves = '-5';
      s.positions[0]!.supplied.XLM = '1e12';
    });
    assert.ok(codes(report).filter((c) => c === 'amounts.non_negative').length >= 2);
  });

  it('flags borrows above supply', () => {
    const report = mutate((s) => {
      s.assets[1]!.totalBorrowed = '400000000000';
    });
    assert.ok(codes(report).includes('liquidity.borrow_le_supply'));
  });

  it('flags a cash balance that does not reconcile', () => {
    const report = mutate((s) => {
      s.assets[0]!.cash = '1';
    });
    assert.deepEqual(codes(report), ['liquidity.cash_balance']);
  });

  it('checks utilization, including the empty-pool case', () => {
    assert.ok(codes(mutate((s) => { s.assets[0]!.utilizationBps = 5001; })).includes('utilization.matches'));
    const empty = mutate((s) => {
      s.assets[1]!.totalSupplied = '0';
      s.assets[1]!.totalBorrowed = '0';
      s.assets[1]!.cash = s.assets[1]!.reserves;
      s.assets[1]!.utilizationBps = 0;
      s.positions = [];
      s.assets[0]!.totalSupplied = '0';
      s.assets[0]!.totalBorrowed = '0';
      s.assets[0]!.cash = s.assets[0]!.reserves;
      s.assets[0]!.utilizationBps = 0;
    });
    assert.equal(empty.ok, true);
  });

  it('reconciles totals with the sum over positions', () => {
    const report = mutate((s) => {
      s.positions[2]!.supplied.USDC = '99999999999';
    });
    assert.deepEqual(codes(report), ['accounting.supplied_sum']);
    const borrowed = mutate((s) => {
      s.positions[1]!.borrowed = {};
    });
    assert.ok(codes(borrowed).includes('accounting.borrowed_sum'));
  });

  it('enforces the index floor and ordering', () => {
    const report = mutate((s) => {
      s.assets[0]!.supplyIndex = (RAY - 1n).toString();
      s.assets[1]!.borrowIndex = '1001000000000000000000000000';
    });
    assert.ok(codes(report).includes('index.floor'));
    assert.ok(codes(report).includes('index.borrow_ge_supply'));
  });

  it('rejects a collateral factor above the liquidation threshold', () => {
    assert.ok(codes(mutate((s) => { s.assets[0]!.collateralFactorBps = 9000; })).includes('risk.params'));
  });

  it('checks oracle prices against the snapshot time', () => {
    assert.ok(codes(mutate((s) => { s.assets[0]!.price.value = '0'; })).includes('oracle.price_positive'));
    const stale = mutate((s) => { s.assets[0]!.price.timestamp = s.timestamp - 301; });
    assert.ok(codes(stale).includes('oracle.price_stale'));
    const boundary = mutate((s) => { s.assets[0]!.price.timestamp = s.timestamp - 300; });
    assert.equal(boundary.ok, true);
    const custom = mutate((s) => {
      s.maxPriceAgeSeconds = 60;
      s.assets[0]!.price.timestamp = s.timestamp - 61;
    });
    assert.ok(codes(custom).includes('oracle.price_stale'));
    const future = mutate((s) => { s.assets[0]!.price.timestamp = s.timestamp + 31; });
    assert.ok(codes(future).includes('oracle.price_future'));
    assert.equal(mutate((s) => { s.assets[0]!.price.timestamp = s.timestamp + 30; }).ok, true);
  });

  it('flags positions in assets without a price', () => {
    const report = mutate((s) => {
      s.positions[2]!.supplied.EURC = '1';
    });
    assert.ok(codes(report).includes('oracle.unknown_asset'));
  });

  it('separates liquidatable positions (warning) from bad debt (error)', () => {
    // Position 1: 100k XLM collateral against 5k USDC debt.
    const liquidatable = mutate((s) => { s.assets[0]!.price.value = '600000'; }); // $6,000 collateral, $4,980 weighted
    assert.equal(liquidatable.ok, true);
    assert.deepEqual(liquidatable.warnings.map((w) => w.code), ['solvency.liquidatable']);
    const bad = mutate((s) => { s.assets[0]!.price.value = '400000'; }); // $4,000 collateral
    assert.ok(codes(bad).includes('solvency.bad_debt'));
    assert.match(bad.errors.find((e) => e.code === 'solvency.bad_debt')!.message, /\$5000\.00 exceeds collateral \$4000\.00/);
  });

  it('skips solvency when a position amount is malformed', () => {
    const report = mutate((s) => {
      s.positions[0]!.borrowed.USDC = 'lots';
      s.assets[1]!.price.value = 'x';
    });
    assert.ok(!codes(report).includes('solvency.bad_debt'));
  });
});

describe('usdValue', () => {
  it('normalises across asset and price decimals', () => {
    assert.equal(usdValue(10_000_000n, 7, { value: '1200000', decimals: 7, timestamp: 0 }), 120_000_000_000_000_000n);
    assert.equal(usdValue(100_000_000n, 8, { value: '5000000000000', decimals: 8, timestamp: 0 }), 50_000n * 10n ** 18n);
  });
});

describe('checkSequence', () => {
  it('accepts non-decreasing indices in any input order', () => {
    const [a, b] = committed.map((f) => JSON.parse(readFileSync(f, 'utf8')) as PoolSnapshot);
    assert.equal(checkSequence([b!, a!]).ok, true);
  });

  it('flags decreasing indices and duplicate timestamps', () => {
    const a = base();
    const b = base();
    b.timestamp += 60;
    b.assets[0]!.borrowIndex = (BigInt(a.assets[0]!.borrowIndex) - 1n).toString();
    b.assets.push({ ...b.assets[0]!, asset: 'NEW' });
    const report = checkSequence([a, b]);
    assert.deepEqual(codes(report), ['index.monotonic']);
    assert.match(report.errors[0]!.message, /borrowIndex decreased/);
    assert.match(checkSequence([a, base()]).errors[0]!.message, /share timestamp/);
  });

  it('ignores malformed indices (reported by checkSnapshot instead)', () => {
    const a = base();
    const b = base();
    b.timestamp += 60;
    b.assets[0]!.supplyIndex = 'bad';
    assert.equal(checkSequence([a, b]).ok, true);
    assert.equal(checkSequence([]).ok, true);
  });
});

describe('mergeReports', () => {
  it('sums counts and recomputes ok', () => {
    const merged = mergeReports([checkSnapshot(base()), checkSnapshot(null), checkSnapshot(null)]);
    assert.equal(merged.ok, false);
    assert.equal(merged.snapshots, 3);
    assert.equal(merged.byCode.schema, 2);
  });
});

describe('files and CLI (pre-push entry point)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pool-invariant-'));

  function run(args: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const code = main(args, (l) => out.push(l), (l) => err.push(l));
    return { code, out, err: err.map((l) => JSON.parse(l) as Record<string, unknown>) };
  }

  it('exits 0 on the committed snapshots with structured logs', () => {
    const { code, out, err } = run([]);
    assert.equal(code, 0);
    assert.match(out.at(-1)!, /pool invariants OK: \d+ snapshots/);
    assert.equal(err.at(-1)!.message, 'pool_invariant.check');
    assert.equal(err.at(-1)!.level, 'info');
  });

  it('exits 1 and lists violations for a broken snapshot', () => {
    const s = base();
    s.assets[0]!.cash = '1';
    const file = join(dir, 'broken.json');
    writeFileSync(file, JSON.stringify(s));
    const { code, out, err } = run([file]);
    assert.equal(code, 1);
    assert.ok(out.some((l) => l.includes('[liquidity.cash_balance] xlm-usdc-devnet XLM')));
    assert.match(out.at(-1)!, /VIOLATED: 1 errors/);
    assert.equal(err[0]!.level, 'error');
  });

  it('checks monotonicity across files of the same pool and prints JSON', () => {
    const a = base();
    const b = base();
    b.timestamp += 60;
    b.assets.forEach((x) => (x.price.timestamp += 60));
    b.assets[1]!.supplyIndex = RAY.toString();
    const seqDir = mkdtempSync(join(tmpdir(), 'pool-seq-'));
    writeFileSync(join(seqDir, 'a.json'), JSON.stringify(a));
    writeFileSync(join(seqDir, 'b.json'), JSON.stringify(b));
    writeFileSync(join(seqDir, 'notes.txt'), 'ignored');
    const { code, out } = run([seqDir, '--json']);
    assert.equal(code, 1);
    const report = JSON.parse(out.join('\n')) as CheckReport;
    assert.equal(report.byCode['index.monotonic'], 1);
    assert.equal(report.snapshots, 2);
  });

  it('reports unparsable files, missing paths and empty directories', () => {
    const file = join(dir, 'garbage.json');
    writeFileSync(file, '{');
    assert.match(run([file]).out[0]!, /\[schema\].*cannot parse/);
    assert.match(run([join(dir, 'nope.json')]).out[0]!, /cannot read snapshots/);
    assert.match(run([mkdtempSync(join(tmpdir(), 'pool-empty-'))]).out[0]!, /no snapshot files found/);
  });
});
