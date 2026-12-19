#![no_std]
//! Nonce-bound replay guard for auction volatility feed updates (issue #1985).
//!
//! Prevents hostile or stale volatility payloads from being replayed across
//! epochs, domains, or auctions by enforcing:
//! - Domain separation (`domain_tag`)
//! - Strictly monotonic, non-zero nonces with a bounded gap
//! - Fixed-capacity ring buffer of recently consumed `(epoch, nonce)` pairs
//! - Freshness and clock-skew bounds on snapshot timestamps
//! - Upper bound validation on reported volatility (basis points)

/// Maximum basis points (100% = 10_000 bps).
pub const MAX_BPS: u32 = 10_000;

/// Default capacity of the recently-seen `(epoch, nonce)` ring buffer.
pub const DEFAULT_REPLAY_WINDOW: usize = 64;

/// Errors returned when validating a volatility snapshot.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ReplayError {
    /// Nonce must be strictly greater than zero.
    ZeroNonce,
    /// The nonce has already been consumed or is not strictly newer.
    NonceReplay { expected_min: u64, actual: u64 },
    /// The jump from the last accepted nonce exceeds the configured maximum gap.
    NonceGapTooLarge {
        last: u64,
        actual: u64,
        max_gap: u64,
    },
    /// The snapshot was signed for a different auction/feed domain.
    DomainMismatch { expected: u64, actual: u64 },
    /// The snapshot epoch moved backwards relative to the last accepted epoch.
    EpochRegression { last: u64, actual: u64 },
    /// The snapshot timestamp is older than `now - max_staleness_secs`.
    StaleSnapshot {
        timestamp: u64,
        now: u64,
        max_staleness_secs: u64,
    },
    /// The snapshot timestamp is further in the future than `now + max_clock_skew_secs`.
    FutureTimestamp {
        timestamp: u64,
        now: u64,
        max_clock_skew_secs: u64,
    },
    /// The reported volatility exceeds the configured safety cap.
    VolatilityOutOfBounds { volatility_bps: u32, max_bps: u32 },
    /// Configuration parameters are invalid.
    InvalidConfig,
}

/// Configuration for [`NonceBoundReplayGuard`].
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ReplayGuardConfig {
    /// Domain separator binding snapshots to a specific pool/auction feed.
    pub domain_tag: u64,
    /// Maximum accepted volatility in basis points (<= 10_000).
    pub max_volatility_bps: u32,
    /// Maximum age of a snapshot relative to current ledger time.
    pub max_staleness_secs: u64,
    /// Maximum tolerated forward clock skew.
    pub max_clock_skew_secs: u64,
    /// Maximum allowed jump between consecutive nonces (0 disables gap cap).
    pub max_nonce_gap: u64,
}

impl ReplayGuardConfig {
    /// Validates that configuration invariants hold.
    pub const fn validate(&self) -> Result<(), ReplayError> {
        if self.domain_tag == 0 || self.max_volatility_bps == 0 || self.max_volatility_bps > MAX_BPS
        {
            return Err(ReplayError::InvalidConfig);
        }
        Ok(())
    }
}

/// Signed volatility update payload submitted to the auction engine.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct VolatilitySnapshot {
    pub domain_tag: u64,
    pub epoch: u64,
    pub nonce: u64,
    pub volatility_bps: u32,
    pub timestamp_secs: u64,
}

/// Counters exposed for observability and auditing.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct ReplayStats {
    pub accepted: u64,
    pub rejected_replay: u64,
    pub rejected_domain: u64,
    pub rejected_time: u64,
    pub rejected_bounds: u64,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
struct SeenEntry {
    occupied: bool,
    epoch: u64,
    nonce: u64,
}

/// Allocation-free, nonce-bound replay guard for auction volatility updates.
#[derive(Clone, Debug)]
pub struct NonceBoundReplayGuard<const N: usize = DEFAULT_REPLAY_WINDOW> {
    config: ReplayGuardConfig,
    last_epoch: u64,
    last_nonce: u64,
    last_timestamp_secs: u64,
    cursor: usize,
    seen: [SeenEntry; N],
    stats: ReplayStats,
}

impl<const N: usize> NonceBoundReplayGuard<N> {
    /// Creates a new replay guard after validating `config`.
    pub fn new(config: ReplayGuardConfig) -> Result<Self, ReplayError> {
        config.validate()?;
        if N == 0 {
            return Err(ReplayError::InvalidConfig);
        }
        Ok(Self {
            config,
            last_epoch: 0,
            last_nonce: 0,
            last_timestamp_secs: 0,
            cursor: 0,
            seen: [SeenEntry::default(); N],
            stats: ReplayStats::default(),
        })
    }

    /// Returns the active guard configuration.
    pub const fn config(&self) -> &ReplayGuardConfig {
        &self.config
    }

    /// Returns the last accepted nonce (0 before any snapshot is accepted).
    pub const fn last_nonce(&self) -> u64 {
        self.last_nonce
    }

