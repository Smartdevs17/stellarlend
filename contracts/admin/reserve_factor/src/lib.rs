#![no_std]
//! Protocol reserve factor administration, interest splitting, and CI validation (issue #1988).
//!
//! Splits accrued borrower interest between protocol reserves and suppliers with
//! exact integer conservation (`protocol_reserve + supplier_yield == accrued_interest`),
//! flooring the protocol share so suppliers are never shorted by rounding dust.

/// Basis-points denominator (100% = 10_000 bps).
pub const BPS_DENOMINATOR: u32 = 10_000;

/// Default hard upper bound on the reserve factor (50% = 5_000 bps).
pub const DEFAULT_MAX_RESERVE_FACTOR_BPS: u32 = 5_000;

/// Default maximum change allowed in a single admin update (10% = 1_000 bps).
pub const DEFAULT_MAX_STEP_BPS: u32 = 1_000;

/// Errors returned by reserve factor configuration and interest splitting.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ReserveFactorError {
    /// Non-admin caller attempted to modify the reserve factor.
    UnauthorizedAdmin,
    /// Configuration bounds are inconsistent (e.g. `max_factor_bps > 10_000` or `factor_bps > max_factor_bps`).
    InvalidBounds,
    /// Requested reserve factor exceeds the configured cap.
    ExceedsCap { requested_bps: u32, max_bps: u32 },
    /// Single-step change exceeds `max_step_bps`.
    StepTooLarge {
        current_bps: u32,
        requested_bps: u32,
        max_step_bps: u32,
    },
    /// Minimum interval between consecutive updates has not elapsed.
    CooldownNotElapsed { remaining_secs: u64 },
    /// Accrued interest passed to `split_interest` is negative.
    NegativeInterest,
    /// Arithmetic overflow during interest split calculation.
    Overflow,
}

/// Admin-governed reserve factor configuration.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ReserveFactorConfig {
    /// Active reserve factor in basis points.
    pub factor_bps: u32,
    /// Maximum permissible reserve factor in basis points (<= 10_000).
    pub max_factor_bps: u32,
    /// Maximum absolute delta allowed per update (0 disables step limit).
    pub max_step_bps: u32,
    /// Minimum seconds required between consecutive updates.
    pub min_update_interval_secs: u64,
    /// Ledger timestamp of the last accepted update.
    pub last_updated_secs: u64,
}

/// Result of splitting accrued borrower interest between protocol and suppliers.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct InterestSplit {
    pub protocol_reserve: i128,
    pub supplier_yield: i128,
}

impl ReserveFactorConfig {
    /// Constructs a validated reserve factor configuration.
    pub fn new(
        factor_bps: u32,
        max_factor_bps: u32,
        max_step_bps: u32,
        min_update_interval_secs: u64,
        initialized_at_secs: u64,
    ) -> Result<Self, ReserveFactorError> {
        let cfg = Self {
            factor_bps,
            max_factor_bps,
            max_step_bps,
            min_update_interval_secs,
            last_updated_secs: initialized_at_secs,
        };
        ci_validate_config(&cfg)?;
        Ok(cfg)
    }

    /// Updates `factor_bps` subject to admin authorization, cap, max step, and cooldown.
    pub fn apply_update(
        &mut self,
        is_admin: bool,
        new_factor_bps: u32,
        now_secs: u64,
    ) -> Result<u32, ReserveFactorError> {
        if !is_admin {
            return Err(ReserveFactorError::UnauthorizedAdmin);
        }
        if new_factor_bps > self.max_factor_bps {
            return Err(ReserveFactorError::ExceedsCap {
                requested_bps: new_factor_bps,
                max_bps: self.max_factor_bps,
            });
        }
        let delta = self.factor_bps.abs_diff(new_factor_bps);
        if self.max_step_bps > 0 && delta > self.max_step_bps {
            return Err(ReserveFactorError::StepTooLarge {
                current_bps: self.factor_bps,
                requested_bps: new_factor_bps,
                max_step_bps: self.max_step_bps,
            });
        }
        let elapsed = now_secs.saturating_sub(self.last_updated_secs);
        if elapsed < self.min_update_interval_secs {
            return Err(ReserveFactorError::CooldownNotElapsed {
                remaining_secs: self.min_update_interval_secs - elapsed,
            });
        }
        self.factor_bps = new_factor_bps;
        self.last_updated_secs = now_secs;
        Ok(self.factor_bps)
    }

