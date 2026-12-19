import { createHmac, timingSafeEqual } from 'node:crypto';
import { type Clock, systemClock } from './clock';

export const MAX_VOLATILITY_BPS = 10_000;

export type VolatilityReplayErrorCode =
  | 'INVALID_CONFIG'
  | 'DOMAIN_MISMATCH'
  | 'INVALID_SIGNATURE'
  | 'ZERO_NONCE'
  | 'EPOCH_REGRESSION'
  | 'NONCE_REPLAY'
  | 'NONCE_GAP_TOO_LARGE'
  | 'STALE_SNAPSHOT'
  | 'FUTURE_TIMESTAMP'
  | 'VOLATILITY_OUT_OF_BOUNDS';

export class VolatilityReplayError extends Error {
  public readonly code: VolatilityReplayErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: VolatilityReplayErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'VolatilityReplayError';
    this.code = code;
    this.details = details;
  }
}

export interface VolatilityReplayLogger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

export interface VolatilityReplayMetrics {
  increment(name: string, labels?: Record<string, string | number>, value?: number): void;
  observe?(name: string, value: number, labels?: Record<string, string | number>): void;
}

export interface VolatilityPayload {
  domainTag: string;
  feedId: string;
  epoch: number;
  nonce: number;
  volatilityBps: number;
  timestampSecs: number;
  /** Hex-encoded HMAC-SHA256 over the canonical domain-separated payload. */
  signatureHex: string;
}

export interface VolatilityReplayGuardOptions {
  domainTag: string;
  hmacSecret: string;
  maxVolatilityBps?: number;
  maxStalenessSecs?: number;
  maxClockSkewSecs?: number;
  maxNonceGap?: number;
  replayWindowSize?: number;
  clock?: Clock;
  logger?: VolatilityReplayLogger;
  metrics?: VolatilityReplayMetrics;
}

export interface FeedReplayState {
  feedId: string;
  lastEpoch: number;
  lastNonce: number;
  lastTimestampSecs: number;
  seenCount: number;
}

/**
 * Produces the canonical HMAC-SHA256 hex digest for a volatility payload.
 */
export function signVolatilityPayload(
  payload: Omit<VolatilityPayload, 'signatureHex'>,
  hmacSecret: string,
): string {
  const canonical = [
    payload.domainTag,
    payload.feedId,
    String(payload.epoch),
    String(payload.nonce),
    String(payload.volatilityBps),
    String(payload.timestampSecs),
  ].join('|');
  return createHmac('sha256', hmacSecret).update(canonical).digest('hex');
}

interface InternalFeedState {
  lastEpoch: number;
  lastNonce: number;
  lastTimestampSecs: number;
  seenOrder: string[];
  seenSet: Set<string>;
}

/**
 * Off-chain nonce-bound replay guard for auction volatility updates (issue #1985).
 */
export class VolatilityReplayGuard {
  private readonly domainTag: string;
  private readonly hmacSecret: string;
  private readonly maxVolatilityBps: number;
  private readonly maxStalenessSecs: number;
  private readonly maxClockSkewSecs: number;
  private readonly maxNonceGap: number;
  private readonly replayWindowSize: number;
  private readonly clock: Clock;
  private readonly logger?: VolatilityReplayLogger;
  private readonly metrics?: VolatilityReplayMetrics;
  private readonly feeds = new Map<string, InternalFeedState>();

  constructor(options: VolatilityReplayGuardOptions) {
    if (!options.domainTag || !options.hmacSecret) {
      throw new VolatilityReplayError(
        'INVALID_CONFIG',
        'domainTag and hmacSecret must be non-empty',
      );
    }
    const maxVolatilityBps = options.maxVolatilityBps ?? 5_000;
    if (
      !Number.isInteger(maxVolatilityBps) ||
      maxVolatilityBps <= 0 ||
      maxVolatilityBps > MAX_VOLATILITY_BPS
    ) {
      throw new VolatilityReplayError(
        'INVALID_CONFIG',
        `maxVolatilityBps must be an integer in 1..=${MAX_VOLATILITY_BPS}`,
      );
    }

    this.domainTag = options.domainTag;
    this.hmacSecret = options.hmacSecret;
    this.maxVolatilityBps = maxVolatilityBps;
    this.maxStalenessSecs = options.maxStalenessSecs ?? 60;
    this.maxClockSkewSecs = options.maxClockSkewSecs ?? 5;
    this.maxNonceGap = options.maxNonceGap ?? 16;
    this.replayWindowSize = options.replayWindowSize ?? 256;
    this.clock = options.clock ?? systemClock;
    this.logger = options.logger;
    this.metrics = options.metrics;
  }

