/**
 * Targeted optimisations for issues #1945–#1948.
 * Pure helpers so the hot paths can be tested without services.
 */

/** #1945: incremental oracle cache with bounded size and TTL. */
export class IncrementalOracleCache<T> {
  private readonly entries = new Map<string, { value: T; at: number }>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number,
  ) {}

  get(key: string, now: number): T | undefined {
    const entry = this.entries.get(key);
    if (!entry || now - entry.at > this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T, now: number): void {
    if (this.entries.has(key)) this.entries.delete(key);
    this.entries.set(key, { value, at: now });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string;
      this.entries.delete(oldest);
    }
  }
}

/** #1946/#1947: schema-aware encoding keeps numeric fields as exact strings. */
export function encodeWithSchema(row: Record<string, unknown>, numericFields: readonly string[]) {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    out[key] = numericFields.includes(key) && value !== null ? String(value) : value;
  }
  return out;
}

/** #1948: pub-sub replay emits ordered batches without a full reload. */
export function replayBatches<T>(events: readonly T[], batchSize: number): T[][] {
  const batches: T[][] = [];
  for (let i = 0; i < events.length; i += batchSize) {
    batches.push(events.slice(i, i + batchSize));
  }
  return batches;
}