    /// Returns the last accepted epoch.
    pub const fn last_epoch(&self) -> u64 {
        self.last_epoch
    }

    /// Returns the last accepted snapshot timestamp.
    pub const fn last_timestamp_secs(&self) -> u64 {
        self.last_timestamp_secs
    }

    /// Returns cumulative acceptance and rejection counters.
    pub const fn stats(&self) -> ReplayStats {
        self.stats
    }

    /// Checks whether `(epoch, nonce)` is present in the recent replay ring.
    pub fn has_seen(&self, epoch: u64, nonce: u64) -> bool {
        self.seen
            .iter()
            .any(|e| e.occupied && e.epoch == epoch && e.nonce == nonce)
    }

    /// Validates a [`VolatilitySnapshot`] against all replay, domain, freshness,
    /// and bounds checks, consuming its nonce on success.
    pub fn verify_and_consume(
        &mut self,
        snapshot: &VolatilitySnapshot,
        now_secs: u64,
    ) -> Result<u32, ReplayError> {
        // 1. Domain separation
        if snapshot.domain_tag != self.config.domain_tag {
            self.stats.rejected_domain = self.stats.rejected_domain.saturating_add(1);
            return Err(ReplayError::DomainMismatch {
                expected: self.config.domain_tag,
                actual: snapshot.domain_tag,
            });
        }

        // 2. Nonce non-zero, monotonic, and not in recent ring
        if snapshot.nonce == 0 {
            self.stats.rejected_replay = self.stats.rejected_replay.saturating_add(1);
            return Err(ReplayError::ZeroNonce);
        }

        if snapshot.epoch < self.last_epoch {
            self.stats.rejected_replay = self.stats.rejected_replay.saturating_add(1);
            return Err(ReplayError::EpochRegression {
                last: self.last_epoch,
                actual: snapshot.epoch,
            });
        }

        let expected_min = self.last_nonce.saturating_add(1);
        if snapshot.nonce < expected_min || self.has_seen(snapshot.epoch, snapshot.nonce) {
            self.stats.rejected_replay = self.stats.rejected_replay.saturating_add(1);
            return Err(ReplayError::NonceReplay {
                expected_min,
                actual: snapshot.nonce,
            });
        }

        if self.config.max_nonce_gap > 0
            && self.last_nonce > 0
            && snapshot.nonce.saturating_sub(self.last_nonce) > self.config.max_nonce_gap
        {
            self.stats.rejected_replay = self.stats.rejected_replay.saturating_add(1);
            return Err(ReplayError::NonceGapTooLarge {
                last: self.last_nonce,
                actual: snapshot.nonce,
                max_gap: self.config.max_nonce_gap,
            });
        }

        // 3. Freshness and clock skew
        if snapshot.timestamp_secs > now_secs.saturating_add(self.config.max_clock_skew_secs) {
            self.stats.rejected_time = self.stats.rejected_time.saturating_add(1);
            return Err(ReplayError::FutureTimestamp {
                timestamp: snapshot.timestamp_secs,
                now: now_secs,
                max_clock_skew_secs: self.config.max_clock_skew_secs,
            });
        }

        if now_secs.saturating_sub(snapshot.timestamp_secs) > self.config.max_staleness_secs {
            self.stats.rejected_time = self.stats.rejected_time.saturating_add(1);
            return Err(ReplayError::StaleSnapshot {
                timestamp: snapshot.timestamp_secs,
                now: now_secs,
                max_staleness_secs: self.config.max_staleness_secs,
            });
        }

        // 4. Volatility bounds
        if snapshot.volatility_bps > self.config.max_volatility_bps {
            self.stats.rejected_bounds = self.stats.rejected_bounds.saturating_add(1);
            return Err(ReplayError::VolatilityOutOfBounds {
                volatility_bps: snapshot.volatility_bps,
                max_bps: self.config.max_volatility_bps,
            });
        }

        // Commit state
        self.last_epoch = snapshot.epoch;
        self.last_nonce = snapshot.nonce;
        self.last_timestamp_secs = snapshot.timestamp_secs;
        self.seen[self.cursor] = SeenEntry {
            occupied: true,
            epoch: snapshot.epoch,
            nonce: snapshot.nonce,
        };
        self.cursor = (self.cursor + 1) % N;
        self.stats.accepted = self.stats.accepted.saturating_add(1);

        Ok(snapshot.volatility_bps)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn default_config() -> ReplayGuardConfig {
        ReplayGuardConfig {
            domain_tag: 0x5354_4C44, // "STLD"
            max_volatility_bps: 5_000,
            max_staleness_secs: 60,
            max_clock_skew_secs: 5,
            max_nonce_gap: 10,
        }
    }

    fn snap(
        epoch: u64,
        nonce: u64,
        volatility_bps: u32,
        timestamp_secs: u64,
    ) -> VolatilitySnapshot {
        VolatilitySnapshot {
            domain_tag: 0x5354_4C44,
            epoch,
            nonce,
            volatility_bps,
            timestamp_secs,
        }
    }

    #[test]
    fn accepts_monotonic_snapshots_and_tracks_stats() {
        let mut guard = NonceBoundReplayGuard::<8>::new(default_config()).unwrap();
        assert_eq!(
            guard.verify_and_consume(&snap(1, 1, 1_200, 1_000), 1_005),
            Ok(1_200)
        );
        assert_eq!(
            guard.verify_and_consume(&snap(1, 2, 1_450, 1_010), 1_015),
            Ok(1_450)
        );
        assert_eq!(guard.last_nonce(), 2);
        assert_eq!(guard.last_epoch(), 1);
        assert!(guard.has_seen(1, 1));
        assert!(guard.has_seen(1, 2));
        assert_eq!(guard.stats().accepted, 2);
    }

    #[test]
    fn rejects_exact_and_lower_nonce_replays() {
        let mut guard = NonceBoundReplayGuard::<8>::new(default_config()).unwrap();
        guard
            .verify_and_consume(&snap(1, 5, 1_000, 1_000), 1_000)
            .unwrap();

        assert_eq!(
            guard.verify_and_consume(&snap(1, 5, 1_000, 1_001), 1_001),
            Err(ReplayError::NonceReplay {
                expected_min: 6,
                actual: 5
            })
        );
        assert_eq!(
            guard.verify_and_consume(&snap(1, 4, 1_000, 1_001), 1_001),
            Err(ReplayError::NonceReplay {
                expected_min: 6,
                actual: 4
            })
        );
        assert_eq!(guard.stats().rejected_replay, 2);
    }

    #[test]
    fn rejects_zero_nonce_and_excessive_nonce_gap() {
        let mut guard = NonceBoundReplayGuard::<8>::new(default_config()).unwrap();
        assert_eq!(
            guard.verify_and_consume(&snap(1, 0, 1_000, 1_000), 1_000),
            Err(ReplayError::ZeroNonce)
        );
        guard
            .verify_and_consume(&snap(1, 1, 1_000, 1_000), 1_000)
            .unwrap();
        assert_eq!(
            guard.verify_and_consume(&snap(1, 12, 1_000, 1_005), 1_005),
            Err(ReplayError::NonceGapTooLarge {
                last: 1,
                actual: 12,
                max_gap: 10
            })
        );
    }

    #[test]
    fn rejects_cross_domain_and_epoch_regression() {
        let mut guard = NonceBoundReplayGuard::<8>::new(default_config()).unwrap();
        let mut wrong_domain = snap(2, 1, 1_000, 1_000);
        wrong_domain.domain_tag = 0xDEAD_BEEF;
        assert_eq!(
            guard.verify_and_consume(&wrong_domain, 1_000),
            Err(ReplayError::DomainMismatch {
                expected: 0x5354_4C44,
                actual: 0xDEAD_BEEF
            })
        );

        guard
            .verify_and_consume(&snap(2, 1, 1_000, 1_000), 1_000)
            .unwrap();
        assert_eq!(
            guard.verify_and_consume(&snap(1, 2, 1_000, 1_001), 1_001),
            Err(ReplayError::EpochRegression { last: 2, actual: 1 })
        );
    }

    #[test]
    fn rejects_stale_future_and_out_of_bounds_snapshots() {
        let mut guard = NonceBoundReplayGuard::<8>::new(default_config()).unwrap();
        assert_eq!(
            guard.verify_and_consume(&snap(1, 1, 1_000, 900), 1_000),
            Err(ReplayError::StaleSnapshot {
                timestamp: 900,
                now: 1_000,
                max_staleness_secs: 60
            })
        );
        assert_eq!(
            guard.verify_and_consume(&snap(1, 1, 1_000, 1_010), 1_000),
            Err(ReplayError::FutureTimestamp {
                timestamp: 1_010,
                now: 1_000,
                max_clock_skew_secs: 5
            })
        );
        assert_eq!(
            guard.verify_and_consume(&snap(1, 1, 5_001, 1_000), 1_000),
            Err(ReplayError::VolatilityOutOfBounds {
                volatility_bps: 5_001,
                max_bps: 5_000
            })
        );
        assert_eq!(guard.stats().rejected_time, 2);
        assert_eq!(guard.stats().rejected_bounds, 1);
    }

    #[test]
    fn rejects_invalid_config() {
        let mut bad = default_config();
        bad.domain_tag = 0;
        assert_eq!(
            NonceBoundReplayGuard::<8>::new(bad).unwrap_err(),
            ReplayError::InvalidConfig
        );

        let mut bad_bps = default_config();
        bad_bps.max_volatility_bps = MAX_BPS + 1;
        assert_eq!(
            NonceBoundReplayGuard::<8>::new(bad_bps).unwrap_err(),
            ReplayError::InvalidConfig
        );
    }
}
