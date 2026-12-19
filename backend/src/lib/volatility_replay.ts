export interface VolatilityReplayMetricsHook {
  onEgressAllowed?: (host: string, url: string) => void;
  onEgressDenied?: (url: string, reason: string) => void;
}

export interface EgressAllowListConfig {
  /** Exact lowercase hostnames (optionally with `:port`) permitted for replay fetches. */
  allowedHosts: readonly string[];
  /** Allow HTTP only when explicitly set to true for local test harnesses (default false). */
  allowInsecureHttp?: boolean;
  /** Maximum response payload bytes accepted during replay (default 5 MiB). */
  maxBytes?: number;
  metrics?: VolatilityReplayMetricsHook;
}

export class EgressDeniedError extends Error {
  readonly reason: string;

  constructor(url: string, reason: string) {
    super(`Volatility replay egress denied for "${url}": ${reason}`);
    this.name = 'EgressDeniedError';
    this.reason = reason;
  }
}

const PRIVATE_OR_LOCAL_HOST_PATTERNS: readonly RegExp[] = [
  /^localhost$/i,
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^169\.254\./,
  /^0\.0\.0\.0$/,
  /^172\.(1[6-9]|2\d|3[0-1])\./,
  /^\[?::1\]?$/,
  /^\[?fe80:/i,
  /^\[?fc[0-9a-f]{2}:/i,
  /^\[?fd[0-9a-f]{2}:/i,
  /\.local$/i,
  /\.internal$/i,
];

/**
 * Validates that a volatility replay source URL is strictly within the
 * configured egress allow-list and cannot target loopback, link-local, or
 * private RFC1918 networks (#1984).
 */
export function assertEgressAllowed(rawUrl: string, config: EgressAllowListConfig): URL {
  const deny = (reason: string): never => {
    config.metrics?.onEgressDenied?.(rawUrl, reason);
    throw new EgressDeniedError(rawUrl, reason);
  };

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return deny('invalid_url');
  }

  const allowedScheme = config.allowInsecureHttp ? parsed.protocol === 'https:' || parsed.protocol === 'http:' : parsed.protocol === 'https:';
  if (!allowedScheme) {
    return deny(`disallowed_scheme:${parsed.protocol}`);
  }

  if (parsed.username || parsed.password) {
    return deny('embedded_credentials_not_allowed');
  }

  const hostname = parsed.hostname.toLowerCase();
  if (PRIVATE_OR_LOCAL_HOST_PATTERNS.some((re) => re.test(hostname))) {
    return deny(`private_or_local_host:${hostname}`);
  }

  const normalizedAllowList = new Set(config.allowedHosts.map((h) => h.trim().toLowerCase()));
  const hostWithPort = parsed.port ? `${hostname}:${parsed.port}` : hostname;
  if (!normalizedAllowList.has(hostWithPort) && !(parsed.port === '' && normalizedAllowList.has(hostname))) {
    return deny(`host_not_allowlisted:${hostWithPort}`);
  }

  config.metrics?.onEgressAllowed?.(hostWithPort, parsed.toString());
  return parsed;
}

export interface VolatilitySample {
  timestamp: number;
  price: number;
}

export async function runVolatilityReplay(
  sourceUrl: string,
  config: EgressAllowListConfig,
  fetcher: (url: string) => Promise<VolatilitySample[]>,
): Promise<VolatilitySample[]> {
  const validated = assertEgressAllowed(sourceUrl, config);
  const samples = await fetcher(validated.toString());
  return samples.filter(
    (s) => Number.isFinite(s.timestamp) && s.timestamp > 0 && Number.isFinite(s.price) && s.price > 0,
  );
}
