# Position Upgrade Event Cache (#1939)

`contracts/risk/position_upgrade_event/index.ts` is a bounded LRU + TTL cache
for position upgrade events.

## Behaviour

- `new PositionUpgradeEventCache({ maxEntries, ttlSeconds, nowSeconds, onMetric })`
  validates `maxEntries` (positive integer, default 256) and `ttlSeconds`
  (positive finite number, default 300).
- `set(key, event, ttlSeconds?)` freezes the event shallowly (including
  `metadata`), overwrites an existing key in place, and evicts the least
  recently used entry when at capacity. `ttlSeconds` overrides the default TTL
  for that entry.
- `get(key)` returns the stored event, refreshes LRU recency without extending
  the TTL, and treats an expired entry as a miss plus a `ttl` eviction.
- `has`, `delete`, `prune`, `clear` and `size` manage the cache.
- `getMetrics()` returns `{ hits, misses, evictions, sets, size, maxEntries,
  ttlSeconds }`. `onMetric` receives every `hit`, `miss`, `evict` (with
  `capacity` or `ttl` reason) and `set`; hook errors are isolated.
- Time comes only from the injected `nowSeconds` clock.

The governance loader `contracts/governance/position_upgrade_event.ts` lazy
`await import()`s this module on first use, memoises the import promise and the
cache instance, and shares one import promise across concurrent first calls.

## Validation

```bash
npx vitest run contracts/risk/position_upgrade_event contracts/governance/position_upgrade_event.test.ts
```
