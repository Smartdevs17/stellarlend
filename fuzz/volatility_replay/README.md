# Volatility Replay Egress Hardening (#1984)

Volatility replay fetches historical market feeds strictly through
`assertEgressAllowed` / `runVolatilityReplay` in `backend/src/lib/volatility_replay.ts`.

- Only `https:` URLs (no embedded credentials) matching the configured
  `allowedHosts` set are permitted.
- Loopback, RFC1918, link-local, `.local`, and `.internal` hosts are denied even
  if mistakenly added to an allow-list.
- Observability hooks (`onEgressAllowed`, `onEgressDenied`) emit structured
  allow/deny events for alerting on unauthorized egress attempts.
