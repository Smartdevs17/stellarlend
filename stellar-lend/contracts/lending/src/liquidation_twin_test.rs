//! Liquidation twin test: double-entry accounting validation.
//!
//! This module runs a parallel computation of liquidation outcomes through
//! two independent code paths, verifying that both produce identical results.
//! The twin test surfaces discrepancies before they reach production.

#[cfg(feature = "liquidation_twin_test")]
pub mod twin {
    use crate::liquidation::{LiquidationPlan, PositionSnapshot};
    use crate::views::{compute_health_factor, HEALTH_FACTOR_SCALE};
    use soroban_sdk::Env;

    const BPS_SCALE: i128 = 10_000;

    fn independent_plan_liquidation(
        snapshot: &PositionSnapshot,
        requested_repay_value: i128,
        now: u64,
        max_oracle_age_secs: u64,
        cooldown_secs: u64,
        est_gas_cost: i128,
    ) -> Result<LiquidationPlan, &'static str> {
        if requested_repay_value <= 0 {
            return Err("InvalidAmount");
        }

        let hf = if snapshot.debt_value <= 0 {
            i128::MAX
        } else if snapshot.collateral_value <= 0 {
            0
        } else {
            snapshot
                .collateral_value
                .checked_mul(snapshot.liquidation_threshold_bps)
                .ok_or("Overflow")?
                .checked_div(snapshot.debt_value)
                .ok_or("Overflow")?
        };

        if hf >= HEALTH_FACTOR_SCALE {
            return Err("PositionHealthy");
        }

        let cap = snapshot
            .debt_value
            .checked_mul(snapshot.close_factor_bps)
            .ok_or("Overflow")?
            .checked_div(BPS_SCALE)
            .ok_or("Overflow")?;

        let repay_value = requested_repay_value.min(cap);
        if repay_value <= 0 {
            return Err("InvalidAmount");
        }

        if now.saturating_sub(snapshot.oracle_timestamp) > max_oracle_age_secs {
            return Err("StaleOracle");
        }

        if now.saturating_sub(snapshot.last_liquidation_timestamp) < cooldown_secs {
            return Err("CooldownActive");
        }

        let bonus = repay_value
            .checked_mul(snapshot.liquidation_incentive_bps)
            .ok_or("Overflow")?
            .checked_div(BPS_SCALE)
            .ok_or("Overflow")?;
        let seize = repay_value.checked_add(bonus).ok_or("Overflow")?;

        if bonus <= est_gas_cost {
            return Err("Unprofitable");
        }

        Ok(LiquidationPlan {
            repay_value,
            seize_value: seize,
            bonus_value: bonus,
        })
    }

    pub fn validate_liquidation_plan(
        env: &Env,
        snapshot: &PositionSnapshot,
        requested_repay_value: i128,
        now: u64,
        max_oracle_age_secs: u64,
        cooldown_secs: u64,
        est_gas_cost: i128,
        primary_result: &Result<LiquidationPlan, crate::liquidation::LiquidationError>,
    ) -> bool {
        let twin_result =
            independent_plan_liquidation(snapshot, requested_repay_value, now, max_oracle_age_secs, cooldown_secs, est_gas_cost);

        match (primary_result, twin_result) {
            (Ok(primary), Ok(twin)) => {
                primary.repay_value == twin.repay_value
                    && primary.seize_value == twin.seize_value
                    && primary.bonus_value == twin.bonus_value
            }
            (Err(_), Err(_)) => true,
            _ => false,
        }
    }
}

#[cfg(all(test, feature = "liquidation_twin_test"))]
mod tests {
    use super::twin::*;
    use crate::liquidation::{plan_liquidation, LiquidationError, PositionSnapshot};
    use soroban_sdk::{testutils::Ledger, Env};

    fn snapshot() -> PositionSnapshot {
        PositionSnapshot {
            collateral_value: 1_000,
            debt_value: 1_000,
            liquidation_threshold_bps: 8_000,
            close_factor_bps: 5_000,
            liquidation_incentive_bps: 1_000,
            oracle_timestamp: 100,
            last_liquidation_timestamp: 0,
        }
    }

    #[test]
    fn twin_test_healthy_position() {
        let env = Env::default();
        let s = PositionSnapshot {
            collateral_value: 2_000,
            debt_value: 1_000,
            ..snapshot()
        };
        let result = plan_liquidation(&s, 100, 100, 60, 0, 0);
        assert!(validate_liquidation_plan(&env, &s, 100, 100, 60, 0, 0, &result));
    }

    #[test]
    fn twin_test_invalid_amount() {
        let env = Env::default();
        let s = snapshot();
        let result = plan_liquidation(&s, 0, 1_000_000, 60, 0, 0);
        assert!(validate_liquidation_plan(&env, &s, 0, 1_000_000, 60, 0, 0, &result));
    }

    #[test]
    fn twin_test_stale_oracle() {
        let env = Env::default();
        let s = snapshot();
        let result = plan_liquidation(&s, 100, 1_000, 60, 0, 0);
        assert!(validate_liquidation_plan(&env, &s, 100, 1_000, 60, 0, 0, &result));
    }

    #[test]
    fn twin_test_unprofitable() {
        let env = Env::default();
        let s = snapshot();
        let result = plan_liquidation(&s, 100, 150, 60, 0, 50);
        assert!(validate_liquidation_plan(&env, &s, 100, 150, 60, 0, 50, &result));
    }

    #[test]
    fn twin_test_happy_path() {
        let env = Env::default();
        let s = snapshot();
        let result = plan_liquidation(&s, 900, 150, 60, 0, 10);
        assert!(validate_liquidation_plan(&env, &s, 900, 150, 60, 0, 10, &result));
    }

    #[test]
    fn twin_test_cooldown_active() {
        let env = Env::default();
        let s = PositionSnapshot {
            last_liquidation_timestamp: 100,
            ..snapshot()
        };
        let result = plan_liquidation(&s, 100, 150, 60, 100, 10);
        assert!(validate_liquidation_plan(&env, &s, 100, 150, 60, 100, 10, &result));
    }
}
