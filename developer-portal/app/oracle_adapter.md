# Portal oracle adapter

`oracle_adapter.ts` defines the portal-side source interface and normalized
quote checks. `latestOracleQuote` tries the primary source, validates the
asset, price, precision, confidence and timestamp, then tries an optional
fallback after either a fetch or validation failure. The configured age bound
accepts quotes at the boundary and rejects older quotes. Injected telemetry
records success, fallback attempts and final failures without tying the portal
to a specific logger or metrics client.

Run the portal test with the repository's Vitest setup:

```sh
npx vitest run developer-portal/app/oracle_adapter.test.ts
```
