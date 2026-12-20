#![no_std]

//! Bounded, trait-based TWAP calculation for auction oracle observations.

/// One price observation, with timestamps expressed as Unix seconds.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PriceObservation {
    pub price: i128,
    pub timestamp_secs: u64,
}

/// Oracle-specific storage or contract calls implement this interface.
///
/// Return observations in ascending timestamp order, including the latest
/// observation at or before `window_start_secs` followed by all observations
/// through `now_secs`. The adapter enforces the bounds and validates the data.
pub trait ObservationSource {
    fn observation_count(
        &self,
        asset: &str,
        window_start_secs: u64,
        now_secs: u64,
    ) -> Result<usize, TwapError>;

    fn observation(
        &self,
        asset: &str,
        window_start_secs: u64,
        now_secs: u64,
        index: usize,
    ) -> Result<Option<PriceObservation>, TwapError>;
}

/// Configuration shared by auction TWAP window adapters.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct TwapWindowConfig {
    pub window_secs: u64,
    pub min_observations: usize,
    pub max_observations: usize,
    pub max_staleness_secs: u64,
}

impl Default for TwapWindowConfig {
    fn default() -> Self {
        Self {
            window_secs: 1_800,
            min_observations: 2,
            max_observations: 64,
            max_staleness_secs: 60,
        }
    }
}

impl TwapWindowConfig {
    fn validate(&self) -> Result<(), TwapError> {
        if self.window_secs == 0
            || self.min_observations < 2
            || self.max_observations < self.min_observations
            || self.max_staleness_secs == 0
        {
            return Err(TwapError::InvalidConfig);
        }
        Ok(())
    }
}

/// A successfully calculated time-weighted average price.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct TwapWindowResult<'a> {
    pub asset: &'a str,
    pub twap: i128,
    pub window_start_secs: u64,
    pub window_end_secs: u64,
    pub data_points: usize,
}

/// Errors surfaced by the adapter instead of returning a partial price.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TwapError {
    InvalidConfig,
    InvalidAsset,
    InvalidTime,
    WindowStartUnderflow,
    SourceUnavailable,
    InsufficientObservations { actual: usize, minimum: usize },
    TooManyObservations { actual: usize, maximum: usize },
    MissingWindowAnchor,
    InvalidPrice,
    InvalidTimestamp,
    FutureObservation,
    NonMonotonicObservations,
    StaleObservation { age_secs: u64, max_age_secs: u64 },
    ArithmeticOverflow,
}

/// Optional hooks for observable computation success and rejection.
pub trait TwapTelemetry {
    fn success(&self, result: &TwapWindowResult<'_>);
    fn failure(&self, asset: &str, error: TwapError);
}

/// Telemetry implementation for callers that do not need custom events.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoopTwapTelemetry;

impl TwapTelemetry for NoopTwapTelemetry {
    fn success(&self, _result: &TwapWindowResult<'_>) {}
    fn failure(&self, _asset: &str, _error: TwapError) {}
}

/// Calculates TWAP from any source implementing [`ObservationSource`].
pub struct OracleTwapWindowAdapter<S, T = NoopTwapTelemetry> {
    source: S,
    config: TwapWindowConfig,
    telemetry: T,
}

impl<S> OracleTwapWindowAdapter<S> {
    pub fn new(source: S, config: TwapWindowConfig) -> Result<Self, TwapError> {
        config.validate()?;
        Ok(Self {
            source,
            config,
            telemetry: NoopTwapTelemetry,
        })
    }
}

impl<S, T: TwapTelemetry> OracleTwapWindowAdapter<S, T> {
    /// Rebinds the adapter to a caller-provided telemetry implementation.
    pub fn with_telemetry<U: TwapTelemetry>(self, telemetry: U) -> OracleTwapWindowAdapter<S, U> {
        OracleTwapWindowAdapter {
            source: self.source,
            config: self.config,
            telemetry,
        }
    }

    /// Returns the validated window average or an actionable error.
    pub fn compute<'a>(
        &self,
        asset: &'a str,
        now_secs: u64,
    ) -> Result<TwapWindowResult<'a>, TwapError>
    where
        S: ObservationSource,
    {
        let result = self.compute_inner(asset, now_secs);
        match result {
            Ok(value) => {
                self.telemetry.success(&value);
                Ok(value)
            }
            Err(error) => {
                self.telemetry.failure(asset, error);
                Err(error)
            }
        }
    }

