// Run: node --experimental-strip-types --test contracts/pool/price_feed/price_feed.test.ts
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  DEFAULT_MANIFEST_PATH,
  checkQuote,
  main,
  resolveFlashLoanQuote,
  stalenessFor,
  validateManifest,
  validateManifestFile,
  type FeedConfig,
} from '../../flashloan/price_feed.ts';

const NOW = 1_700_000_000;

function manifest(overrides: Record<string, unknown> = {}, feedOverrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    defaults: { maxStalenessSeconds: 300, maxFutureSkewSeconds: 30 },
    sources: ['reflector', 'band'],
    feeds: [
      {
        asset: 'XLM',
        decimals: 7,
        primary: 'reflector',
        fallback: 'band',
        heartbeatSeconds: 60,
        maxDeviationBps: 500,
        flashLoanEnabled: true,
        ...feedOverrides,
      },
    ],
    ...overrides,
  };
}

const feed: FeedConfig = {
  asset: 'XLM',
  decimals: 7,
  primary: 'reflector',
  fallback: 'band',
  heartbeatSeconds: 60,
  maxDeviationBps: 500,
  flashLoanEnabled: true,
};

function messages(input: unknown): string[] {
  return validateManifest(input).errors.map((e) => `${e.path}: ${e.message}`);
}

describe('committed manifest', () => {
  it('passes validation (this is what pre-push enforces)', () => {
    const result = validateManifestFile(DEFAULT_MANIFEST_PATH);
    assert.deepEqual(result.errors, []);
    assert.ok(result.feeds > 0);
  });
});

describe('validateManifest', () => {
  it('accepts a minimal valid manifest', () => {
    const result = validateManifest(manifest());
    assert.equal(result.ok, true);
    assert.equal(result.feeds, 1);
    assert.equal(result.flashLoanFeeds, 1);
  });

  it('rejects non-objects and wrong shapes', () => {
    assert.match(messages(null)[0] ?? '', /JSON object/);
    assert.match(messages([])[0] ?? '', /JSON object/);
    const errs = messages({ version: 2, defaults: 1, sources: [], feeds: [] });
    assert.ok(errs.some((m) => m.includes('version must be 1')));
    assert.ok(errs.some((m) => m.includes('defaults must be an object')));
    assert.ok(errs.some((m) => m.includes('sources must be a non-empty array')));
    assert.ok(errs.some((m) => m.includes('feeds must be a non-empty array')));
  });

  it('catches typos through unknown keys at every level', () => {
    const errs = messages(
      manifest(
        { extra: true, defaults: { maxStalenessSeconds: 300, maxFutureSkewSeconds: 30, maxStaleness: 1 } },
        { heartbeat: 60 },
      ),
    );
    assert.ok(errs.some((m) => m.startsWith('$.extra')));
    assert.ok(errs.some((m) => m.startsWith('$.defaults.maxStaleness:')));
    assert.ok(errs.some((m) => m.startsWith('$.feeds[0].heartbeat:')));
  });

  it('bounds the defaults', () => {
    const errs = messages(manifest({ defaults: { maxStalenessSeconds: 0, maxFutureSkewSeconds: 301 } }));
    assert.ok(errs.some((m) => m.startsWith('$.defaults.maxStalenessSeconds')));
    assert.ok(errs.some((m) => m.startsWith('$.defaults.maxFutureSkewSeconds')));
  });

  it('validates source ids and duplicates', () => {
    const errs = messages(manifest({ sources: ['reflector', 'Band', 'reflector', 7] }));
    assert.ok(errs.some((m) => m.startsWith('$.sources[1]')));
    assert.ok(errs.some((m) => m.includes('duplicate source "reflector"')));
    assert.ok(errs.some((m) => m.startsWith('$.sources[3]')));
  });

  it('rejects bad asset codes and duplicate feeds', () => {
    assert.ok(messages(manifest({}, { asset: 'xlm' })).some((m) => m.startsWith('$.feeds[0].asset')));
    const dup = manifest();
    dup.feeds.push({ ...dup.feeds[0]! });
    assert.ok(messages(dup).some((m) => m.includes('duplicate feed for XLM')));
    assert.ok(messages(manifest({ feeds: ['XLM'] })).some((m) => m.includes('feed must be an object')));
  });

  it('bounds decimals and deviation', () => {
    for (const decimals of [-1, 19, 1.5]) {
      assert.ok(messages(manifest({}, { decimals })).some((m) => m.includes('decimals')));
    }
    for (const maxDeviationBps of [0, 10_001, 'x']) {
      assert.ok(messages(manifest({}, { maxDeviationBps })).some((m) => m.includes('maxDeviationBps')));
    }
  });

  it('requires declared, distinct sources', () => {
    assert.ok(messages(manifest({}, { primary: 'chainlink' })).some((m) => m.includes('primary must name')));
    assert.ok(messages(manifest({}, { fallback: 'chainlink' })).some((m) => m.includes('fallback must name')));
    assert.ok(messages(manifest({}, { fallback: 'reflector' })).some((m) => m.includes('must differ')));
  });

  it('requires a fallback for flash-loan feeds only', () => {
    const errs = messages(manifest({}, { fallback: undefined }));
    assert.ok(errs.some((m) => m.includes('flash-loan feeds need a fallback')));
    assert.equal(validateManifest(manifest({}, { fallback: undefined, flashLoanEnabled: false })).ok, true);
    assert.ok(messages(manifest({}, { flashLoanEnabled: 'yes' })).some((m) => m.includes('flashLoanEnabled')));
  });

  it('relates staleness to heartbeat', () => {
    const tooShort = messages(manifest({}, { maxStalenessSeconds: 30 }));
    assert.ok(tooShort.some((m) => m.includes('shorter than the heartbeat')));
    const tight = validateManifest(manifest({}, { maxStalenessSeconds: 90 }));
    assert.equal(tight.ok, true);
    assert.match(tight.warnings[0]?.message ?? '', /single missed heartbeat/);
    assert.ok(messages(manifest({}, { maxStalenessSeconds: 86_401 })).some((m) => m.includes('maxStalenessSeconds')));
    assert.ok(messages(manifest({}, { heartbeatSeconds: 0 })).some((m) => m.includes('heartbeatSeconds')));
  });
});

