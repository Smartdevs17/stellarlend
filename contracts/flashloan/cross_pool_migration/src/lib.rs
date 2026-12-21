#![no_std]
//! Flashloan-backed cross-pool collateral migration validator (issue #1991).
//!
//! Enables atomic collateral rebalancing between lending pools using a
//! flashloan bridge while enforcing:
//! - Distinct source and destination pools
//! - Policy min/max migration amounts and bounded fees/premiums
//! - Per-user cooldown windows and emergency pause controls
//! - Post-migration source pool health factor >= 1.0 (`10_000 bps`) when debt > 0

pub const BPS_DENOMINATOR: i128 = 10_000;
pub const MIN_HEALTH_FACTOR_BPS: i128 = 10_000;
pub const MAX_FEE_BPS: i128 = 1_000;
pub const MAX_FLASHLOAN_PREMIUM_BPS: i128 = 500;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MigrationError {
    Paused,
    InvalidConfig,
    InvalidAmount,
    SamePool,
    BelowMinimum {
        amount: i128,
        min_amount: i128,
    },
    AboveMaximum {
        amount: i128,
        max_amount: i128,
    },
    CooldownNotElapsed {
        remaining_secs: u64,
    },
    UnhealthySourcePosition {
        health_factor_bps: i128,
        min_required_bps: i128,
    },
    Overflow,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct MigrationConfig {
    pub min_amount: i128,
    pub max_amount: i128,
    pub fee_bps: i128,
    pub flashloan_premium_bps: i128,
    pub cooldown_secs: u64,
    pub paused: bool,
}

impl MigrationConfig {
    /// Validate configuration invariants.
    pub const fn validate(&self) -> Result<(), MigrationError> {
        if self.min_amount <= 0 || self.max_amount < self.min_amount {
            return Err(MigrationError::InvalidConfig);
        }
        if self.fee_bps < 0 || self.fee_bps > MAX_FEE_BPS {
            return Err(MigrationError::InvalidConfig);
        }
        if self.flashloan_premium_bps < 0 || self.flashloan_premium_bps > MAX_FLASHLOAN_PREMIUM_BPS
        {
            return Err(MigrationError::InvalidConfig);
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct MigrationRequest {
    pub source_pool: u32,
    pub destination_pool: u32,
    pub amount: i128,
    pub source_collateral_after: i128,
    pub source_debt: i128,
    pub liquidation_threshold_bps: i128,
    pub last_migration_secs: Option<u64>,
    pub now_secs: u64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct MigrationQuote {
    pub gross_amount: i128,
    pub protocol_fee: i128,
    pub flashloan_premium: i128,
    pub net_collateral_credited: i128,
    pub source_health_factor_bps: i128,
}

/// Preview a flashloan-backed cross-pool migration without mutating state.
pub fn preview_migration(
    config: &MigrationConfig,
    req: &MigrationRequest,
) -> Result<MigrationQuote, MigrationError> {
    config.validate()?;
    if config.paused {
        return Err(MigrationError::Paused);
    }
    if req.source_pool == req.destination_pool {
        return Err(MigrationError::SamePool);
    }
    if req.amount <= 0 || req.source_collateral_after < 0 || req.source_debt < 0 {
        return Err(MigrationError::InvalidAmount);
    }
    if req.liquidation_threshold_bps <= 0 || req.liquidation_threshold_bps > BPS_DENOMINATOR {
        return Err(MigrationError::InvalidConfig);
    }
    if req.amount < config.min_amount {
        return Err(MigrationError::BelowMinimum {
            amount: req.amount,
            min_amount: config.min_amount,
        });
    }
    if req.amount > config.max_amount {
        return Err(MigrationError::AboveMaximum {
            amount: req.amount,
            max_amount: config.max_amount,
        });
    }
    if let Some(last) = req.last_migration_secs {
        let elapsed = req.now_secs.saturating_sub(last);
        if elapsed < config.cooldown_secs {
            return Err(MigrationError::CooldownNotElapsed {
                remaining_secs: config.cooldown_secs - elapsed,
            });
        }
    }

    let source_health_factor_bps = if req.source_debt == 0 {
        i128::MAX
    } else {
        let weighted_collateral = req
            .source_collateral_after
            .checked_mul(req.liquidation_threshold_bps)
            .ok_or(MigrationError::Overflow)?;
        let hf = weighted_collateral / req.source_debt;
        if hf < MIN_HEALTH_FACTOR_BPS {
            return Err(MigrationError::UnhealthySourcePosition {
                health_factor_bps: hf,
                min_required_bps: MIN_HEALTH_FACTOR_BPS,
            });
        }
        hf
    };

    let protocol_fee = req
        .amount
        .checked_mul(config.fee_bps)
        .ok_or(MigrationError::Overflow)?
        / BPS_DENOMINATOR;
    let flashloan_premium = req
        .amount
        .checked_mul(config.flashloan_premium_bps)
        .ok_or(MigrationError::Overflow)?
        / BPS_DENOMINATOR;
    let total_deductions = protocol_fee
        .checked_add(flashloan_premium)
        .ok_or(MigrationError::Overflow)?;
    let net_collateral_credited = req
        .amount
        .checked_sub(total_deductions)
        .ok_or(MigrationError::Overflow)?;
    if net_collateral_credited <= 0 {
        return Err(MigrationError::InvalidAmount);
    }

    Ok(MigrationQuote {
        gross_amount: req.amount,
        protocol_fee,
        flashloan_premium,
        net_collateral_credited,
        source_health_factor_bps,
    })
}

/// Validate and produce the execution quote for contract event emission.
pub fn execute_migration(
    config: &MigrationConfig,
    req: &MigrationRequest,
) -> Result<MigrationQuote, MigrationError> {
    preview_migration(config, req)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg() -> MigrationConfig {
        MigrationConfig {
            min_amount: 1_000,
            max_amount: 1_000_000,
            fee_bps: 10,
            flashloan_premium_bps: 5,
            cooldown_secs: 60,
            paused: false,
        }
    }

    fn req() -> MigrationRequest {
        MigrationRequest {
            source_pool: 1,
            destination_pool: 2,
            amount: 100_000,
            source_collateral_after: 20_000,
            source_debt: 10_000,
            liquidation_threshold_bps: 8_000,
            last_migration_secs: Some(100),
            now_secs: 200,
        }
    }

    #[test]
    fn executes_valid_migration_with_debt_and_without_debt() {
        let quote = execute_migration(&cfg(), &req()).unwrap();
        assert_eq!(quote.gross_amount, 100_000);
        assert_eq!(quote.protocol_fee, 100);
        assert_eq!(quote.flashloan_premium, 50);
        assert_eq!(quote.net_collateral_credited, 99_850);
        assert_eq!(quote.source_health_factor_bps, 16_000);

        let mut no_debt = req();
        no_debt.source_debt = 0;
        let quote_no_debt = preview_migration(&cfg(), &no_debt).unwrap();
        assert_eq!(quote_no_debt.source_health_factor_bps, i128::MAX);
    }

    #[test]
    fn rejects_unhealthy_source_and_cooldown_violations() {
        let mut unhealthy = req();
        unhealthy.source_collateral_after = 10_000;
        unhealthy.source_debt = 10_000;
        unhealthy.liquidation_threshold_bps = 8_000;
        assert_eq!(
            execute_migration(&cfg(), &unhealthy),
            Err(MigrationError::UnhealthySourcePosition {
                health_factor_bps: 8_000,
                min_required_bps: MIN_HEALTH_FACTOR_BPS,
            })
        );

        let mut early = req();
        early.now_secs = 145;
        assert_eq!(
            execute_migration(&cfg(), &early),
            Err(MigrationError::CooldownNotElapsed { remaining_secs: 15 })
        );
    }

    #[test]
    fn rejects_paused_same_pool_bounds_and_invalid_config() {
        let mut paused = cfg();
        paused.paused = true;
        assert_eq!(
            execute_migration(&paused, &req()),
            Err(MigrationError::Paused)
        );

        let mut same = req();
        same.destination_pool = same.source_pool;
        assert_eq!(
            execute_migration(&cfg(), &same),
            Err(MigrationError::SamePool)
        );

        let mut small = req();
        small.amount = 999;
        assert_eq!(
            execute_migration(&cfg(), &small),
            Err(MigrationError::BelowMinimum {
                amount: 999,
                min_amount: 1_000,
            })
        );

        let mut large = req();
        large.amount = 1_000_001;
        assert_eq!(
            execute_migration(&cfg(), &large),
            Err(MigrationError::AboveMaximum {
                amount: 1_000_001,
                max_amount: 1_000_000,
            })
        );

        let mut bad_cfg = cfg();
        bad_cfg.fee_bps = MAX_FEE_BPS + 1;
        assert_eq!(
            execute_migration(&bad_cfg, &req()),
            Err(MigrationError::InvalidConfig)
        );
    }

    #[test]
    fn detects_overflow_on_extreme_amounts() {
        let mut extreme = req();
        extreme.source_collateral_after = i128::MAX;
        assert_eq!(
            execute_migration(&cfg(), &extreme),
            Err(MigrationError::Overflow)
        );
    }
}
