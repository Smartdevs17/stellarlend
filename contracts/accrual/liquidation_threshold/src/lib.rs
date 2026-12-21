#![no_std]
//! Liquidation threshold guardrails with abuse-report intake (issue #1973).
//!
//! The liquidation threshold decides when a position may be seized, so a
//! careless or hostile admin update is a direct path to unfair liquidations.
//! This crate restricts updates (admin only, hard bounds, a floor above the
//! collateral factor, bounded steps, a cooldown) and lets users report abuse:
//! once enough distinct reporters have open reports, the threshold is frozen
//! against *lowering* (the direction that harms borrowers) until an admin
//! resolves the reports.

/// Basis-points denominator (100% = 10_000 bps).
pub const BPS_DENOMINATOR: u32 = 10_000;
/// Highest threshold ever accepted (95%): leaves room for the liquidation bonus.
pub const MAX_THRESHOLD_BPS: u32 = 9_500;
/// Minimum gap between collateral factor and threshold, so a fresh max-borrow
/// position is never immediately liquidatable.
pub const MIN_SAFETY_MARGIN_BPS: u32 = 200;
/// Maximum number of open abuse reports tracked; further reports are refused
/// instead of growing storage without bound.
pub const MAX_OPEN_REPORTS: usize = 32;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ThresholdError {
    UnauthorizedAdmin,
    /// Threshold outside `(collateral_factor + margin) ..= MAX_THRESHOLD_BPS`.
    OutOfBounds {
        requested_bps: u32,
        min_bps: u32,
        max_bps: u32,
    },
    StepTooLarge {
        current_bps: u32,
        requested_bps: u32,
        max_step_bps: u32,
    },
    CooldownNotElapsed {
        remaining_secs: u64,
    },
    /// Lowering is frozen while abuse reports are open.
    FrozenByReports {
        open_reports: u32,
    },
    NegativeAmount,
    Overflow,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ReportError {
    /// The same reporter already has an open report.
    DuplicateReporter,
    /// The reporter filed a report less than `report_cooldown_secs` ago.
    ReporterRateLimited {
        remaining_secs: u64,
    },
    /// `MAX_OPEN_REPORTS` reached.
    IntakeFull,
    /// Reason code outside the accepted range.
    InvalidReason,
    UnauthorizedAdmin,
    UnknownReport,
}

/// Why a report was filed. Codes are fixed so off-chain intake can map them.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ReportReason {
    UnexpectedLiquidation = 1,
    SuspiciousThresholdChange = 2,
    OracleManipulation = 3,
}

impl ReportReason {
    pub fn from_code(code: u32) -> Result<Self, ReportError> {
        match code {
            1 => Ok(Self::UnexpectedLiquidation),
            2 => Ok(Self::SuspiciousThresholdChange),
            3 => Ok(Self::OracleManipulation),
            _ => Err(ReportError::InvalidReason),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct AbuseReport {
    pub id: u32,
    /// Opaque reporter id (e.g. hash of the reporter address).
    pub reporter: [u8; 32],
    pub reason: ReportReason,
    pub filed_at_secs: u64,
}

/// Admin-governed threshold plus the abuse-report intake that can freeze it.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LiquidationThreshold {
    pub threshold_bps: u32,
    pub collateral_factor_bps: u32,
    pub max_step_bps: u32,
    pub min_update_interval_secs: u64,
    pub last_updated_secs: u64,
    /// Distinct open reports needed to freeze lowering (0 disables freezing).
    pub freeze_quorum: u32,
    pub report_cooldown_secs: u64,
    reports: [Option<AbuseReport>; MAX_OPEN_REPORTS],
    last_report_by: [Option<([u8; 32], u64)>; MAX_OPEN_REPORTS],
    next_report_id: u32,
}

/// What an update or report did, for the caller to emit as an event/metric.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ThresholdEvent {
    Updated {
        from_bps: u32,
        to_bps: u32,
    },
    ReportFiled {
        id: u32,
        open_reports: u32,
        frozen: bool,
    },
    ReportResolved {
        id: u32,
        open_reports: u32,
        frozen: bool,
    },
}

impl LiquidationThreshold {
    pub fn new(
        threshold_bps: u32,
        collateral_factor_bps: u32,
        max_step_bps: u32,
        min_update_interval_secs: u64,
        now_secs: u64,
        freeze_quorum: u32,
        report_cooldown_secs: u64,
    ) -> Result<Self, ThresholdError> {
        check_bounds(threshold_bps, collateral_factor_bps)?;
        Ok(Self {
            threshold_bps,
            collateral_factor_bps,
            max_step_bps,
            min_update_interval_secs,
            last_updated_secs: now_secs,
            freeze_quorum,
            report_cooldown_secs,
            reports: [None; MAX_OPEN_REPORTS],
            last_report_by: [None; MAX_OPEN_REPORTS],
            next_report_id: 1,
        })
    }

