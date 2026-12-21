#![no_std]
//! Collateral haircut restricted to allow-listed price sources (issue #1975).
//!
//! Collateral is valued at `price * amount * (10_000 - haircut_bps) / 10_000`.
//! Two inputs could inflate that value: a price from a source the protocol
//! never approved, or a haircut set below its floor. This crate accepts prices
//! only from sources on an admin-managed allow-list (the on-chain half of the
//! egress allow-list in `fuzz/collateral_haircut.ts`), rejects stale prices,
//! and keeps haircuts within `[min_haircut_bps, MAX_HAIRCUT_BPS]`.

pub const BPS_DENOMINATOR: u32 = 10_000;
/// A haircut of 100% would make the asset worthless as collateral; cap below it.
pub const MAX_HAIRCUT_BPS: u32 = 9_000;
pub const MAX_SOURCES: usize = 16;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HaircutError {
    UnauthorizedAdmin,
    SourceNotAllowed {
        source_id: u32,
    },
    AllowListFull,
    StalePrice {
        age_secs: u64,
        max_age_secs: u64,
    },
    PriceFromFuture,
    HaircutOutOfBounds {
        requested_bps: u32,
        min_bps: u32,
        max_bps: u32,
    },
    InvalidAmount,
    Overflow,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PriceReport {
    pub source_id: u32,
    /// Price in quote units per whole asset, scaled by `PRICE_SCALE`.
    pub price: i128,
    pub published_at_secs: u64,
}

/// Fixed-point scale for prices (7 decimals, Stellar convention).
pub const PRICE_SCALE: i128 = 10_000_000;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HaircutConfig {
    pub haircut_bps: u32,
    pub min_haircut_bps: u32,
    pub max_price_age_secs: u64,
    allowed_sources: [Option<u32>; MAX_SOURCES],
}

impl HaircutConfig {
    pub fn new(
        haircut_bps: u32,
        min_haircut_bps: u32,
        max_price_age_secs: u64,
    ) -> Result<Self, HaircutError> {
        if min_haircut_bps > MAX_HAIRCUT_BPS {
            return Err(HaircutError::HaircutOutOfBounds {
                requested_bps: min_haircut_bps,
                min_bps: 0,
                max_bps: MAX_HAIRCUT_BPS,
            });
        }
        check_haircut(haircut_bps, min_haircut_bps)?;
        Ok(Self {
            haircut_bps,
            min_haircut_bps,
            max_price_age_secs,
            allowed_sources: [None; MAX_SOURCES],
        })
    }

    pub fn is_allowed(&self, source_id: u32) -> bool {
        self.allowed_sources.contains(&Some(source_id))
    }

    pub fn allow_source(
        &mut self,
        caller_is_admin: bool,
        source_id: u32,
    ) -> Result<(), HaircutError> {
        if !caller_is_admin {
            return Err(HaircutError::UnauthorizedAdmin);
        }
        if self.is_allowed(source_id) {
            return Ok(());
        }
        let slot = self
            .allowed_sources
            .iter()
            .position(|s| s.is_none())
            .ok_or(HaircutError::AllowListFull)?;
        self.allowed_sources[slot] = Some(source_id);
        Ok(())
    }

    pub fn disallow_source(
        &mut self,
        caller_is_admin: bool,
        source_id: u32,
    ) -> Result<(), HaircutError> {
        if !caller_is_admin {
            return Err(HaircutError::UnauthorizedAdmin);
        }
        for slot in self.allowed_sources.iter_mut() {
            if *slot == Some(source_id) {
                *slot = None;
            }
        }
        Ok(())
    }

    pub fn set_haircut(
        &mut self,
        caller_is_admin: bool,
        haircut_bps: u32,
    ) -> Result<(), HaircutError> {
        if !caller_is_admin {
            return Err(HaircutError::UnauthorizedAdmin);
        }
        check_haircut(haircut_bps, self.min_haircut_bps)?;
        self.haircut_bps = haircut_bps;
        Ok(())
    }

    /// Collateral value after the haircut, floored (never rounds in the
    /// borrower's favour). Refuses prices from non-allow-listed or stale sources.
    pub fn haircut_value(
        &self,
        amount: i128,
        report: &PriceReport,
        now_secs: u64,
    ) -> Result<i128, HaircutError> {
        if !self.is_allowed(report.source_id) {
            return Err(HaircutError::SourceNotAllowed {
                source_id: report.source_id,
            });
        }
        if report.published_at_secs > now_secs {
            return Err(HaircutError::PriceFromFuture);
        }
        let age_secs = now_secs - report.published_at_secs;
        if age_secs > self.max_price_age_secs {
            return Err(HaircutError::StalePrice {
                age_secs,
                max_age_secs: self.max_price_age_secs,
            });
        }
        if amount < 0 || report.price <= 0 {
            return Err(HaircutError::InvalidAmount);
        }
        let gross = amount
            .checked_mul(report.price)
            .ok_or(HaircutError::Overflow)?
            / PRICE_SCALE;
        let kept = (BPS_DENOMINATOR - self.haircut_bps) as i128;
        Ok(gross.checked_mul(kept).ok_or(HaircutError::Overflow)? / BPS_DENOMINATOR as i128)
    }
}

fn check_haircut(haircut_bps: u32, min_bps: u32) -> Result<(), HaircutError> {
    if haircut_bps < min_bps || haircut_bps > MAX_HAIRCUT_BPS {
        return Err(HaircutError::HaircutOutOfBounds {
            requested_bps: haircut_bps,
            min_bps,
            max_bps: MAX_HAIRCUT_BPS,
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg() -> HaircutConfig {
        let mut c = HaircutConfig::new(2_000, 1_000, 300).unwrap();
        c.allow_source(true, 7).unwrap();
        c
    }

    fn price(source_id: u32, at: u64) -> PriceReport {
        PriceReport {
            source_id,
            price: 2 * PRICE_SCALE,
            published_at_secs: at,
        }
    }

    #[test]
    fn haircut_applies_to_allow_listed_fresh_price() {
        // 100 units * 2.0 = 200, minus 20% = 160
        assert_eq!(cfg().haircut_value(100, &price(7, 1_000), 1_100), Ok(160));
    }

    #[test]
    fn floors_in_protocol_favour() {
        assert_eq!(cfg().haircut_value(1, &price(7, 1_000), 1_000), Ok(1));
        let c = HaircutConfig {
            haircut_bps: 3_333,
            ..cfg()
        };
        assert_eq!(c.haircut_value(3, &price(7, 1_000), 1_000), Ok(4)); // 6 * 0.6667 = 4.0002 -> 4
    }

    #[test]
    fn refuses_sources_not_on_the_allow_list() {
        let mut c = cfg();
        assert_eq!(
            c.haircut_value(100, &price(8, 1_000), 1_000),
            Err(HaircutError::SourceNotAllowed { source_id: 8 })
        );
        assert_eq!(
            c.allow_source(false, 8),
            Err(HaircutError::UnauthorizedAdmin)
        );
        c.disallow_source(true, 7).unwrap();
        assert_eq!(
            c.haircut_value(100, &price(7, 1_000), 1_000),
            Err(HaircutError::SourceNotAllowed { source_id: 7 })
        );
    }

    #[test]
    fn allow_list_is_bounded_and_idempotent() {
        let mut c = HaircutConfig::new(2_000, 1_000, 300).unwrap();
        for id in 0..MAX_SOURCES as u32 {
            c.allow_source(true, id).unwrap();
        }
        assert_eq!(c.allow_source(true, 3), Ok(()));
        assert_eq!(c.allow_source(true, 999), Err(HaircutError::AllowListFull));
    }

    #[test]
    fn refuses_stale_future_and_invalid_prices() {
        let c = cfg();
        assert_eq!(
            c.haircut_value(100, &price(7, 1_000), 1_301),
            Err(HaircutError::StalePrice {
                age_secs: 301,
                max_age_secs: 300
            })
        );
        assert_eq!(
            c.haircut_value(100, &price(7, 2_000), 1_000),
            Err(HaircutError::PriceFromFuture)
        );
        assert_eq!(
            c.haircut_value(-1, &price(7, 1_000), 1_000),
            Err(HaircutError::InvalidAmount)
        );
        let zero = PriceReport {
            price: 0,
            ..price(7, 1_000)
        };
        assert_eq!(
            c.haircut_value(1, &zero, 1_000),
            Err(HaircutError::InvalidAmount)
        );
        assert_eq!(
            c.haircut_value(i128::MAX, &price(7, 1_000), 1_000),
            Err(HaircutError::Overflow)
        );
    }

    #[test]
    fn haircut_bounds_and_admin() {
        let mut c = cfg();
        assert_eq!(
            c.set_haircut(false, 3_000),
            Err(HaircutError::UnauthorizedAdmin)
        );
        assert!(matches!(
            c.set_haircut(true, 999),
            Err(HaircutError::HaircutOutOfBounds { .. })
        ));
        assert!(matches!(
            c.set_haircut(true, 9_001),
            Err(HaircutError::HaircutOutOfBounds { .. })
        ));
        assert_eq!(c.set_haircut(true, 3_000), Ok(()));
        assert!(HaircutConfig::new(500, 1_000, 300).is_err());
        assert!(HaircutConfig::new(9_500, 9_500, 300).is_err());
    }
}
