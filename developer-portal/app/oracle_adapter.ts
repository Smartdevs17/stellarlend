/** Trait-based oracle adapter used by developer-portal server handlers. */

export interface OracleQuote {
  asset: string;
  /** Integer price in `decimals` units. */
  price: bigint;
  decimals: number;
  timestamp: number;
  /** Confidence in basis points, from 0 through 10,000. */
  confidence: number;
}

export interface OracleSource {
  fetch(asset: string): OracleQuote;
}

export type OracleFailureCode = 'SOURCE_UNAVAILABLE' | 'INVALID_QUOTE' | 'STALE_QUOTE';

export class OracleAdapterError extends Error {
  constructor(readonly code: OracleFailureCode, message: string) {
    super(message);
    this.name = 'OracleAdapterError';
  }
}

export interface OracleAdapterTelemetry {
  success(asset: string, quote: OracleQuote, source: 'primary' | 'fallback'): void;
  fallback(asset: string, reason: OracleFailureCode): void;
  failure(asset: string, reason: OracleFailureCode): void;
}

export interface OracleAdapterOptions {
  nowSecs: number;
  maxStalenessSecs?: number;
  telemetry?: OracleAdapterTelemetry;
}

/** Fetches from the primary source, then a fallback after any source or validation failure. */
export function latestOracleQuote(
  asset: string,
  primary: OracleSource,
  fallback: OracleSource | undefined,
  options: OracleAdapterOptions,
): OracleQuote {
  const attempt = (source: OracleSource): OracleQuote => {
    let quote: OracleQuote;
    try {
      quote = source.fetch(asset);
    } catch {
      throw new OracleAdapterError('SOURCE_UNAVAILABLE', 'oracle source unavailable');
    }
    validateQuote(asset, quote, options);
    return quote;
  };

  try {
    const quote = attempt(primary);
    options.telemetry?.success(asset, quote, 'primary');
    return quote;
  } catch (primaryFailure) {
    const error = asOracleAdapterError(primaryFailure);
    if (!fallback) {
      options.telemetry?.failure(asset, error.code);
      throw error;
    }

    options.telemetry?.fallback(asset, error.code);
    try {
      const quote = attempt(fallback);
      options.telemetry?.success(asset, quote, 'fallback');
      return quote;
    } catch (fallbackFailure) {
      const fallbackError = asOracleAdapterError(fallbackFailure);
      options.telemetry?.failure(asset, fallbackError.code);
      throw fallbackError;
    }
  }
}

function validateQuote(asset: string, quote: OracleQuote, options: OracleAdapterOptions): void {
  if (
    !quote ||
    quote.asset !== asset ||
    typeof quote.price !== 'bigint' ||
    quote.price <= 0n ||
    !Number.isInteger(quote.decimals) ||
    quote.decimals < 0 ||
    quote.decimals > 18 ||
    !Number.isInteger(quote.timestamp) ||
    quote.timestamp <= 0 ||
    quote.timestamp > options.nowSecs ||
    !Number.isInteger(quote.confidence) ||
    quote.confidence < 0 ||
    quote.confidence > 10_000
  ) {
    throw new OracleAdapterError('INVALID_QUOTE', 'oracle returned an invalid quote');
  }

  const maxAge = options.maxStalenessSecs;
  if (maxAge !== undefined && options.nowSecs - quote.timestamp > maxAge) {
    throw new OracleAdapterError('STALE_QUOTE', 'oracle quote exceeds maximum age');
  }
}

function asOracleAdapterError(error: unknown): OracleAdapterError {
  return error instanceof OracleAdapterError
    ? error
    : new OracleAdapterError('SOURCE_UNAVAILABLE', 'oracle source unavailable');
}
