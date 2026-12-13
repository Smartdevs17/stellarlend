import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TamperEvidentChain } from '../tamperChain.ts';

const fixedTime = () => '2026-12-13T12:00:00.000Z';

describe('TamperEvidentChain', () => {
  it('links appended entries and verifies the complete chain', () => {
    const chain = new TamperEvidentChain({ now: fixedTime });
    const first = chain.append({ action: 'POOL_PAUSED', actor: 'GADMIN' });
    const second = chain.append({ action: 'POOL_RESUMED', actor: 'GADMIN' });
    assert.equal(first.previousHash, '0'.repeat(64));
    assert.equal(second.previousHash, first.hash);
    assert.deepEqual(chain.verify(), { valid: true, checkedEntries: 2 });
  });

  it('canonicalizes nested object keys before hashing', () => {
    const left = new TamperEvidentChain({ now: fixedTime });
    const right = new TamperEvidentChain({ now: fixedTime });
    left.append({ nested: { z: 1, a: 2 } });
    right.append({ nested: { a: 2, z: 1 } });
    assert.equal(left.snapshot().entries[0].hash, right.snapshot().entries[0].hash);
  });

  it('detects changed payloads, removed entries, and reordered entries', () => {
    const chain = new TamperEvidentChain({ now: fixedTime });
    chain.append({ action: 'A' });
    chain.append({ action: 'B' });
    chain.append({ action: 'C' });
    const snapshot = chain.snapshot();

    const changed = structuredClone(snapshot);
    changed.entries[1].data.action = 'FORGED';
    assert.equal(chain.verify(changed).reason, 'hash');

    const removed = structuredClone(snapshot);
    removed.entries.splice(1, 1);
    assert.equal(chain.verify(removed).reason, 'sequence');

    const reordered = structuredClone(snapshot);
    [reordered.entries[0], reordered.entries[1]] = [reordered.entries[1], reordered.entries[0]];
    assert.equal(chain.verify(reordered).valid, false);
  });

  it('retains a verifiable checkpoint when old entries are evicted', () => {
    const chain = new TamperEvidentChain({ maxEntries: 2, now: fixedTime });
    chain.append({ n: 1 });
    chain.append({ n: 2 });
    chain.append({ n: 3 });
    assert.equal(chain.count(), 2);
    assert.equal(chain.getCheckpoint().sequence, 1);
    assert.deepEqual(chain.verify(), { valid: true, checkedEntries: 2 });
  });

  it('does not accept a caller-forged checkpoint as a new trust anchor', () => {
    const chain = new TamperEvidentChain({ maxEntries: 1, now: fixedTime });
    chain.append({ n: 1 });
    chain.append({ n: 2 });
    const snapshot = chain.snapshot();
    snapshot.checkpoint.hash = 'f'.repeat(64);
    assert.equal(chain.verify(snapshot).reason, 'checkpoint');
  });

  it('rejects invalid limits and non-JSON data', () => {
    assert.throws(() => new TamperEvidentChain({ maxEntries: 0 }), /maxEntries/);
    const chain = new TamperEvidentChain({ now: fixedTime });
    assert.throws(() => chain.append({ value: Number.NaN }), /finite/);
    const cyclic = {};
    cyclic.self = cyclic;
    assert.throws(() => chain.append(cyclic), /circular/);
  });

  it('does not expose mutable internal entries', () => {
    const chain = new TamperEvidentChain({ now: fixedTime });
    const returned = chain.append({ action: 'POOL_PAUSED' });
    returned.data.action = 'ALTERED';
    assert.equal(chain.verify().valid, true);
    assert.equal(chain.snapshot().entries[0].data.action, 'POOL_PAUSED');
  });
});
