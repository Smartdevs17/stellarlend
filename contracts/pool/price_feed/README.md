# Pool price feeds (issue #1994)

`feeds.json` in this directory is the single documented source of truth for
which oracle feeds price each pool asset, and with what freshness and
deviation bounds. Flash loans value borrowed assets with these feeds, so the
file is validated by `contracts/flashloan/price_feed.ts` on every `git push`
(see [Pre-push validation](#pre-push-validation)) instead of failing later
on-chain.

## Manifest schema

```jsonc
{
  "version": 1,                         // only 1 is accepted
  "defaults": {
    "maxStalenessSeconds": 300,         // 1..86400, matches contracts/oracle DEFAULT_MAX_STALENESS_SECONDS
    "maxFutureSkewSeconds": 30          // 1..300, matches the 30s skew in contracts/oracle
  },
  "sources": ["reflector", "band"],     // lowercase ids; every feed source must be declared here
  "feeds": [
    {
      "asset": "XLM",                   // uppercase asset code, 1-12 chars, unique
      "decimals": 7,                    // 0..18, same bound as the oracle adapter
      "primary": "reflector",           // declared source
      "fallback": "band",               // optional; declared and different from primary
      "heartbeatSeconds": 60,           // how often the source publishes
      "maxStalenessSeconds": 300,       // optional; falls back to defaults
      "maxDeviationBps": 500,           // 1..10000, max move against a reference price
      "flashLoanEnabled": true          // true requires a fallback
    }
  ]
}
```

Unknown keys are errors, so a typo such as `heartbeat` instead of
`heartbeatSeconds` cannot silently fall back to a default.

## Validation rules

| Rule | Severity | Why |
| --- | --- | --- |
| `maxStalenessSeconds < heartbeatSeconds` | error | Every quote would be stale between heartbeats |
| `maxStalenessSeconds < 2 × heartbeatSeconds` | warning | One missed heartbeat makes the feed stale |
| `flashLoanEnabled: true` without `fallback` | error | One source outage would halt flash loans |
| `fallback == primary` or undeclared source | error | The fallback would not be independent |
| Duplicate `asset` or `source` | error | Ambiguous configuration |
| Unknown key at any level | error | Catches typos |

## Runtime quote checks

`checkQuote(feed, quote, now)` mirrors `OracleStalenessGuard::validate_price`
in `contracts/oracle/src/lib.rs` and adds the manifest bounds. Codes match
`OracleError` where they overlap:

| Code | Condition |
| --- | --- |
| `PriceZeroOrNegative` | `price <= 0` |
| `TimestampInFuture` | `timestamp > now + maxFutureSkewSeconds` |
| `PriceStale` | `now - timestamp > maxStalenessSeconds` (the boundary itself is fresh) |
| `DecimalsMismatch` | quote decimals differ from the feed's `decimals` |
| `DeviationExceeded` | `|price - reference| × 10000 / reference > maxDeviationBps` |

`resolveFlashLoanQuote(feed, { primary, fallback }, now)` returns the primary
quote if it passes, otherwise the fallback. If both fail it reports the primary
failure. It refuses with `FlashLoanDisabled` for feeds not enabled for flash
loans and `NoQuote` when neither source returned anything.

## Pre-push validation

`.husky/pre-push` runs:

```bash
node --experimental-strip-types contracts/flashloan/price_feed.ts
```

It prints every error and warning with its JSON path, then a summary. It exits
1 if there is any error, which blocks the push. A structured log line
(`price_feed.validate`, with `feeds`, `flashLoanFeeds`, `errors` and
`warnings`) goes to stderr so CI logs can be searched. Use `--json` for a
machine-readable report, or pass another manifest path as the first argument.

Example failure:

```text
error   $.feeds[0].fallback: XLM: flash-loan feeds need a fallback source so one outage cannot halt flash loans
price feed manifest INVALID: 1 errors. See contracts/pool/price_feed/README.md
```

The hook needs Node >= 22.18, which runs TypeScript without a build step. With
an older Node it prints a notice and skips the check instead of failing.

## Adding or changing a feed

1. Edit `feeds.json`. Declare a new source in `sources` first.
2. Run the validator (command above) and fix every error. Do not ignore
   warnings without a reason in the PR description.
3. Run the tests:
   `node --experimental-strip-types --test contracts/pool/price_feed/price_feed.test.ts`
4. Follow the asset onboarding checklist in `CONTRIBUTING.md` for new assets.