describe('checkQuote', () => {
  const quote = { price: 1_200_000n, decimals: 7, timestamp: NOW };

  it('accepts a fresh quote and reports its age', () => {
    assert.deepEqual(checkQuote(feed, { ...quote, timestamp: NOW - 10 }, NOW), { ok: true, price: 1_200_000n, ageSeconds: 10 });
  });

  it('treats the staleness boundary as inclusive, like contracts/oracle', () => {
    assert.equal(checkQuote(feed, { ...quote, timestamp: NOW - 300 }, NOW).ok, true);
    const stale = checkQuote(feed, { ...quote, timestamp: NOW - 301 }, NOW);
    assert.equal(stale.ok, false);
    assert.equal(!stale.ok && stale.code, 'PriceStale');
    assert.equal(stalenessFor({ ...feed, maxStalenessSeconds: 600 }), 600);
    assert.equal(checkQuote({ ...feed, maxStalenessSeconds: 600 }, { ...quote, timestamp: NOW - 301 }, NOW).ok, true);
  });

  it('allows small future skew and rejects more', () => {
    assert.equal(checkQuote(feed, { ...quote, timestamp: NOW + 30 }, NOW).ok, true);
    const future = checkQuote(feed, { ...quote, timestamp: NOW + 31 }, NOW);
    assert.equal(!future.ok && future.code, 'TimestampInFuture');
  });

  it('rejects non-positive prices and wrong decimals', () => {
    const zero = checkQuote(feed, { ...quote, price: 0n }, NOW);
    assert.equal(!zero.ok && zero.code, 'PriceZeroOrNegative');
    const dec = checkQuote(feed, { ...quote, decimals: 8 }, NOW);
    assert.equal(!dec.ok && dec.code, 'DecimalsMismatch');
  });

  it('enforces deviation from a reference price in both directions', () => {
    assert.equal(checkQuote(feed, quote, NOW, { reference: 1_143_000n }).ok, true); // ~4.98 %
    const up = checkQuote(feed, { ...quote, price: 1_261_000n }, NOW, { reference: 1_200_000n });
    assert.equal(!up.ok && up.code, 'DeviationExceeded');
    const down = checkQuote(feed, { ...quote, price: 1_139_000n }, NOW, { reference: 1_200_000n });
    assert.equal(!down.ok && down.code, 'DeviationExceeded');
    assert.equal(checkQuote(feed, quote, NOW, { reference: 0n }).ok, true);
  });
});