    pub fn open_reports(&self) -> u32 {
        self.reports.iter().filter(|r| r.is_some()).count() as u32
    }

    /// Lowering is frozen once `freeze_quorum` distinct reporters have open reports.
    pub fn is_frozen(&self) -> bool {
        self.freeze_quorum > 0 && self.open_reports() >= self.freeze_quorum
    }

    /// Admin update. Raising (safer for borrowers) is allowed while frozen;
    /// lowering is not.
    pub fn update(
        &mut self,
        caller_is_admin: bool,
        new_bps: u32,
        now_secs: u64,
    ) -> Result<ThresholdEvent, ThresholdError> {
        if !caller_is_admin {
            return Err(ThresholdError::UnauthorizedAdmin);
        }
        check_bounds(new_bps, self.collateral_factor_bps)?;
        let elapsed = now_secs.saturating_sub(self.last_updated_secs);
        if elapsed < self.min_update_interval_secs {
            return Err(ThresholdError::CooldownNotElapsed {
                remaining_secs: self.min_update_interval_secs - elapsed,
            });
        }
        let delta = new_bps.abs_diff(self.threshold_bps);
        if self.max_step_bps > 0 && delta > self.max_step_bps {
            return Err(ThresholdError::StepTooLarge {
                current_bps: self.threshold_bps,
                requested_bps: new_bps,
                max_step_bps: self.max_step_bps,
            });
        }
        if new_bps < self.threshold_bps && self.is_frozen() {
            return Err(ThresholdError::FrozenByReports {
                open_reports: self.open_reports(),
            });
        }
        let from_bps = self.threshold_bps;
        self.threshold_bps = new_bps;
        self.last_updated_secs = now_secs;
        Ok(ThresholdEvent::Updated {
            from_bps,
            to_bps: new_bps,
        })
    }

    /// File an abuse report. Anyone may report, but each reporter may hold one
    /// open report and must wait `report_cooldown_secs` between reports, so a
    /// single actor cannot freeze the threshold alone.
    pub fn file_report(
        &mut self,
        reporter: [u8; 32],
        reason_code: u32,
        now_secs: u64,
    ) -> Result<ThresholdEvent, ReportError> {
        let reason = ReportReason::from_code(reason_code)?;
        if self
            .reports
            .iter()
            .flatten()
            .any(|r| r.reporter == reporter)
        {
            return Err(ReportError::DuplicateReporter);
        }
        if let Some((_, at)) = self
            .last_report_by
            .iter()
            .flatten()
            .find(|(who, _)| *who == reporter)
        {
            let elapsed = now_secs.saturating_sub(*at);
            if elapsed < self.report_cooldown_secs {
                return Err(ReportError::ReporterRateLimited {
                    remaining_secs: self.report_cooldown_secs - elapsed,
                });
            }
        }
        let slot = self
            .reports
            .iter()
            .position(|r| r.is_none())
            .ok_or(ReportError::IntakeFull)?;
        let id = self.next_report_id;
        self.next_report_id = self.next_report_id.wrapping_add(1).max(1);
        self.reports[slot] = Some(AbuseReport {
            id,
            reporter,
            reason,
            filed_at_secs: now_secs,
        });
        self.remember_reporter(reporter, now_secs);
        Ok(ThresholdEvent::ReportFiled {
            id,
            open_reports: self.open_reports(),
            frozen: self.is_frozen(),
        })
    }