    fn compute_inner<'a>(
        &self,
        asset: &'a str,
        now_secs: u64,
    ) -> Result<TwapWindowResult<'a>, TwapError>
    where
        S: ObservationSource,
    {
        if asset.is_empty() || asset.trim() != asset {
            return Err(TwapError::InvalidAsset);
        }
        if now_secs == 0 {
            return Err(TwapError::InvalidTime);
        }

        let window_start_secs = now_secs
            .checked_sub(self.config.window_secs)
            .ok_or(TwapError::WindowStartUnderflow)?;
        let count = self
            .source
            .observation_count(asset, window_start_secs, now_secs)?;
        if count < self.config.min_observations {
            return Err(TwapError::InsufficientObservations {
                actual: count,
                minimum: self.config.min_observations,
            });
        }
        if count > self.config.max_observations {
            return Err(TwapError::TooManyObservations {
                actual: count,
                maximum: self.config.max_observations,
            });
        }

        let mut previous: Option<PriceObservation> = None;
        let mut weighted_sum = 0i128;

        for index in 0..count {
            let current = self
                .source
                .observation(asset, window_start_secs, now_secs, index)?
                .ok_or(TwapError::SourceUnavailable)?;

            if current.price <= 0 {
                return Err(TwapError::InvalidPrice);
            }
            if current.timestamp_secs > now_secs {
                return Err(TwapError::FutureObservation);
            }

            match previous {
                None if current.timestamp_secs > window_start_secs => {
                    return Err(TwapError::MissingWindowAnchor);
                }
                None if window_start_secs - current.timestamp_secs
                    > self.config.max_staleness_secs =>
                {
                    return Err(TwapError::StaleObservation {
                        age_secs: window_start_secs - current.timestamp_secs,
                        max_age_secs: self.config.max_staleness_secs,
                    });
                }
                Some(prev) if current.timestamp_secs <= prev.timestamp_secs => {
                    return Err(TwapError::NonMonotonicObservations);
                }
                Some(_) if current.timestamp_secs < window_start_secs => {
                    return Err(TwapError::InvalidTimestamp);
                }
                _ => {}
            }

            if let Some(prev) = previous {
                let interval_start = prev.timestamp_secs.max(window_start_secs);
                let duration = i128::from(current.timestamp_secs - interval_start);
                let contribution = prev
                    .price
                    .checked_mul(duration)
                    .ok_or(TwapError::ArithmeticOverflow)?;
                weighted_sum = weighted_sum
                    .checked_add(contribution)
                    .ok_or(TwapError::ArithmeticOverflow)?;
            }
            previous = Some(current);
        }

        let latest = previous.ok_or(TwapError::SourceUnavailable)?;
        let latest_timestamp = latest.timestamp_secs;
        let latest_age = now_secs.saturating_sub(latest_timestamp);
        if latest_age > self.config.max_staleness_secs {
            return Err(TwapError::StaleObservation {
                age_secs: latest_age,
                max_age_secs: self.config.max_staleness_secs,
            });
        }

        let final_interval_start = latest_timestamp.max(window_start_secs);
        let final_duration = i128::from(now_secs - final_interval_start);
        let final_contribution = latest
            .price
            .checked_mul(final_duration)
            .ok_or(TwapError::ArithmeticOverflow)?;
        weighted_sum = weighted_sum
            .checked_add(final_contribution)
            .ok_or(TwapError::ArithmeticOverflow)?;

        let window_duration = i128::from(self.config.window_secs);
        let twap = weighted_sum
            .checked_div(window_duration)
            .ok_or(TwapError::ArithmeticOverflow)?;

        Ok(TwapWindowResult {
            asset,
            twap,
            window_start_secs,
            window_end_secs: now_secs,
            data_points: count,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::cell::Cell;

    struct SliceSource<'a> {
        observations: &'a [PriceObservation],
        fail_at: Option<usize>,
    }

    impl ObservationSource for SliceSource<'_> {
        fn observation_count(
            &self,
            _asset: &str,
            _window_start_secs: u64,
            _now_secs: u64,
        ) -> Result<usize, TwapError> {
            Ok(self.observations.len())
        }

        fn observation(
            &self,
            _asset: &str,
            _window_start_secs: u64,
            _now_secs: u64,
            index: usize,
        ) -> Result<Option<PriceObservation>, TwapError> {
            if self.fail_at == Some(index) {
                return Err(TwapError::SourceUnavailable);
            }
            Ok(self.observations.get(index).copied())
        }
    }

    #[derive(Clone, Copy)]
    struct CountingTelemetry<'a> {
        successes: &'a Cell<u32>,
        failures: &'a Cell<u32>,
    }

    impl TwapTelemetry for CountingTelemetry<'_> {
        fn success(&self, _result: &TwapWindowResult<'_>) {
            self.successes.set(self.successes.get() + 1);
        }