  public verifyAndConsume(payload: VolatilityPayload): number {
    const nowSecs = this.clock.nowSeconds();

    if (payload.domainTag !== this.domainTag) {
      return this.reject('DOMAIN_MISMATCH', 'Volatility payload domain mismatch', payload, {
        expected: this.domainTag,
        actual: payload.domainTag,
      });
    }

    // Constant-time HMAC verification
    const expectedHex = signVolatilityPayload(payload, this.hmacSecret);
    const actualBuf = Buffer.from(payload.signatureHex, 'hex');
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    if (
      actualBuf.length !== expectedBuf.length ||
      !timingSafeEqual(actualBuf, expectedBuf)
    ) {
      return this.reject('INVALID_SIGNATURE', 'Volatility payload signature invalid', payload);
    }

    if (!Number.isInteger(payload.nonce) || payload.nonce <= 0) {
      return this.reject('ZERO_NONCE', 'Volatility payload nonce must be positive', payload);
    }

    const state = this.getOrCreateFeed(payload.feedId);
    if (payload.epoch < state.lastEpoch) {
      return this.reject('EPOCH_REGRESSION', 'Volatility payload epoch regressed', payload, {
        lastEpoch: state.lastEpoch,
        actualEpoch: payload.epoch,
      });
    }

    const key = `${payload.epoch}:${payload.nonce}`;
    if (payload.nonce <= state.lastNonce || state.seenSet.has(key)) {
      return this.reject('NONCE_REPLAY', 'Volatility payload nonce replay detected', payload, {
        expectedMinNonce: state.lastNonce + 1,
        actualNonce: payload.nonce,
      });
    }

    if (
      this.maxNonceGap > 0 &&
      state.lastNonce > 0 &&
      payload.nonce - state.lastNonce > this.maxNonceGap
    ) {
      return this.reject('NONCE_GAP_TOO_LARGE', 'Volatility payload nonce gap exceeds limit', payload, {
        lastNonce: state.lastNonce,
        actualNonce: payload.nonce,
        maxNonceGap: this.maxNonceGap,
      });
    }

    if (payload.timestampSecs > nowSecs + this.maxClockSkewSecs) {
      return this.reject('FUTURE_TIMESTAMP', 'Volatility payload timestamp is too far in the future', payload, {
        timestampSecs: payload.timestampSecs,
        nowSecs,
        maxClockSkewSecs: this.maxClockSkewSecs,
      });
    }

    if (nowSecs - payload.timestampSecs > this.maxStalenessSecs) {
      return this.reject('STALE_SNAPSHOT', 'Volatility payload timestamp is stale', payload, {
        timestampSecs: payload.timestampSecs,
        nowSecs,
        maxStalenessSecs: this.maxStalenessSecs,
      });
    }

    if (
      !Number.isInteger(payload.volatilityBps) ||
      payload.volatilityBps < 0 ||
      payload.volatilityBps > this.maxVolatilityBps
    ) {
      return this.reject(
        'VOLATILITY_OUT_OF_BOUNDS',
        'Volatility bps exceeds configured cap',
        payload,
        {
          volatilityBps: payload.volatilityBps,
          maxVolatilityBps: this.maxVolatilityBps,
        },
      );
    }

    state.lastEpoch = payload.epoch;
    state.lastNonce = payload.nonce;
    state.lastTimestampSecs = payload.timestampSecs;
    state.seenSet.add(key);
    state.seenOrder.push(key);
    while (state.seenOrder.length > this.replayWindowSize) {
      const evicted = state.seenOrder.shift();
      if (evicted !== undefined) {
        state.seenSet.delete(evicted);
      }
    }

    this.metrics?.increment('auction_volatility_replay_accepted_total', {
      feed_id: payload.feedId,
    });
    this.metrics?.observe?.('auction_volatility_bps', payload.volatilityBps, {
      feed_id: payload.feedId,
    });
    this.logger?.info('auction.volatility_replay.accepted', {
      feedId: payload.feedId,
      epoch: payload.epoch,
      nonce: payload.nonce,
      volatilityBps: payload.volatilityBps,
    });

    return payload.volatilityBps;
  }

  public getFeedState(feedId: string): FeedReplayState | undefined {
    const state = this.feeds.get(feedId);
    if (!state) return undefined;
    return {
      feedId,
      lastEpoch: state.lastEpoch,
      lastNonce: state.lastNonce,
      lastTimestampSecs: state.lastTimestampSecs,
      seenCount: state.seenSet.size,
    };
  }

  private getOrCreateFeed(feedId: string): InternalFeedState {
    let state = this.feeds.get(feedId);
    if (!state) {
      state = {
        lastEpoch: 0,
        lastNonce: 0,
        lastTimestampSecs: 0,
        seenOrder: [],
        seenSet: new Set<string>(),
      };
      this.feeds.set(feedId, state);
    }
    return state;
  }

  private reject(
    code: VolatilityReplayErrorCode,
    message: string,
    payload: VolatilityPayload,
    details?: Record<string, unknown>,
  ): never {
    this.metrics?.increment('auction_volatility_replay_rejected_total', {
      feed_id: payload.feedId,
      reason: code,
    });
    this.logger?.warn('auction.volatility_replay.rejected', {
      code,
      feedId: payload.feedId,
      epoch: payload.epoch,
      nonce: payload.nonce,
      ...details,
    });
    throw new VolatilityReplayError(code, message, details);
  }
}
