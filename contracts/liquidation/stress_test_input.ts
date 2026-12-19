export interface StressTestScenario {
  asset: string;
  priceShockBps: number;
  collateralAmount: number;
  debtAmount: number;
}

export interface StressTestRequest {
  callerId: string;
  scenarios: readonly StressTestScenario[];
}

export interface StressTestRateLimitConfig {
  maxRequests: number;
  windowMs: number;
  maxScenariosPerRequest?: number;
  onAllowed?: (callerId: string, scenarioCount: number) => void;
  onRejected?: (callerId: string, reason: string) => void;
}

export class StressTestRejectedError extends Error {
  readonly code: 'RATE_LIMITED' | 'INVALID_INPUT';

  constructor(code: 'RATE_LIMITED' | 'INVALID_INPUT', message: string) {
    super(message);
    this.name = 'StressTestRejectedError';
    this.code = code;
  }
}

export function validateStressTestRequest(
  req: StressTestRequest,
  maxScenariosPerRequest = 500,
): void {
  if (!req.callerId || !req.callerId.trim()) {
    throw new StressTestRejectedError('INVALID_INPUT', 'callerId is required');
  }
  if (!Array.isArray(req.scenarios) || req.scenarios.length === 0) {
    throw new StressTestRejectedError('INVALID_INPUT', 'scenarios must be a non-empty array');
  }
  if (req.scenarios.length > maxScenariosPerRequest) {
    throw new StressTestRejectedError(
      'INVALID_INPUT',
      `scenarios count ${req.scenarios.length} exceeds limit ${maxScenariosPerRequest}`,
    );
  }
  for (const s of req.scenarios) {
    if (!s || typeof s.asset !== 'string' || !/^[A-Z0-9_-]{1,16}$/i.test(s.asset)) {
      throw new StressTestRejectedError('INVALID_INPUT', 'invalid asset identifier');
    }
    if (!Number.isInteger(s.priceShockBps) || s.priceShockBps < -9900 || s.priceShockBps > 10_000) {
      throw new StressTestRejectedError('INVALID_INPUT', 'priceShockBps out of bounds [-9900, 10000]');
    }
    if (!Number.isFinite(s.collateralAmount) || s.collateralAmount < 0) {
      throw new StressTestRejectedError('INVALID_INPUT', 'collateralAmount must be finite and >= 0');
    }
    if (!Number.isFinite(s.debtAmount) || s.debtAmount < 0) {
      throw new StressTestRejectedError('INVALID_INPUT', 'debtAmount must be finite and >= 0');
    }
  }
}

/**
 * Sliding-window rate limiter and input validator for liquidation stress tests (#1982).
 */
export class StressTestInputLimiter {
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly maxScenarios: number;
  private readonly onAllowed?: (callerId: string, scenarioCount: number) => void;
  private readonly onRejected?: (callerId: string, reason: string) => void;
  private readonly history = new Map<string, number[]>();

  constructor(config: StressTestRateLimitConfig) {
    if (config.maxRequests < 1 || config.windowMs < 1) {
      throw new Error('Invalid rate limit configuration');
    }
    this.maxRequests = config.maxRequests;
    this.windowMs = config.windowMs;
    this.maxScenarios = config.maxScenariosPerRequest ?? 500;
    this.onAllowed = config.onAllowed;
    this.onRejected = config.onRejected;
  }

  admit(req: StressTestRequest, nowMs = Date.now()): void {
    try {
      validateStressTestRequest(req, this.maxScenarios);
    } catch (err) {
      this.onRejected?.(req.callerId || 'unknown', 'invalid_input');
      throw err;
    }

    const cutoff = nowMs - this.windowMs;
    const recent = (this.history.get(req.callerId) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= this.maxRequests) {
      this.history.set(req.callerId, recent);
      this.onRejected?.(req.callerId, 'rate_limited');
      throw new StressTestRejectedError(
        'RATE_LIMITED',
        `Rate limit exceeded for ${req.callerId}: max ${this.maxRequests} per ${this.windowMs}ms`,
      );
    }
    recent.push(nowMs);
    this.history.set(req.callerId, recent);
    this.onAllowed?.(req.callerId, req.scenarios.length);
  }
}

/** Deterministic PRNG-driven fuzz generator for stress test input validation (#1982). */
export function generateFuzzedStressScenarios(seed: number, count: number): StressTestScenario[] {
  let state = seed >>> 0 || 1;
  const next = () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
  const assets = ['XLM', 'USDC', 'BTC', 'ETH', ''];
  const out: StressTestScenario[] = [];
  for (let i = 0; i < count; i += 1) {
    out.push({
      asset: assets[Math.floor(next() * assets.length)],
      priceShockBps: Math.floor(next() * 25_000) - 12_500,
      collateralAmount: next() < 0.1 ? Number.NaN : next() * 1_000_000 - 1000,
      debtAmount: next() < 0.1 ? Number.POSITIVE_INFINITY : next() * 500_000 - 500,
    });
  }
  return out;
}