describe('resolveFlashLoanQuote', () => {
  const fresh = { price: 1_200_000n, decimals: 7, timestamp: NOW };
  const stale = { ...fresh, timestamp: NOW - 1_000 };

  it('prefers the primary source', () => {
    assert.deepEqual(resolveFlashLoanQuote(feed, { primary: fresh, fallback: fresh }, NOW), {
      ok: true,
      price: 1_200_000n,
      source: 'primary',
    });
  });

  it('falls back when the primary is stale or missing', () => {
    assert.equal((resolveFlashLoanQuote(feed, { primary: stale, fallback: fresh }, NOW) as { source: string }).source, 'fallback');
    assert.equal((resolveFlashLoanQuote(feed, { fallback: fresh }, NOW) as { source: string }).source, 'fallback');
  });

  it('reports the primary failure when both fail', () => {
    const result = resolveFlashLoanQuote(feed, { primary: stale, fallback: { ...fresh, price: 0n } }, NOW);
    assert.equal(!result.ok && result.code, 'PriceStale');
  });

  it('refuses disabled feeds and empty input', () => {
    const disabled = resolveFlashLoanQuote({ ...feed, flashLoanEnabled: false }, { primary: fresh }, NOW);
    assert.equal(!disabled.ok && disabled.code, 'FlashLoanDisabled');
    const none = resolveFlashLoanQuote(feed, {}, NOW);
    assert.equal(!none.ok && none.code, 'NoQuote');
  });
});

describe('CLI (pre-push entry point)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'price-feed-'));

  function run(args: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const code = main(args, (l) => out.push(l), (l) => err.push(l));
    return { code, out, err };
  }

  it('exits 0 for the committed manifest and logs a structured line', () => {
    const { code, out, err } = run([]);
    assert.equal(code, 0);
    assert.match(out.at(-1) ?? '', /price feed manifest OK/);
    assert.deepEqual(
      { level: JSON.parse(err[0] ?? '{}').level, message: JSON.parse(err[0] ?? '{}').message },
      { level: 'info', message: 'price_feed.validate' },
    );
  });

  it('exits 1 with paths and a docs pointer for an invalid manifest', () => {
    const path = join(dir, 'bad.json');
    writeFileSync(path, JSON.stringify(manifest({}, { fallback: undefined, maxStalenessSeconds: 90 })));
    const { code, out, err } = run([path]);
    assert.equal(code, 1);
    assert.ok(out.some((l) => l.startsWith('error   $.feeds[0].fallback')));
    assert.ok(out.some((l) => l.startsWith('warning $.feeds[0].maxStalenessSeconds')));
    assert.match(out.at(-1) ?? '', /INVALID: 1 errors.*README/);
    assert.equal(JSON.parse(err[0] ?? '{}').level, 'error');
  });

  it('reports unreadable or unparsable files as errors', () => {
    const path = join(dir, 'broken.json');
    writeFileSync(path, '{ not json');
    assert.equal(run([path]).code, 1);
    const missing = run([join(dir, 'missing.json'), '--json']);
    assert.equal(missing.code, 1);
    assert.match(JSON.parse(missing.out.join('\n')).errors[0].message, /cannot read manifest/);
  });
});