    /// Splits `accrued_interest` into `protocol_reserve` (floored) and `supplier_yield`
    /// such that `protocol_reserve + supplier_yield == accrued_interest`.
    pub fn split_interest(
        &self,
        accrued_interest: i128,
    ) -> Result<InterestSplit, ReserveFactorError> {
        if accrued_interest < 0 {
            return Err(ReserveFactorError::NegativeInterest);
        }
        if accrued_interest == 0 || self.factor_bps == 0 {
            return Ok(InterestSplit {
                protocol_reserve: 0,
                supplier_yield: accrued_interest,
            });
        }
        let numerator = accrued_interest
            .checked_mul(self.factor_bps as i128)
            .ok_or(ReserveFactorError::Overflow)?;
        let protocol_reserve = numerator / (BPS_DENOMINATOR as i128);
        let supplier_yield = accrued_interest - protocol_reserve;
        Ok(InterestSplit {
            protocol_reserve,
            supplier_yield,
        })
    }
}

/// Validates a [`ReserveFactorConfig`] for CI configuration gates.
pub const fn ci_validate_config(config: &ReserveFactorConfig) -> Result<(), ReserveFactorError> {
    if config.max_factor_bps > BPS_DENOMINATOR {
        return Err(ReserveFactorError::InvalidBounds);
    }
    if config.factor_bps > config.max_factor_bps {
        return Err(ReserveFactorError::InvalidBounds);
    }
    if config.max_step_bps > config.max_factor_bps && config.max_factor_bps > 0 {
        return Err(ReserveFactorError::InvalidBounds);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn default_cfg() -> ReserveFactorConfig {
        ReserveFactorConfig::new(
            1_000,
            DEFAULT_MAX_RESERVE_FACTOR_BPS,
            DEFAULT_MAX_STEP_BPS,
            3_600,
            1_000,
        )
        .unwrap()
    }

    #[test]
    fn splits_interest_with_exact_conservation() {
        let cfg = default_cfg(); // 10%
        for amount in [0i128, 1, 9, 10, 99, 100, 123_456_789, 1_000_000_000_000] {
            let split = cfg.split_interest(amount).unwrap();
            assert_eq!(split.protocol_reserve + split.supplier_yield, amount);
            assert!(split.protocol_reserve >= 0);
            assert!(split.supplier_yield >= 0);
        }
        // Floor check: 10% of 9 is 0 reserve, 9 supplier
        assert_eq!(
            cfg.split_interest(9).unwrap(),
            InterestSplit {
                protocol_reserve: 0,
                supplier_yield: 9
            }
        );
    }

    #[test]
    fn enforces_admin_cap_step_and_cooldown() {
        let mut cfg = default_cfg();

        assert_eq!(
            cfg.apply_update(false, 1_500, 5_000),
            Err(ReserveFactorError::UnauthorizedAdmin)
        );
        assert_eq!(
            cfg.apply_update(true, 5_001, 5_000),
            Err(ReserveFactorError::ExceedsCap {
                requested_bps: 5_001,
                max_bps: 5_000
            })
        );
        assert_eq!(
            cfg.apply_update(true, 2_500, 5_000),
            Err(ReserveFactorError::StepTooLarge {
                current_bps: 1_000,
                requested_bps: 2_500,
                max_step_bps: 1_000
            })
        );
        assert_eq!(
            cfg.apply_update(true, 1_500, 2_000),
            Err(ReserveFactorError::CooldownNotElapsed {
                remaining_secs: 2_600
            })
        );

        assert_eq!(cfg.apply_update(true, 1_800, 4_600), Ok(1_800));
        assert_eq!(cfg.factor_bps, 1_800);
        assert_eq!(cfg.last_updated_secs, 4_600);
    }

    #[test]
    fn rejects_negative_interest_and_invalid_ci_bounds() {
        let cfg = default_cfg();
        assert_eq!(
            cfg.split_interest(-1),
            Err(ReserveFactorError::NegativeInterest)
        );

        let bad = ReserveFactorConfig {
            factor_bps: 6_000,
            max_factor_bps: 5_000,
            max_step_bps: 1_000,
            min_update_interval_secs: 3_600,
            last_updated_secs: 0,
        };
        assert_eq!(
            ci_validate_config(&bad),
            Err(ReserveFactorError::InvalidBounds)
        );
    }
}
