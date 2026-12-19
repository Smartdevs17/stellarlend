#![no_std]
//! Liquidation-time pool accounting & solvency invariant verifier (issue #1992).
//!
//! Verifies that a liquidation transition preserves core pool invariants:
//! - Non-negative accounting balances (`deposits`, `borrows`, `reserves`, `available_liquidity`, `collateral_value`)
//! - Solvency (`total_borrows + total_reserves <= total_deposits`)
//! - Cash conservation (`available_liquidity + total_borrows == total_deposits`)
//! - Exact debt & collateral transition deltas (`repay_amount`, `seize_amount`)
//! - Non-shrinking protocol reserves (`post.total_reserves >= pre.total_reserves + protocol_fee_to_reserves`)
//! - Post-liquidation collateral ratio meets `min_post_cr_bps` and does not regress when debt remains.

pub const BPS_DENOMINATOR: i128 = 10_000;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum LiquidationInvariantError {
    InvalidState,
    InvalidTransition,
    RepayExceedsBorrows,
    SeizeExceedsCollateral,
    ReserveShrinkage,
    CashConservationViolation,
    SolvencyViolation,
    CollateralRatioRegression {
        pre_cr_bps: i128,
        post_cr_bps: i128,
        min_required_bps: i128,
    },
    Overflow,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PoolSnapshot {
    pub total_deposits: i128,
    pub total_borrows: i128,
    pub total_reserves: i128,
    pub available_liquidity: i128,
    pub collateral_value: i128,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct LiquidationTransition {
    pub repay_amount: i128,
    pub seize_amount: i128,
    pub protocol_fee_to_reserves: i128,
    pub min_post_cr_bps: i128,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct InvariantReport {
    pub pre_utilization_bps: i128,
    pub post_utilization_bps: i128,
    pub pre_collateral_ratio_bps: i128,
    pub post_collateral_ratio_bps: i128,
    pub cash_delta: i128,
}

fn validate_snapshot(s: &PoolSnapshot) -> Result<(i128, i128), LiquidationInvariantError> {
    if s.total_deposits < 0
        || s.total_borrows < 0
        || s.total_reserves < 0
        || s.available_liquidity < 0
        || s.collateral_value < 0
    {
        return Err(LiquidationInvariantError::InvalidState);
    }

    let liabilities = s
        .total_borrows
        .checked_add(s.total_reserves)
        .ok_or(LiquidationInvariantError::Overflow)?;
    if liabilities > s.total_deposits {
        return Err(LiquidationInvariantError::SolvencyViolation);
    }

    let cash_sum = s
        .available_liquidity
        .checked_add(s.total_borrows)
        .ok_or(LiquidationInvariantError::Overflow)?;
    if cash_sum != s.total_deposits {
        return Err(LiquidationInvariantError::CashConservationViolation);
    }

    let utilization_bps = if s.total_deposits == 0 {
        0
    } else {
        s.total_borrows
            .checked_mul(BPS_DENOMINATOR)
            .ok_or(LiquidationInvariantError::Overflow)?
            / s.total_deposits
    };

    let cr_bps = if s.total_borrows == 0 {
        i128::MAX
    } else {
        s.collateral_value
            .checked_mul(BPS_DENOMINATOR)
            .ok_or(LiquidationInvariantError::Overflow)?
            / s.total_borrows
    };

    Ok((utilization_bps, cr_bps))
}

/// Verify pre/post pool snapshots against a liquidation transition.
pub fn verify_liquidation_invariants(
    pre: &PoolSnapshot,
    post: &PoolSnapshot,
    transition: &LiquidationTransition,
) -> Result<InvariantReport, LiquidationInvariantError> {
    if transition.repay_amount <= 0
        || transition.seize_amount < 0
        || transition.protocol_fee_to_reserves < 0
        || transition.min_post_cr_bps <= 0
        || transition.min_post_cr_bps > BPS_DENOMINATOR * 10
    {
        return Err(LiquidationInvariantError::InvalidTransition);
    }

    let (pre_util, pre_cr) = validate_snapshot(pre)?;
    let (post_util, post_cr) = validate_snapshot(post)?;

    if transition.repay_amount > pre.total_borrows {
        return Err(LiquidationInvariantError::RepayExceedsBorrows);
    }
    if transition.seize_amount > pre.collateral_value {
        return Err(LiquidationInvariantError::SeizeExceedsCollateral);
    }

    let expected_borrows = pre.total_borrows - transition.repay_amount;
    let expected_collateral = pre.collateral_value - transition.seize_amount;
    if post.total_borrows != expected_borrows || post.collateral_value != expected_collateral {
        return Err(LiquidationInvariantError::InvalidTransition);
    }

    let min_reserves = pre
        .total_reserves
        .checked_add(transition.protocol_fee_to_reserves)
        .ok_or(LiquidationInvariantError::Overflow)?;
    if post.total_reserves < min_reserves {
        return Err(LiquidationInvariantError::ReserveShrinkage);
    }

    if post.total_borrows > 0 && (post_cr < transition.min_post_cr_bps || post_cr < pre_cr) {
        return Err(LiquidationInvariantError::CollateralRatioRegression {
            pre_cr_bps: pre_cr,
            post_cr_bps: post_cr,
            min_required_bps: transition.min_post_cr_bps,
        });
    }

    let cash_delta = post
        .available_liquidity
        .checked_sub(pre.available_liquidity)
        .ok_or(LiquidationInvariantError::Overflow)?;

    Ok(InvariantReport {
        pre_utilization_bps: pre_util,
        post_utilization_bps: post_util,
        pre_collateral_ratio_bps: pre_cr,
        post_collateral_ratio_bps: post_cr,
        cash_delta,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pre_pool() -> PoolSnapshot {
        PoolSnapshot {
            total_deposits: 100_000,
            total_borrows: 50_000,
            total_reserves: 5_000,
            available_liquidity: 50_000,
            collateral_value: 60_000, // 12_000 bps CR
        }
    }

    fn transition() -> LiquidationTransition {
        LiquidationTransition {
            repay_amount: 20_000,
            seize_amount: 21_000,
            protocol_fee_to_reserves: 500,
            min_post_cr_bps: 12_500,
        }
    }

    #[test]
    fn verifies_valid_liquidation_transition_and_full_repay() {
        let post = PoolSnapshot {
            total_deposits: 100_000,
            total_borrows: 30_000,
            total_reserves: 5_500,
            available_liquidity: 70_000,
            collateral_value: 39_000, // 13_000 bps CR
        };
        let report = verify_liquidation_invariants(&pre_pool(), &post, &transition()).unwrap();
        assert_eq!(report.pre_utilization_bps, 5_000);
        assert_eq!(report.post_utilization_bps, 3_000);
        assert_eq!(report.pre_collateral_ratio_bps, 12_000);
        assert_eq!(report.post_collateral_ratio_bps, 13_000);
        assert_eq!(report.cash_delta, 20_000);

        let full_repay = LiquidationTransition {
            repay_amount: 50_000,
            seize_amount: 52_000,
            protocol_fee_to_reserves: 1_000,
            min_post_cr_bps: 12_500,
        };
        let post_zero = PoolSnapshot {
            total_deposits: 100_000,
            total_borrows: 0,
            total_reserves: 6_000,
            available_liquidity: 100_000,
            collateral_value: 8_000,
        };
        let zero_report =
            verify_liquidation_invariants(&pre_pool(), &post_zero, &full_repay).unwrap();
        assert_eq!(zero_report.post_collateral_ratio_bps, i128::MAX);
    }

    #[test]
    fn rejects_solvency_cash_conservation_and_reserve_violations() {
        let mut bad_cash = pre_pool();
        bad_cash.available_liquidity = 49_999;
        assert_eq!(
            verify_liquidation_invariants(&bad_cash, &pre_pool(), &transition()),
            Err(LiquidationInvariantError::CashConservationViolation)
        );

        let mut insolvent = pre_pool();
        insolvent.total_borrows = 96_000;
        insolvent.available_liquidity = 4_000;
        assert_eq!(
            verify_liquidation_invariants(&insolvent, &pre_pool(), &transition()),
            Err(LiquidationInvariantError::SolvencyViolation)
        );

        let mut shrunk_reserves = PoolSnapshot {
            total_deposits: 100_000,
            total_borrows: 30_000,
            total_reserves: 5_400, // needs >= 5_500
            available_liquidity: 70_000,
            collateral_value: 39_000,
        };
        assert_eq!(
            verify_liquidation_invariants(&pre_pool(), &shrunk_reserves, &transition()),
            Err(LiquidationInvariantError::ReserveShrinkage)
        );
        shrunk_reserves.total_reserves = -1;
        assert_eq!(
            verify_liquidation_invariants(&pre_pool(), &shrunk_reserves, &transition()),
            Err(LiquidationInvariantError::InvalidState)
        );
    }

    #[test]
    fn rejects_repay_seize_and_collateral_ratio_regressions() {
        let over_repay = LiquidationTransition {
            repay_amount: 60_000,
            ..transition()
        };
        assert_eq!(
            verify_liquidation_invariants(&pre_pool(), &pre_pool(), &over_repay),
            Err(LiquidationInvariantError::RepayExceedsBorrows)
        );

        let over_seize = LiquidationTransition {
            seize_amount: 70_000,
            ..transition()
        };
        assert_eq!(
            verify_liquidation_invariants(&pre_pool(), &pre_pool(), &over_seize),
            Err(LiquidationInvariantError::SeizeExceedsCollateral)
        );

        let post_regressed = PoolSnapshot {
            total_deposits: 100_000,
            total_borrows: 30_000,
            total_reserves: 5_500,
            available_liquidity: 70_000,
            collateral_value: 35_000, // 11_666 bps < 12_000 pre and < 12_500 min
        };
        let high_seize = LiquidationTransition {
            seize_amount: 25_000,
            ..transition()
        };
        assert_eq!(
            verify_liquidation_invariants(&pre_pool(), &post_regressed, &high_seize),
            Err(LiquidationInvariantError::CollateralRatioRegression {
                pre_cr_bps: 12_000,
                post_cr_bps: 11_666,
                min_required_bps: 12_500,
            })
        );
    }
}
