import { createHash } from 'node:crypto';

export const GENESIS_HASH = '0'.repeat(64);

export interface TamperChainEntry<T> {
  readonly sequence: number;
  readonly timestamp: string;
  readonly previousHash: string;
  readonly hash: string;
  readonly data: T;
}

export interface TamperChainSnapshot<T> {
  readonly checkpoint: { readonly sequence: number; readonly hash: string };
  readonly entries: readonly TamperChainEntry<T>[];
}

export interface TamperChainOptions {
  /** Maximum number of entries retained in memory. */
  maxEntries?: number;
  /** Injectable clock, returning an ISO-8601 timestamp. */
  now?: () => string;
}

export interface TamperChainVerification {
  valid: boolean;
  checkedEntries: number;
  firstInvalidSequence?: number;
  reason?: 'sequence' | 'previous_hash' | 'hash' | 'timestamp' | 'checkpoint';
}

function canonicalize(value: unknown, seen: Set<object> = new Set()): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Audit data numbers must be finite');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new TypeError('Audit data must not contain circular references');
    seen.add(value);
    const result = '[' + value.map((item) => canonicalize(item, seen)).join(',') + ']';
    seen.delete(value);
    return result;
  }
  if (typeof value === 'object') {
    const object = value as Record<string, unknown>;
    if (Object.getPrototypeOf(object) !== Object.prototype && Object.getPrototypeOf(object) !== null) {
      throw new TypeError('Audit data must contain only plain objects');
    }
    if (seen.has(object)) throw new TypeError('Audit data must not contain circular references');
    seen.add(object);
    const result = '{' + Object.keys(object).sort().filter((key) => object[key] !== undefined)
      .map((key) => JSON.stringify(key) + ':' + canonicalize(object[key], seen)).join(',') + '}';
    seen.delete(object);
    return result;
  }
  throw new TypeError('Audit data must be JSON-serializable');
}

function clone<T>(value: T): T {
  return JSON.parse(canonicalize(value)) as T;
}

function digest<T>(sequence: number, timestamp: string, previousHash: string, data: T): string {
  return createHash('sha256')
    .update(canonicalize({ sequence, timestamp, previousHash, data }), 'utf8')
    .digest('hex');
}

/**
 * In-memory append-only hash chain. Retention advances a verifiable checkpoint
 * instead of silently breaking continuity when old entries are evicted.
 *
 * This detects modification/deletion/reordering relative to the checkpoint; it
 * is not a substitute for durable storage or an externally signed checkpoint.
 */
export class TamperEvidentChain<T> {
  private entries: TamperChainEntry<T>[] = [];
  private checkpoint = { sequence: 0, hash: GENESIS_HASH };
  private sequence: number;
  private readonly maxEntries: number;
  private readonly now: () => string;

  constructor(options: TamperChainOptions = {}) {
    this.maxEntries = options.maxEntries ?? 10_000;
    if (!Number.isSafeInteger(this.maxEntries) || this.maxEntries < 1) {
      throw new RangeError('maxEntries must be a positive safe integer');
    }
    this.now = options.now ?? (() => new Date().toISOString());
    this.sequence = this.checkpoint.sequence;
  }

  append(data: T): TamperChainEntry<T> {
    const safeData = clone(data);
    const sequence = this.sequence + 1;
    const timestamp = this.now();
    if (!Number.isFinite(Date.parse(timestamp))) {
      throw new TypeError('Clock must return a valid ISO-8601 timestamp');
    }
    const previousHash = this.entries.length > 0
      ? this.entries[this.entries.length - 1]!.hash
      : this.checkpoint.hash;
    const entry: TamperChainEntry<T> = Object.freeze({
      sequence,
      timestamp,
      previousHash,
      data: safeData,
      hash: digest(sequence, timestamp, previousHash, safeData),
    });
    this.entries.push(entry);
    this.sequence = sequence;

    if (this.entries.length > this.maxEntries) {
      const removed = this.entries.splice(0, this.entries.length - this.maxEntries);
      const lastRemoved = removed[removed.length - 1]!;
      this.checkpoint = { sequence: lastRemoved.sequence, hash: lastRemoved.hash };
    }
    return clone(entry);
  }

  snapshot(): TamperChainSnapshot<T> {
    return clone({ checkpoint: this.checkpoint, entries: this.entries });
  }

  verify(snapshot: TamperChainSnapshot<T> = this.snapshot()): TamperChainVerification {
    const checkpoint = snapshot.checkpoint;
    // The checkpoint is the trust anchor for retained entries. Do not accept a
    // caller-supplied replacement anchor, which could otherwise bless a forged tail.
    if (checkpoint.sequence !== this.checkpoint.sequence || checkpoint.hash !== this.checkpoint.hash ||
        !Number.isSafeInteger(checkpoint.sequence) || checkpoint.sequence < 0 ||
        !/^[a-f0-9]{64}$/.test(checkpoint.hash)) {
      return { valid: false, checkedEntries: 0, reason: 'checkpoint' };
    }
    let expectedSequence = checkpoint.sequence;
    let previousHash = checkpoint.hash;
    for (let index = 0; index < snapshot.entries.length; index += 1) {
      const entry = snapshot.entries[index]!;
      expectedSequence += 1;
      if (entry.sequence !== expectedSequence) {
        return { valid: false, checkedEntries: index + 1, firstInvalidSequence: entry.sequence, reason: 'sequence' };
      }
      if (entry.previousHash !== previousHash) {
        return { valid: false, checkedEntries: index + 1, firstInvalidSequence: entry.sequence, reason: 'previous_hash' };
      }
      if (!Number.isFinite(Date.parse(entry.timestamp))) {
        return { valid: false, checkedEntries: index + 1, firstInvalidSequence: entry.sequence, reason: 'timestamp' };
      }
      let expectedHash: string;
      try {
        expectedHash = digest(entry.sequence, entry.timestamp, entry.previousHash, entry.data);
      } catch {
        return { valid: false, checkedEntries: index + 1, firstInvalidSequence: entry.sequence, reason: 'hash' };
      }
      if (entry.hash !== expectedHash) {
        return { valid: false, checkedEntries: index + 1, firstInvalidSequence: entry.sequence, reason: 'hash' };
      }
      previousHash = entry.hash;
    }
    return { valid: true, checkedEntries: snapshot.entries.length };
  }

  count(): number {
    return this.entries.length;
  }

  getCheckpoint(): Readonly<{ sequence: number; hash: string }> {
    return { ...this.checkpoint };
  }
}
