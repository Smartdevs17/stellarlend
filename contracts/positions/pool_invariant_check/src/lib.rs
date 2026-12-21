#![no_std]
//! Rate-limited pool invariant check gated behind step-up WebAuthn assertions (issue #1986).
//!
//! Protects expensive pool-wide accounting invariant sweeps from abuse or
//! unauthorized triggering by requiring:
//! 1. Per-caller fixed-window rate limiting and minimum cooldown between checks.
//! 2. Step-up WebAuthn user verification (`user_verified == true`), matching
//!    challenge binding, freshness, and strictly monotonic `sign_count`.
//! 3. Strict solvency and collateralization invariant checks on the pool snapshot.

/// Basis-points denominator (100% = 10_000 bps).
pub const BPS_DENOMINATOR: u32 = 10_000;

/// Default maximum number of tracked caller rate-limit buckets.
pub const DEFAULT_MAX_CALLERS: usize = 32;

/// Errors returned by [`PoolInvariantGuard::check`].
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum InvariantGuardError {
    /// Guard configuration is invalid.
    InvalidConfig,
    /// Caller exceeded `max_checks_per_window` in the current window.
    RateLimited { retry_after_secs: u64 },
    /// Caller invoked the check before `cooldown_secs` elapsed since the last check.
    CooldownActive { retry_after_secs: u64 },
    /// WebAuthn assertion is missing user verification (`UV` flag).
    UserNotVerified,
    /// WebAuthn assertion challenge hash does not match the expected challenge.
    ChallengeMismatch,
    /// WebAuthn assertion is expired or issued in the future beyond clock skew.
    AssertionExpired,
    /// Authenticator `sign_count` did not strictly advance (cloned/replayed credential).
    SignCountRegression { last: u32, actual: u32 },
    /// Caller tracking table is full.
    CallerTableFull,
    /// Pool snapshot contains negative balances or inconsistent parameters.
    InvalidPoolState,
    /// Pool borrows + reserves exceed total deposits.
    SolvencyViolation {
        total_deposits: i128,
        liabilities: i128,
    },
    /// Pool collateral ratio falls below the required minimum.
    Undercollateralized { ratio_bps: u32, min_bps: u32 },
}

/// Configuration for rate limiting and WebAuthn step-up verification.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct InvariantGuardConfig {
    /// Length of the rate-limit window in seconds.
    pub window_secs: u64,
    /// Maximum invariant checks allowed per caller per window.
    pub max_checks_per_window: u32,
    /// Minimum seconds required between consecutive checks by the same caller.
    pub cooldown_secs: u64,
    /// Maximum age of a WebAuthn step-up assertion in seconds.
    pub max_assertion_age_secs: u64,
}

impl InvariantGuardConfig {
    pub const fn validate(&self) -> Result<(), InvariantGuardError> {
        if self.window_secs == 0
            || self.max_checks_per_window == 0
            || self.max_assertion_age_secs == 0
        {
            return Err(InvariantGuardError::InvalidConfig);
        }
        Ok(())
    }
}

/// Verified WebAuthn step-up assertion metadata.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct WebAuthnAssertion {
    pub credential_id_hash: [u8; 32],
    pub challenge_hash: [u8; 32],
    pub issued_at_secs: u64,
    pub user_verified: bool,
    pub sign_count: u32,
}

/// Point-in-time accounting snapshot of a lending pool.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PoolSnapshot {
    pub total_deposits: i128,
    pub total_borrows: i128,
    pub total_reserves: i128,
    pub total_collateral_value: i128,
    pub min_collateral_ratio_bps: u32,
}

/// Output of a passing pool invariant verification.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct InvariantCheckResult {
    /// Pool utilization in basis points (`total_borrows / total_deposits`).
    pub utilization_bps: u32,
    /// Aggregate collateral ratio in basis points (`total_collateral / total_borrows`).
    pub collateral_ratio_bps: u32,
    /// Solvency surplus (`total_deposits - (total_borrows + total_reserves)`).
    pub surplus: i128,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
struct CallerBucket {
    occupied: bool,
    caller_id: [u8; 32],
    window_start_secs: u64,
    window_count: u32,
    last_check_secs: u64,
    has_checked: bool,
    last_sign_count: u32,
}

/// Rate-limited, WebAuthn-step-up guarded pool invariant checker.
#[derive(Clone, Debug)]
pub struct PoolInvariantGuard<const MAX_CALLERS: usize = DEFAULT_MAX_CALLERS> {
    config: InvariantGuardConfig,
    buckets: [CallerBucket; MAX_CALLERS],
}

impl<const MAX_CALLERS: usize> PoolInvariantGuard<MAX_CALLERS> {
    pub fn new(config: InvariantGuardConfig) -> Result<Self, InvariantGuardError> {
        config.validate()?;
        if MAX_CALLERS == 0 {
            return Err(InvariantGuardError::InvalidConfig);
        }
        Ok(Self {
            config,
            buckets: [CallerBucket::default(); MAX_CALLERS],
        })
    }