    /// Admin closes a report after review; freezing lifts once open reports
    /// drop below quorum.
    pub fn resolve_report(
        &mut self,
        caller_is_admin: bool,
        id: u32,
    ) -> Result<ThresholdEvent, ReportError> {
        if !caller_is_admin {
            return Err(ReportError::UnauthorizedAdmin);
        }
        let slot = self
            .reports
            .iter()
            .position(|r| matches!(r, Some(rep) if rep.id == id))
            .ok_or(ReportError::UnknownReport)?;
        self.reports[slot] = None;
        Ok(ThresholdEvent::ReportResolved {
            id,
            open_reports: self.open_reports(),
            frozen: self.is_frozen(),
        })
    }

    /// `collateral_value * threshold / 10_000 < debt` means liquidatable.
    pub fn is_liquidatable(
        &self,
        collateral_value: i128,
        debt: i128,
    ) -> Result<bool, ThresholdError> {
        if collateral_value < 0 || debt < 0 {
            return Err(ThresholdError::NegativeAmount);
        }
        let limit = collateral_value
            .checked_mul(self.threshold_bps as i128)
            .ok_or(ThresholdError::Overflow)?
            / BPS_DENOMINATOR as i128;
        Ok(debt > limit)
    }

    fn remember_reporter(&mut self, reporter: [u8; 32], now_secs: u64) {
        if let Some(entry) = self
            .last_report_by
            .iter_mut()
            .flatten()
            .find(|(who, _)| *who == reporter)
        {
            entry.1 = now_secs;
            return;
        }
        // Reuse an empty slot, else evict the oldest entry.
        let slot = self
            .last_report_by
            .iter()
            .position(|e| e.is_none())
            .unwrap_or_else(|| {
                let mut oldest = 0;
                for (i, e) in self.last_report_by.iter().enumerate() {
                    if let (Some((_, at)), Some((_, best))) = (e, self.last_report_by[oldest]) {
                        if *at < best {
                            oldest = i;
                        }
                    }
                }
                oldest
            });
        self.last_report_by[slot] = Some((reporter, now_secs));
    }
}

fn check_bounds(threshold_bps: u32, collateral_factor_bps: u32) -> Result<(), ThresholdError> {
    let min_bps = collateral_factor_bps.saturating_add(MIN_SAFETY_MARGIN_BPS);
    if threshold_bps < min_bps || threshold_bps > MAX_THRESHOLD_BPS {
        return Err(ThresholdError::OutOfBounds {
            requested_bps: threshold_bps,
            min_bps,
            max_bps: MAX_THRESHOLD_BPS,
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn who(n: u8) -> [u8; 32] {
        [n; 32]
    }

    fn base() -> LiquidationThreshold {
        LiquidationThreshold::new(8_000, 7_500, 500, 3_600, 1_000, 3, 86_400).unwrap()
    }

    #[test]
    fn rejects_bounds_at_construction() {
        assert!(matches!(
            LiquidationThreshold::new(7_600, 7_500, 0, 0, 0, 0, 0),
            Err(ThresholdError::OutOfBounds { .. })
        ));
        assert!(matches!(
            LiquidationThreshold::new(9_600, 7_500, 0, 0, 0, 0, 0),
            Err(ThresholdError::OutOfBounds { .. })
        ));
        assert!(LiquidationThreshold::new(7_700, 7_500, 0, 0, 0, 0, 0).is_ok());
    }

    #[test]
    fn admin_update_happy_path() {
        let mut t = base();
        assert_eq!(
            t.update(true, 8_300, 5_000),
            Ok(ThresholdEvent::Updated {
                from_bps: 8_000,
                to_bps: 8_300
            })
        );
        assert_eq!(t.threshold_bps, 8_300);
    }

    #[test]
    fn update_guardrails() {
        let mut t = base();
        assert_eq!(
            t.update(false, 8_100, 5_000),
            Err(ThresholdError::UnauthorizedAdmin)
        );
        assert!(matches!(
            t.update(true, 8_100, 2_000),
            Err(ThresholdError::CooldownNotElapsed {
                remaining_secs: 2_600
            })
        ));
        assert!(matches!(
            t.update(true, 8_600, 5_000),
            Err(ThresholdError::StepTooLarge { .. })
        ));
        assert!(matches!(
            t.update(true, 7_600, 5_000),
            Err(ThresholdError::OutOfBounds { .. })
        ));
        assert_eq!(t.threshold_bps, 8_000);
    }

    #[test]
    fn quorum_of_reports_freezes_lowering_but_not_raising() {
        let mut t = base();
        t.file_report(who(1), 1, 10).unwrap();
        t.file_report(who(2), 2, 10).unwrap();
        assert!(!t.is_frozen());
        assert_eq!(
            t.file_report(who(3), 3, 10),
            Ok(ThresholdEvent::ReportFiled {
                id: 3,
                open_reports: 3,
                frozen: true
            })
        );
        assert_eq!(
            t.update(true, 7_800, 5_000),
            Err(ThresholdError::FrozenByReports { open_reports: 3 })
        );
        assert!(t.update(true, 8_200, 5_000).is_ok());
    }

    #[test]
    fn resolving_reports_lifts_the_freeze() {
        let mut t = base();
        for n in 1..=3 {
            t.file_report(who(n), 1, 10).unwrap();
        }
        assert_eq!(
            t.resolve_report(false, 1),
            Err(ReportError::UnauthorizedAdmin)
        );
        assert_eq!(
            t.resolve_report(true, 1),
            Ok(ThresholdEvent::ReportResolved {
                id: 1,
                open_reports: 2,
                frozen: false
            })
        );
        assert_eq!(t.resolve_report(true, 1), Err(ReportError::UnknownReport));
        assert!(t.update(true, 7_800, 5_000).is_ok());
    }

    #[test]
    fn one_reporter_cannot_reach_quorum_alone() {
        let mut t = base();
        t.file_report(who(1), 1, 10).unwrap();
        assert_eq!(
            t.file_report(who(1), 2, 20),
            Err(ReportError::DuplicateReporter)
        );
        t.resolve_report(true, 1).unwrap();
        assert_eq!(
            t.file_report(who(1), 2, 30),
            Err(ReportError::ReporterRateLimited {
                remaining_secs: 86_380
            })
        );
        assert!(t.file_report(who(1), 2, 10 + 86_400).is_ok());
    }

    #[test]
    fn hostile_report_input_is_refused() {
        let mut t = base();
        assert_eq!(
            t.file_report(who(1), 0, 10),
            Err(ReportError::InvalidReason)
        );
        assert_eq!(
            t.file_report(who(1), 99, 10),
            Err(ReportError::InvalidReason)
        );
        let mut t = LiquidationThreshold::new(8_000, 7_500, 0, 0, 0, 0, 0).unwrap();
        for n in 0..MAX_OPEN_REPORTS as u8 {
            t.file_report(who(n), 1, 0).unwrap();
        }
        assert_eq!(t.file_report(who(200), 1, 0), Err(ReportError::IntakeFull));
        // freeze_quorum = 0 disables freezing entirely
        assert!(!t.is_frozen());
    }

    #[test]
    fn liquidation_check() {
        let t = base();
        assert_eq!(t.is_liquidatable(10_000, 8_000), Ok(false));
        assert_eq!(t.is_liquidatable(10_000, 8_001), Ok(true));
        assert_eq!(
            t.is_liquidatable(-1, 0),
            Err(ThresholdError::NegativeAmount)
        );
        assert_eq!(
            t.is_liquidatable(i128::MAX, 0),
            Err(ThresholdError::Overflow)
        );
    }
}
