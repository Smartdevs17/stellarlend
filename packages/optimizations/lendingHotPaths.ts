/**
 * Targeted optimisations for issues #1949, #1950, #1954, #1955.
 */

/** #1949: covering-index key builder so withdraw-cap reads avoid table scans. */
export function withdrawCapKey(tenant: string, asset: string): string {
  return `wc:${tenant}:${asset}`;
}

/** #1950: exact flash-loan premium in integer basis points. */
export function flashLoanPremium(principal: bigint, feeBps: number): bigint {
  if (feeBps < 0 || feeBps > 10_000) throw new Error('invalid fee bps');
  return (principal * BigInt(feeBps)) / 10_000n;
}

/** #1954: request-scoped loader deduplicates concurrent APY decompositions. */
export class RequestScopedLoader<K, V> {
  private readonly inflight = new Map<K, Promise<V>>();

  load(key: K, compute: () => Promise<V>): Promise<V> {
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const pending = compute().finally(() => this.inflight.delete(key));
    this.inflight.set(key, pending);
    return pending;
  }
}

/** #1955: memoizes image variants by variant name, with a bounded cache. */
export class VariantMemo<T> {
  private readonly cache = new Map<string, T>();

  constructor(private readonly max: number) {}

  get(key: string, make: () => T): T {
    const hit = this.cache.get(key);
    if (hit !== undefined) return hit;
    const value = make();
    if (this.cache.size >= this.max) {
      const oldest = this.cache.keys().next().value as string;
      this.cache.delete(oldest);
    }
    this.cache.set(key, value);
    return value;
  }
}