    /// Evaluates rate limits, WebAuthn step-up assertion, and pool accounting invariants.
    pub fn check(
        &mut self,
        caller_id: [u8; 32],
        expected_challenge_hash: [u8; 32],
        assertion: &WebAuthnAssertion,
        snapshot: &PoolSnapshot,
        now_secs: u64,
    ) -> Result<InvariantCheckResult, InvariantGuardError> {
        // 1. Validate WebAuthn step-up assertion before consuming rate-limit budget
        if !assertion.user_verified {
            return Err(InvariantGuardError::UserNotVerified);
        }
        if assertion.challenge_hash != expected_challenge_hash {
            return Err(InvariantGuardError::ChallengeMismatch);
        }
        if assertion.issued_at_secs > now_secs
            || now_secs.saturating_sub(assertion.issued_at_secs)
                > self.config.max_assertion_age_secs
        {
            return Err(InvariantGuardError::AssertionExpired);
        }

        // 2. Locate or allocate caller bucket
        let idx = self.find_or_insert_bucket(caller_id, now_secs)?;
        let bucket = &mut self.buckets[idx];

        // 3. Enforce strictly monotonic authenticator sign_count
        if bucket.has_checked && assertion.sign_count <= bucket.last_sign_count {
            return Err(InvariantGuardError::SignCountRegression {
                last: bucket.last_sign_count,
                actual: assertion.sign_count,
            });
        }

        // 4. Enforce cooldown and fixed-window rate limit
        if bucket.has_checked && self.config.cooldown_secs > 0 {
            let elapsed = now_secs.saturating_sub(bucket.last_check_secs);
            if elapsed < self.config.cooldown_secs {
                return Err(InvariantGuardError::CooldownActive {
                    retry_after_secs: self.config.cooldown_secs - elapsed,
                });
            }
        }

        if now_secs.saturating_sub(bucket.window_start_secs) >= self.config.window_secs {
            bucket.window_start_secs = now_secs;
            bucket.window_count = 0;
        }

        if bucket.window_count >= self.config.max_checks_per_window {
            let window_end = bucket
                .window_start_secs
                .saturating_add(self.config.window_secs);
            return Err(InvariantGuardError::RateLimited {
                retry_after_secs: window_end.saturating_sub(now_secs),
            });
        }

        // Record accepted rate-limit usage and sign count
        bucket.window_count = bucket.window_count.saturating_add(1);
        bucket.last_check_secs = now_secs;
        bucket.has_checked = true;
        bucket.last_sign_count = assertion.sign_count;

        // 5. Evaluate pool accounting invariants
        verify_pool_invariants(snapshot)
    }

    fn find_or_insert_bucket(
        &mut self,
        caller_id: [u8; 32],
        now_secs: u64,
    ) -> Result<usize, InvariantGuardError> {
        let mut free_slot = None;
        for (i, slot) in self.buckets.iter().enumerate() {
            if slot.occupied && slot.caller_id == caller_id {
                return Ok(i);
            }
            if !slot.occupied && free_slot.is_none() {
                free_slot = Some(i);
            }
        }
        let idx = free_slot.ok_or(InvariantGuardError::CallerTableFull)?;
        self.buckets[idx] = CallerBucket {
            occupied: true,
            caller_id,
            window_start_secs: now_secs,
            window_count: 0,
            last_check_secs: 0,
            has_checked: false,
            last_sign_count: 0,
        };
        Ok(idx)
    }
}

