#![no_std]
use soroban_sdk::{contract, contractimpl, contracterror, Address, Env, Symbol, symbol_short, Vec};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum PoolInvariantError {
    InvalidState = 1,
    InvalidTransition = 2,
    RepayExceedsBorrows = 3,
    SeizeExceedsCollateral = 4,
    ReserveShrinkage = 5,
    CashConservationViolation = 6,
    SolvencyViolation = 7,
    CollateralRatioRegression = 8,
    Overflow = 9,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct PoolSnapshot {
    pub total_deposits: i128,
    pub total_borrows: i128,
    pub total_reserves: i128,
    pub available_liquidity: i128,
    pub collateral_value: i128,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct LiquidationTransition {
    pub repay_amount: i128,
    pub seize_amount: i128,
    pub protocol_fee_to_reserves: i128,
    pub min_post_cr_bps: u32,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct InvariantReport {
    pub pre_utilization_bps: u32,
    pub post_utilization_bps: u32,
    pub pre_collateral_ratio_bps: u32,
    pub post_collateral_ratio_bps: u32,
    pub cash_delta: i128,
}

const BPS_DENOMINATOR: u32 = 10_000;
const NO_DEBT_CR_BPS: u32 = u32::MAX;
const I128_MAX: i128 = i128::MAX;

#[contract]
pub struct PoolInvariantCheck;

#[contractimpl]
impl PoolInvariantCheck {
    /// Verify pre/post pool snapshots against a liquidation transition with
    /// partial-failure semantics.
    ///
    /// Checks cash conservation, solvency, reserve monotonicity, collateral
    /// ratio regression, and overflow bounds. On any violation, returns the
    /// corresponding error code so callers can handle partial failures
    /// gracefully rather than aborting the entire batch.
    ///
    /// # Arguments
    /// * `env` - Execution environment.
    /// * `pre` - Pre-liquidation pool snapshot.
    /// * `post` - Post-liquidation pool snapshot.
    /// * `transition` - Liquidation transition parameters.
    ///
    /// # Returns
    /// * `Ok(InvariantReport)` - All invariants hold; includes pre/post stats.
    /// * `Err(PoolInvariantError)` - First invariant violation encountered.
    pub fn verify_liquidation_invariants(
        env: Env,
        pre: PoolSnapshot,
        post: PoolSnapshot,
        transition: LiquidationTransition,
    ) -> Result<InvariantReport, PoolInvariantError> {
        let _started_at = env.ledger().timestamp();

        // Validate transition parameters
        if transition.repay_amount <= 0
            || transition.seize_amount < 0
            || transition.protocol_fee_to_reserves < 0
            || transition.min_post_cr_bps == 0
            || transition.min_post_cr_bps > BPS_DENOMINATOR * 10
        {
            return Err(PoolInvariantError::InvalidTransition);
        }

        // Validate pre snapshot
        let pre_stats = validate_snapshot(&env, &pre)?;
        // Validate post snapshot
        let post_stats = validate_snapshot(&env, &post)?;

        // Repay cannot exceed pre-liquidation borrows
        if transition.repay_amount > pre.total_borrows {
            return Err(PoolInvariantError::RepayExceedsBorrows);
        }
        // Seize cannot exceed pre-liquidation collateral
        if transition.seize_amount > pre.collateral_value {
            return Err(PoolInvariantError::SeizeExceedsCollateral);
        }

        // Post borrows must match pre - repay
        let expected_borrows = pre.total_borrows - transition.repay_amount;
        // Post collateral must match pre - seize
        let expected_collateral = pre.collateral_value - transition.seize_amount;
        if post.total_borrows != expected_borrows || post.collateral_value != expected_collateral {
            return Err(PoolInvariantError::InvalidTransition);
        }

        // Reserves must not shrink below pre + protocol fee
        let min_reserves = pre.total_reserves.checked_add(transition.protocol_fee_to_reserves).ok_or(PoolInvariantError::Overflow)?;
        if post.total_reserves < min_reserves {
            return Err(PoolInvariantError::ReserveShrinkage);
        }

        // Collateral ratio must not regress below pre or below min floor
        if post.total_borrows > 0 {
            if post_stats.post_collateral_ratio_bps < transition.min_post_cr_bps
                || post_stats.post_collateral_ratio_bps < pre_stats.pre_collateral_ratio_bps
            {
                return Err(PoolInvariantError::CollateralRatioRegression);
            }
        }

        let report = InvariantReport {
            pre_utilization_bps: pre_stats.pre_utilization_bps,
            post_utilization_bps: post_stats.post_utilization_bps,
            pre_collateral_ratio_bps: pre_stats.pre_collateral_ratio_bps,
            post_collateral_ratio_bps: post_stats.post_collateral_ratio_bps,
            cash_delta: post.available_liquidity - pre.available_liquidity,
        };

        env.events().publish(
            (symbol_short!("INVARIANT_PASSED"),),
            (
                report.pre_utilization_bps,
                report.post_utilization_bps,
                report.pre_collateral_ratio_bps,
                report.post_collateral_ratio_bps,
                report.cash_delta,
            ),
        );

        Ok(report)
    }

    /// Validate a single pool snapshot for basic consistency.
    fn validate_snapshot(
        env: &Env,
        s: &PoolSnapshot,
    ) -> Result<(u32, u32), PoolInvariantError> {
        if s.total_deposits < 0
            || s.total_borrows < 0
            || s.total_reserves < 0
            || s.available_liquidity < 0
            || s.collateral_value < 0
        {
            return Err(PoolInvariantError::InvalidState);
        }

        let liabilities = s.total_borrows.checked_add(s.total_reserves).ok_or(PoolInvariantError::Overflow)?;
        if liabilities > I128_MAX {
            return Err(PoolInvariantError::Overflow);
        }
        if liabilities > s.total_deposits {
            return Err(PoolInvariantError::SolvencyViolation);
        }

        let cash_sum = s.available_liquidity.checked_add(s.total_borrows).ok_or(PoolInvariantError::Overflow)?;
        if cash_sum > I128_MAX {
            return Err(PoolInvariantError::Overflow);
        }
        if cash_sum != s.total_deposits {
            return Err(PoolInvariantError::CashConservationViolation);
        }

        let utilization_bps = if s.total_deposits > 0 {
            let scaled = s.total_borrows.checked_mul(BPS_DENOMINATOR as i128).ok_or(PoolInvariantError::Overflow)?;
            scaled / s.total_deposits
        } else {
            0
        } as u32;

        let cr_bps = if s.total_borrows > 0 {
            let scaled = s.collateral_value.checked_mul(BPS_DENOMINATOR as i128).ok_or(PoolInvariantError::Overflow)?;
            scaled / s.total_borrows
        } else {
            NO_DEBT_CR_BPS
        };

        Ok((utilization_bps, cr_bps))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_valid_transition() {
        let env = Env::default();
        let contract = PoolInvariantCheck {};

        let pre = PoolSnapshot {
            total_deposits: 100_000,
            total_borrows: 50_000,
            total_reserves: 5_000,
            available_liquidity: 50_000,
            collateral_value: 60_000,
        };
        let post = PoolSnapshot {
            total_deposits: 100_000,
            total_borrows: 30_000,
            total_reserves: 5_500,
            available_liquidity: 70_000,
            collateral_value: 39_000,
        };
        let transition = LiquidationTransition {
            repay_amount: 20_000,
            seize_amount: 21_000,
            protocol_fee_to_reserves: 500,
            min_post_cr_bps: 12_500,
        };

        let result = contract.verify_liquidation_invariants(&env, pre, post, transition);
        assert!(result.is_ok());
        let report = result.unwrap();
        assert_eq!(report.pre_utilization_bps, 5_000);
        assert_eq!(report.post_utilization_bps, 3_000);
    }

    #[test]
    fn test_cash_conservation_violation() {
        let env = Env::default();
        let contract = PoolInvariantCheck {};

        let pre = PoolSnapshot {
            total_deposits: 100_000,
            total_borrows: 50_000,
            total_reserves: 5_000,
            available_liquidity: 49_999,
            collateral_value: 60_000,
        };
        let post = pre.clone();
        let transition = LiquidationTransition {
            repay_amount: 20_000,
            seize_amount: 21_000,
            protocol_fee_to_reserves: 500,
            min_post_cr_bps: 12_500,
        };

        let result = contract.verify_liquidation_invariants(&env, pre, post, transition);
        assert_eq!(result.unwrap_err(), PoolInvariantError::CashConservationViolation);
    }
}
