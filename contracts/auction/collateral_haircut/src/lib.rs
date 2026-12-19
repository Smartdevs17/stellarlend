#![no_std]
//! Bounded collateral haircut valuation for StellarLend auctions (issue #1990).
//!
//! Architecture Decision Records:
//! - `docs/adr/0001-record-architecture-decisions.md`
//! - `docs/adr/0002-auction-collateral-haircut.md`
//!
//! Auction collateral is valued at:
//! `floor(floor(amount * price / PRICE_SCALE) * (10_000 - effective_haircut_bps) / 10_000)`
//!
//! Invariants enforced on every valuation:
//! - `min_haircut_bps <= effective_haircut_bps <= MAX_HAIRCUT_BPS (9_000)`
//! - `volatility_surcharge_bps <= max_volatility_surcharge_bps`
//! - `published_at_secs <= now_secs` and `now_secs - published_at_secs <= max_price_age_secs`
//! - `amount >= 0` and `price > 0`
//! - Floor rounding always favours the protocol.

pub const BPS_DENOMINATOR: i128 = 10_000;
pub const MAX_HAIRCUT_BPS: u32 = 9_000;
/// Fixed-point scale for prices (7 decimals, Stellar convention).
pub const PRICE_SCALE: i128 = 10_000_000;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AuctionHaircutError {
    InvalidConfig,
    HaircutOutOfBounds {
        requested_bps: u32,
        min_bps: u32,
        max_bps: u32,
    },
    SurchargeExceedsLimit {
        surcharge_bps: u32,
        max_surcharge_bps: u32,
    },
    StalePrice {
        age_secs: u64,
        max_age_secs: u64,
    },
    PriceFromFuture,
    InvalidAmount,
    InvalidPrice,
    Overflow,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct AuctionHaircutPolicy {
    pub min_haircut_bps: u32,
    pub base_haircut_bps: u32,
    pub max_volatility_surcharge_bps: u32,
    pub max_price_age_secs: u64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct AuctionValuation {
    pub gross_value: i128,
    pub haircut_value: i128,
    pub discount_amount: i128,
    pub effective_haircut_bps: u32,
}

impl AuctionHaircutPolicy {
    /// Construct and validate an auction haircut policy.
    pub const fn new(
        min_haircut_bps: u32,
        base_haircut_bps: u32,
        max_volatility_surcharge_bps: u32,
        max_price_age_secs: u64,
    ) -> Result<Self, AuctionHaircutError> {
        if min_haircut_bps > MAX_HAIRCUT_BPS {
            return Err(AuctionHaircutError::HaircutOutOfBounds {
                requested_bps: min_haircut_bps,
                min_bps: 0,
                max_bps: MAX_HAIRCUT_BPS,
            });
        }
        if base_haircut_bps < min_haircut_bps || base_haircut_bps > MAX_HAIRCUT_BPS {
            return Err(AuctionHaircutError::HaircutOutOfBounds {
                requested_bps: base_haircut_bps,
                min_bps: min_haircut_bps,
                max_bps: MAX_HAIRCUT_BPS,
            });
        }
        if max_volatility_surcharge_bps > MAX_HAIRCUT_BPS || max_price_age_secs == 0 {
            return Err(AuctionHaircutError::InvalidConfig);
        }
        Ok(Self {
            min_haircut_bps,
            base_haircut_bps,
            max_volatility_surcharge_bps,
            max_price_age_secs,
        })
    }

    /// Compute the effective haircut in basis points, clamping `base + surcharge`
    /// at `MAX_HAIRCUT_BPS` while rejecting surcharges above the policy limit.
    pub const fn effective_haircut_bps(
        &self,
        volatility_surcharge_bps: u32,
    ) -> Result<u32, AuctionHaircutError> {
        if volatility_surcharge_bps > self.max_volatility_surcharge_bps {
            return Err(AuctionHaircutError::SurchargeExceedsLimit {
                surcharge_bps: volatility_surcharge_bps,
                max_surcharge_bps: self.max_volatility_surcharge_bps,
            });
        }
        let sum = self
            .base_haircut_bps
            .saturating_add(volatility_surcharge_bps);
        if sum > MAX_HAIRCUT_BPS {
            Ok(MAX_HAIRCUT_BPS)
        } else {
            Ok(sum)
        }
    }

    /// Value collateral for an auction after checking price freshness and bounds.
    pub fn evaluate(
        &self,
        amount: i128,
        price: i128,
        published_at_secs: u64,
        now_secs: u64,
        volatility_surcharge_bps: u32,
    ) -> Result<AuctionValuation, AuctionHaircutError> {
        if amount < 0 {
            return Err(AuctionHaircutError::InvalidAmount);
        }
        if price <= 0 {
            return Err(AuctionHaircutError::InvalidPrice);
        }
        if published_at_secs > now_secs {
            return Err(AuctionHaircutError::PriceFromFuture);
        }
        let age_secs = now_secs - published_at_secs;
        if age_secs > self.max_price_age_secs {
            return Err(AuctionHaircutError::StalePrice {
                age_secs,
                max_age_secs: self.max_price_age_secs,
            });
        }

        let effective_haircut_bps = self.effective_haircut_bps(volatility_surcharge_bps)?;
        let gross_value = amount
            .checked_mul(price)
            .ok_or(AuctionHaircutError::Overflow)?
            / PRICE_SCALE;
        let retain_bps = BPS_DENOMINATOR - i128::from(effective_haircut_bps);
        let haircut_value = gross_value
            .checked_mul(retain_bps)
            .ok_or(AuctionHaircutError::Overflow)?
            / BPS_DENOMINATOR;
        let discount_amount = gross_value - haircut_value;

        Ok(AuctionValuation {
            gross_value,
            haircut_value,
            discount_amount,
            effective_haircut_bps,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn policy() -> AuctionHaircutPolicy {
        AuctionHaircutPolicy::new(500, 1_500, 2_500, 300).unwrap()
    }

    #[test]
    fn evaluates_happy_path_and_floors_in_protocol_favour() {
        let p = policy();
        let v = p.evaluate(100, 2 * PRICE_SCALE, 1_000, 1_100, 500).unwrap();
        assert_eq!(v.effective_haircut_bps, 2_000);
        assert_eq!(v.gross_value, 200);
        assert_eq!(v.haircut_value, 160);
        assert_eq!(v.discount_amount, 40);

        // Floor rounding: gross = 6, retain = 6667 bps -> floor(6 * 6667 / 10000) = 4.
        let p_floor = AuctionHaircutPolicy::new(500, 3_333, 0, 300).unwrap();
        let v_floor = p_floor
            .evaluate(3, 2 * PRICE_SCALE, 1_000, 1_300, 0)
            .unwrap();
        assert_eq!(v_floor.haircut_value, 4);
    }

    #[test]
    fn clamps_surcharge_at_max_haircut_bps_and_rejects_excess_surcharge() {
        let p = AuctionHaircutPolicy::new(500, 8_000, 2_000, 300).unwrap();
        let clamped = p.evaluate(100, PRICE_SCALE, 100, 100, 2_000).unwrap();
        assert_eq!(clamped.effective_haircut_bps, MAX_HAIRCUT_BPS);
        assert_eq!(clamped.haircut_value, 10);

        assert_eq!(
            p.evaluate(100, PRICE_SCALE, 100, 100, 2_001),
            Err(AuctionHaircutError::SurchargeExceedsLimit {
                surcharge_bps: 2_001,
                max_surcharge_bps: 2_000,
            })
        );
    }

    #[test]
    fn enforces_policy_bounds_and_freshness() {
        assert_eq!(
            AuctionHaircutPolicy::new(MAX_HAIRCUT_BPS + 1, MAX_HAIRCUT_BPS + 1, 0, 60),
            Err(AuctionHaircutError::HaircutOutOfBounds {
                requested_bps: MAX_HAIRCUT_BPS + 1,
                min_bps: 0,
                max_bps: MAX_HAIRCUT_BPS,
            })
        );
        assert_eq!(
            AuctionHaircutPolicy::new(1_000, 500, 0, 60),
            Err(AuctionHaircutError::HaircutOutOfBounds {
                requested_bps: 500,
                min_bps: 1_000,
                max_bps: MAX_HAIRCUT_BPS,
            })
        );
        assert_eq!(
            AuctionHaircutPolicy::new(500, 1_000, 0, 0),
            Err(AuctionHaircutError::InvalidConfig)
        );

        let p = policy();
        assert_eq!(
            p.evaluate(10, PRICE_SCALE, 1_001, 1_000, 0),
            Err(AuctionHaircutError::PriceFromFuture)
        );
        assert_eq!(
            p.evaluate(10, PRICE_SCALE, 1_000, 1_301, 0),
            Err(AuctionHaircutError::StalePrice {
                age_secs: 301,
                max_age_secs: 300,
            })
        );
    }

    #[test]
    fn rejects_invalid_amounts_prices_and_overflow() {
        let p = policy();
        assert_eq!(
            p.evaluate(-1, PRICE_SCALE, 100, 100, 0),
            Err(AuctionHaircutError::InvalidAmount)
        );
        assert_eq!(
            p.evaluate(10, 0, 100, 100, 0),
            Err(AuctionHaircutError::InvalidPrice)
        );
        assert_eq!(
            p.evaluate(i128::MAX, PRICE_SCALE, 100, 100, 0),
            Err(AuctionHaircutError::Overflow)
        );
    }
}