/// Pure pool accounting invariant check.
pub fn verify_pool_invariants(
    snapshot: &PoolSnapshot,
) -> Result<InvariantCheckResult, InvariantGuardError> {
    if snapshot.total_deposits < 0
        || snapshot.total_borrows < 0
        || snapshot.total_reserves < 0
        || snapshot.total_collateral_value < 0
    {
        return Err(InvariantGuardError::InvalidPoolState);
    }

    let liabilities = snapshot
        .total_borrows
        .checked_add(snapshot.total_reserves)
        .ok_or(InvariantGuardError::InvalidPoolState)?;

    if liabilities > snapshot.total_deposits {
        return Err(InvariantGuardError::SolvencyViolation {
            total_deposits: snapshot.total_deposits,
            liabilities,
        });
    }

    let surplus = snapshot.total_deposits - liabilities;

    let utilization_bps = if snapshot.total_deposits == 0 {
        0
    } else {
        let num = snapshot
            .total_borrows
            .checked_mul(BPS_DENOMINATOR as i128)
            .ok_or(InvariantGuardError::InvalidPoolState)?;
        (num / snapshot.total_deposits) as u32
    };

    let collateral_ratio_bps = if snapshot.total_borrows == 0 {
        u32::MAX
    } else {
        let num = snapshot
            .total_collateral_value
            .checked_mul(BPS_DENOMINATOR as i128)
            .ok_or(InvariantGuardError::InvalidPoolState)?;
        let ratio = num / snapshot.total_borrows;
        if ratio > u32::MAX as i128 {
            u32::MAX
        } else {
            ratio as u32
        }
    };

    if snapshot.total_borrows > 0 && collateral_ratio_bps < snapshot.min_collateral_ratio_bps {
        return Err(InvariantGuardError::Undercollateralized {
            ratio_bps: collateral_ratio_bps,
            min_bps: snapshot.min_collateral_ratio_bps,
        });
    }

    Ok(InvariantCheckResult {
        utilization_bps,
        collateral_ratio_bps,
        surplus,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config() -> InvariantGuardConfig {
        InvariantGuardConfig {
            window_secs: 60,
            max_checks_per_window: 2,
            cooldown_secs: 10,
            max_assertion_age_secs: 30,
        }
    }

    fn caller(id: u8) -> [u8; 32] {
        [id; 32]
    }

    fn healthy_pool() -> PoolSnapshot {
        PoolSnapshot {
            total_deposits: 1_000_000,
            total_borrows: 500_000,
            total_reserves: 50_000,
            total_collateral_value: 800_000,
            min_collateral_ratio_bps: 15_000,
        }
    }

    fn assertion(challenge: [u8; 32], issued_at_secs: u64, sign_count: u32) -> WebAuthnAssertion {
        WebAuthnAssertion {
            credential_id_hash: [0xAA; 32],
            challenge_hash: challenge,
            issued_at_secs,
            user_verified: true,
            sign_count,
        }
    }

    #[test]
    fn passes_with_valid_step_up_and_healthy_pool() {
        let mut guard = PoolInvariantGuard::<4>::new(config()).unwrap();
        let ch = [1u8; 32];
        let res = guard
            .check(
                caller(1),
                ch,
                &assertion(ch, 1_000, 1),
                &healthy_pool(),
                1_005,
            )
            .unwrap();
        assert_eq!(res.utilization_bps, 5_000);
        assert_eq!(res.collateral_ratio_bps, 16_000);
        assert_eq!(res.surplus, 450_000);
    }

    #[test]
    fn enforces_cooldown_and_window_rate_limit() {
        let mut guard = PoolInvariantGuard::<4>::new(config()).unwrap();
        let ch = [1u8; 32];

        guard
            .check(
                caller(1),
                ch,
                &assertion(ch, 1_000, 1),
                &healthy_pool(),
                1_000,
            )
            .unwrap();

        // Within cooldown (10s)
        assert_eq!(
            guard.check(
                caller(1),
                ch,
                &assertion(ch, 1_005, 2),
                &healthy_pool(),
                1_005
            ),
            Err(InvariantGuardError::CooldownActive {
                retry_after_secs: 5
            })
        );

        // Second check after cooldown succeeds
        guard
            .check(
                caller(1),
                ch,
                &assertion(ch, 1_010, 2),
                &healthy_pool(),
                1_010,
            )
            .unwrap();

        // Third check in same 60s window is rate-limited
        assert_eq!(
            guard.check(
                caller(1),
                ch,
                &assertion(ch, 1_025, 3),
                &healthy_pool(),
                1_025
            ),
            Err(InvariantGuardError::RateLimited {
                retry_after_secs: 35
            })
        );

        // After window rolls over, succeeds again
        guard
            .check(
                caller(1),
                ch,
                &assertion(ch, 1_060, 3),
                &healthy_pool(),
                1_060,
            )
            .unwrap();
    }

    #[test]
    fn rejects_invalid_webauthn_assertions() {
        let mut guard = PoolInvariantGuard::<4>::new(config()).unwrap();
        let ch = [2u8; 32];

        let mut no_uv = assertion(ch, 1_000, 1);
        no_uv.user_verified = false;
        assert_eq!(
            guard.check(caller(1), ch, &no_uv, &healthy_pool(), 1_000),
            Err(InvariantGuardError::UserNotVerified)
        );

        assert_eq!(
            guard.check(
                caller(1),
                [9u8; 32],
                &assertion(ch, 1_000, 1),
                &healthy_pool(),
                1_000
            ),
            Err(InvariantGuardError::ChallengeMismatch)
        );

        assert_eq!(
            guard.check(
                caller(1),
                ch,
                &assertion(ch, 900, 1),
                &healthy_pool(),
                1_000
            ),
            Err(InvariantGuardError::AssertionExpired)
        );

        // Sign count regression
        guard
            .check(
                caller(1),
                ch,
                &assertion(ch, 1_000, 5),
                &healthy_pool(),
                1_000,
            )
            .unwrap();
        assert_eq!(
            guard.check(
                caller(1),
                ch,
                &assertion(ch, 1_020, 5),
                &healthy_pool(),
                1_020
            ),
            Err(InvariantGuardError::SignCountRegression { last: 5, actual: 5 })
        );
    }

    #[test]
    fn detects_solvency_and_collateral_violations() {
        let mut insolvent = healthy_pool();
        insolvent.total_borrows = 960_000;
        assert_eq!(
            verify_pool_invariants(&insolvent),
            Err(InvariantGuardError::SolvencyViolation {
                total_deposits: 1_000_000,
                liabilities: 1_010_000
            })
        );

        let mut under = healthy_pool();
        under.total_collateral_value = 600_000;
        assert_eq!(
            verify_pool_invariants(&under),
            Err(InvariantGuardError::Undercollateralized {
                ratio_bps: 12_000,
                min_bps: 15_000
            })
        );
    }
}