        fn failure(&self, _asset: &str, _error: TwapError) {
            self.failures.set(self.failures.get() + 1);
        }
    }

    fn config() -> TwapWindowConfig {
        TwapWindowConfig {
            window_secs: 100,
            min_observations: 2,
            max_observations: 4,
            max_staleness_secs: 100,
        }
    }

    fn observation(price: i128, timestamp_secs: u64) -> PriceObservation {
        PriceObservation {
            price,
            timestamp_secs,
        }
    }

    #[test]
    fn computes_piecewise_constant_twap_across_window() {
        let observations = [observation(100, 950), observation(200, 1_020)];
        let adapter = OracleTwapWindowAdapter::new(
            SliceSource {
                observations: &observations,
                fail_at: None,
            },
            config(),
        )
        .unwrap();

        let result = adapter.compute("XLM", 1_100).unwrap();
        assert_eq!(result.twap, 180);
        assert_eq!(result.window_start_secs, 1_000);
        assert_eq!(result.window_end_secs, 1_100);
        assert_eq!(result.data_points, 2);
    }

    #[test]
    fn rejects_missing_anchor_invalid_prices_and_stale_latest_data() {
        let without_anchor = [observation(100, 1_001), observation(200, 1_020)];
        let adapter = OracleTwapWindowAdapter::new(
            SliceSource {
                observations: &without_anchor,
                fail_at: None,
            },
            config(),
        )
        .unwrap();
        assert_eq!(
            adapter.compute("XLM", 1_100),
            Err(TwapError::MissingWindowAnchor)
        );

        let invalid_price = [observation(100, 990), observation(0, 1_020)];
        let adapter = OracleTwapWindowAdapter::new(
            SliceSource {
                observations: &invalid_price,
                fail_at: None,
            },
            config(),
        )
        .unwrap();
        assert_eq!(adapter.compute("XLM", 1_100), Err(TwapError::InvalidPrice));

        let stale = [observation(100, 950), observation(200, 1_020)];
        let adapter = OracleTwapWindowAdapter::new(
            SliceSource {
                observations: &stale,
                fail_at: None,
            },
            TwapWindowConfig {
                max_staleness_secs: 50,
                ..config()
            },
        )
        .unwrap();
        assert_eq!(
            adapter.compute("XLM", 1_100),
            Err(TwapError::StaleObservation {
                age_secs: 80,
                max_age_secs: 50,
            })
        );

        let stale_anchor = [observation(100, 850), observation(200, 1_020)];
        let adapter = OracleTwapWindowAdapter::new(
            SliceSource {
                observations: &stale_anchor,
                fail_at: None,
            },
            TwapWindowConfig {
                max_staleness_secs: 100,
                ..config()
            },
        )
        .unwrap();
        assert_eq!(
            adapter.compute("XLM", 1_100),
            Err(TwapError::StaleObservation {
                age_secs: 150,
                max_age_secs: 100,
            })
        );
    }

    #[test]
    fn rejects_future_observations_and_weighted_sum_overflow() {
        let future = [observation(100, 990), observation(200, 1_101)];
        let adapter = OracleTwapWindowAdapter::new(
            SliceSource {
                observations: &future,
                fail_at: None,
            },
            config(),
        )
        .unwrap();
        assert_eq!(
            adapter.compute("XLM", 1_100),
            Err(TwapError::FutureObservation)
        );

        let overflow = [observation(i128::MAX, 1_000), observation(1, 1_001)];
        let adapter = OracleTwapWindowAdapter::new(
            SliceSource {
                observations: &overflow,
                fail_at: None,
            },
            config(),
        )
        .unwrap();
        assert_eq!(
            adapter.compute("XLM", 1_100),
            Err(TwapError::ArithmeticOverflow)
        );
    }

    #[test]
    fn rejects_non_monotonic_and_over_capacity_snapshots() {
        let unordered = [observation(100, 990), observation(200, 980)];
        let adapter = OracleTwapWindowAdapter::new(
            SliceSource {
                observations: &unordered,
                fail_at: None,
            },
            config(),
        )
        .unwrap();
        assert_eq!(
            adapter.compute("XLM", 1_100),
            Err(TwapError::NonMonotonicObservations)
        );

        let too_many = [
            observation(100, 950),
            observation(110, 980),
            observation(120, 1_000),
            observation(130, 1_020),
            observation(140, 1_050),
        ];
        let adapter = OracleTwapWindowAdapter::new(
            SliceSource {
                observations: &too_many,
                fail_at: None,
            },
            config(),
        )
        .unwrap();
        assert_eq!(
            adapter.compute("XLM", 1_100),
            Err(TwapError::TooManyObservations {
                actual: 5,
                maximum: 4
            })
        );
    }

    #[test]
    fn source_failures_are_returned_and_reported() {
        let observations = [observation(100, 990), observation(200, 1_020)];
        let successes = Cell::new(0);
        let failures = Cell::new(0);
        let telemetry = CountingTelemetry {
            successes: &successes,
            failures: &failures,
        };
        let adapter = OracleTwapWindowAdapter::new(
            SliceSource {
                observations: &observations,
                fail_at: Some(1),
            },
            config(),
        )
        .unwrap()
        .with_telemetry(telemetry);

        assert_eq!(
            adapter.compute("XLM", 1_100),
            Err(TwapError::SourceUnavailable)
        );
        assert_eq!(successes.get(), 0);
        assert_eq!(failures.get(), 1);
    }

    #[test]
    fn invalid_configuration_and_window_time_are_rejected() {
        assert_eq!(
            OracleTwapWindowAdapter::new(
                SliceSource {
                    observations: &[],
                    fail_at: None
                },
                TwapWindowConfig {
                    window_secs: 0,
                    ..config()
                }
            )
            .err(),
            Some(TwapError::InvalidConfig)
        );

        let adapter = OracleTwapWindowAdapter::new(
            SliceSource {
                observations: &[],
                fail_at: None,
            },
            config(),
        )
        .unwrap();
        assert_eq!(
            adapter.compute("XLM", 50),
            Err(TwapError::WindowStartUnderflow)
        );
    }
}
