#![no_std]
//! Rate-limited health factor with abuse-report intake (issue #1977).
//!
//! The health factor decides when a position can be liquidated, and auctions
//! read it constantly. Left unmetered it is a free oracle for probing and
//! sniping positions. This crate meters every query per caller (fixed window),
//! and lets users report abusive callers: once enough *distinct* reporters have
//! open reports against the same caller, that caller is throttled to a much
//! smaller allowance (never fully blocked) until an admin resolves the reports.
//!
//! Every call is counted *before* its inputs are validated, so a caller cannot
//! dodge the limit by sending malformed requests.

/// Basis-points denominator (health factor 1.0 = 10_000 bps).
pub const BPS_DENOMINATOR: u128 = 10_000;
/// Highest `max_calls_per_window` an admin may configure.
pub const MAX_CALLS_CEILING: u32 = 1_000;
/// Longest rate-limit window an admin may configure (one day).
pub const MAX_WINDOW_SECS: u64 = 86_400;
/// Callers tracked at once. When full, the caller with the oldest window is
/// evicted, so memory stays bounded however many identities probe the limiter.
pub const MAX_TRACKED_CALLERS: usize = 64;
/// Open abuse reports tracked; further reports are refused instead of growing
/// storage without bound.
pub const MAX_OPEN_REPORTS: usize = 32;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum LimiterError {
    UnauthorizedAdmin,
    /// The caller used its allowance for the current window.
    RateLimited {
        retry_after_secs: u64,
    },
    /// Configuration outside the hard bounds (see the `MAX_*` constants).
    InvalidConfig,
    /// Liquidation threshold must be in `1..=10_000` bps.
    InvalidThreshold,
    NegativeAmount,
    Overflow,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ReportError {
    UnauthorizedAdmin,
    /// Reason code outside the accepted range.
    InvalidReason,
    /// A caller may not report itself.
    SelfReport,
    /// The reporter already has an open report.
    DuplicateReporter,
    /// The reporter filed a report less than `report_cooldown_secs` ago.
    ReporterRateLimited {
        remaining_secs: u64,
    },
    /// `MAX_OPEN_REPORTS` reached.
    IntakeFull,
    UnknownReport,
}

/// Why a report was filed. Codes are fixed so off-chain intake can map them.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ReportReason {
    ExcessivePolling = 1,
    LiquidationSniping = 2,
    OracleProbing = 3,
}

impl ReportReason {
    pub fn from_code(code: u32) -> Result<Self, ReportError> {
        match code {
            1 => Ok(Self::ExcessivePolling),
            2 => Ok(Self::LiquidationSniping),
            3 => Ok(Self::OracleProbing),
            _ => Err(ReportError::InvalidReason),
        }
    }
}

/// Result of a health factor computation.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HealthFactor {
    /// No debt: the position cannot be liquidated.
    NoDebt,
    /// Health factor in bps, rounded down; `10_000` is 1.0.
    Bps(u128),
}

impl HealthFactor {
    /// Below 1.0 the position is liquidatable.
    pub fn is_liquidatable(&self) -> bool {
        matches!(self, Self::Bps(v) if *v < BPS_DENOMINATOR)
    }
}

/// `collateral * threshold / debt`, in bps, with checked integer math.
pub fn compute_health_factor(
    collateral_value: i128,
    debt: i128,
    threshold_bps: u32,
) -> Result<HealthFactor, LimiterError> {
    if collateral_value < 0 || debt < 0 {
        return Err(LimiterError::NegativeAmount);
    }
    if threshold_bps == 0 || threshold_bps as u128 > BPS_DENOMINATOR {
        return Err(LimiterError::InvalidThreshold);
    }
    if debt == 0 {
        return Ok(HealthFactor::NoDebt);
    }
    let scaled = (collateral_value as u128)
        .checked_mul(threshold_bps as u128)
        .ok_or(LimiterError::Overflow)?;
    Ok(HealthFactor::Bps(scaled / debt as u128))
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct LimiterConfig {
    /// Calls allowed per caller per window.
    pub max_calls_per_window: u32,
    pub window_secs: u64,
    /// Allowance for a throttled caller. At least 1: reports slow a caller
    /// down, they never lock it out.
    pub throttled_max_calls: u32,
    /// Distinct reporters needed to throttle a caller (0 disables throttling).
    pub report_quorum: u32,
    pub report_cooldown_secs: u64,
}

impl LimiterConfig {
    pub fn validate(&self) -> Result<(), LimiterError> {
        let ok = (1..=MAX_CALLS_CEILING).contains(&self.max_calls_per_window)
            && (1..=self.max_calls_per_window).contains(&self.throttled_max_calls)
            && (1..=MAX_WINDOW_SECS).contains(&self.window_secs)
            && self.report_quorum as usize <= MAX_OPEN_REPORTS;
        if ok {
            Ok(())
        } else {
            Err(LimiterError::InvalidConfig)
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct AbuseReport {
    pub id: u32,
    /// Opaque reporter id (e.g. hash of the reporter address).
    pub reporter: [u8; 32],
    /// Opaque id of the caller being reported.
    pub subject: [u8; 32],
    pub reason: ReportReason,
    pub filed_at_secs: u64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct CallerWindow {
    caller: [u8; 32],
    window_start_secs: u64,
    calls: u32,
}

/// What a call did, for the host contract to publish as an event/metric.
/// Rejections are returned as errors; hosts should emit those too.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum LimiterEvent {
    Allowed {
        remaining: u32,
        throttled: bool,
    },
    ReportFiled {
        id: u32,
        open_against_subject: u32,
        throttled: bool,
    },
    ReportResolved {
        id: u32,
        open_against_subject: u32,
        throttled: bool,
    },
    LimitsUpdated {
        max_calls_per_window: u32,
        window_secs: u64,
        throttled_max_calls: u32,
    },
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HealthFactorLimiter {
    config: LimiterConfig,
    callers: [Option<CallerWindow>; MAX_TRACKED_CALLERS],
    reports: [Option<AbuseReport>; MAX_OPEN_REPORTS],
    last_report_by: [Option<([u8; 32], u64)>; MAX_OPEN_REPORTS],
    next_report_id: u32,
}

impl HealthFactorLimiter {
    pub fn new(config: LimiterConfig) -> Result<Self, LimiterError> {
        config.validate()?;
        Ok(Self {
            config,
            callers: [None; MAX_TRACKED_CALLERS],
            reports: [None; MAX_OPEN_REPORTS],
            last_report_by: [None; MAX_OPEN_REPORTS],
            next_report_id: 1,
        })
    }

    pub fn config(&self) -> LimiterConfig {
        self.config
    }

    pub fn open_reports(&self) -> u32 {
        self.reports.iter().flatten().count() as u32
    }

    pub fn open_reports_against(&self, subject: &[u8; 32]) -> u32 {
        self.reports
            .iter()
            .flatten()
            .filter(|r| r.subject == *subject)
            .count() as u32
    }

    pub fn tracked_callers(&self) -> usize {
        self.callers.iter().flatten().count()
    }

    /// A caller is throttled once `report_quorum` distinct reporters (each
    /// holds at most one open report) have open reports against it.
    pub fn is_throttled(&self, subject: &[u8; 32]) -> bool {
        self.config.report_quorum > 0
            && self.open_reports_against(subject) >= self.config.report_quorum
    }

    /// Count one call against `caller`'s window, or refuse it.
    pub fn check_and_record(
        &mut self,
        caller: [u8; 32],
        now_secs: u64,
    ) -> Result<LimiterEvent, LimiterError> {
        let throttled = self.is_throttled(&caller);
        let limit = if throttled {
            self.config.throttled_max_calls
        } else {
            self.config.max_calls_per_window
        };
        let window_secs = self.config.window_secs;

        let idx = match self
            .callers
            .iter()
            .position(|e| matches!(e, Some(w) if w.caller == caller))
        {
            Some(i) => i,
            None => {
                let i = self.free_or_oldest_caller_slot();
                self.callers[i] = Some(CallerWindow {
                    caller,
                    window_start_secs: now_secs,
                    calls: 0,
                });
                i
            }
        };
        let window = self.callers[idx].get_or_insert(CallerWindow {
            caller,
            window_start_secs: now_secs,
            calls: 0,
        });

        if now_secs.saturating_sub(window.window_start_secs) >= window_secs {
            window.window_start_secs = now_secs;
            window.calls = 0;
        }
        if window.calls >= limit {
            return Err(LimiterError::RateLimited {
                retry_after_secs: window
                    .window_start_secs
                    .saturating_add(window_secs)
                    .saturating_sub(now_secs),
            });
        }
        window.calls += 1;
        Ok(LimiterEvent::Allowed {
            remaining: limit - window.calls,
            throttled,
        })
    }

    /// Metered health factor query. The call is counted first, so invalid
    /// inputs still use up the caller's allowance.
    pub fn query_health_factor(
        &mut self,
        caller: [u8; 32],
        collateral_value: i128,
        debt: i128,
        threshold_bps: u32,
        now_secs: u64,
    ) -> Result<(HealthFactor, LimiterEvent), LimiterError> {
        let event = self.check_and_record(caller, now_secs)?;
        let hf = compute_health_factor(collateral_value, debt, threshold_bps)?;
        Ok((hf, event))
    }

    /// File an abuse report. Anyone may report, but each reporter holds one
    /// open report and waits `report_cooldown_secs` between reports, so a
    /// single actor cannot throttle a caller alone.
    pub fn file_report(
        &mut self,
        reporter: [u8; 32],
        subject: [u8; 32],
        reason_code: u32,
        now_secs: u64,
    ) -> Result<LimiterEvent, ReportError> {
        let reason = ReportReason::from_code(reason_code)?;
        if reporter == subject {
            return Err(ReportError::SelfReport);
        }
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
            if elapsed < self.config.report_cooldown_secs {
                return Err(ReportError::ReporterRateLimited {
                    remaining_secs: self.config.report_cooldown_secs - elapsed,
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
            subject,
            reason,
            filed_at_secs: now_secs,
        });
        self.remember_reporter(reporter, now_secs);
        Ok(LimiterEvent::ReportFiled {
            id,
            open_against_subject: self.open_reports_against(&subject),
            throttled: self.is_throttled(&subject),
        })
    }

    /// Admin closes a report after review; the throttle lifts once open
    /// reports against the caller drop below quorum.
    pub fn resolve_report(
        &mut self,
        caller_is_admin: bool,
        id: u32,
    ) -> Result<LimiterEvent, ReportError> {
        if !caller_is_admin {
            return Err(ReportError::UnauthorizedAdmin);
        }
        let slot = self
            .reports
            .iter()
            .position(|r| matches!(r, Some(rep) if rep.id == id))
            .ok_or(ReportError::UnknownReport)?;
        let subject = match self.reports[slot] {
            Some(rep) => rep.subject,
            None => return Err(ReportError::UnknownReport),
        };
        self.reports[slot] = None;
        Ok(LimiterEvent::ReportResolved {
            id,
            open_against_subject: self.open_reports_against(&subject),
            throttled: self.is_throttled(&subject),
        })
    }

    /// Admin retunes the limits. The new values must pass the same hard
    /// bounds as at construction, so even an admin cannot disable the limiter
    /// or lock every caller out.
    pub fn update_limits(
        &mut self,
        caller_is_admin: bool,
        max_calls_per_window: u32,
        window_secs: u64,
        throttled_max_calls: u32,
    ) -> Result<LimiterEvent, LimiterError> {
        if !caller_is_admin {
            return Err(LimiterError::UnauthorizedAdmin);
        }
        let next = LimiterConfig {
            max_calls_per_window,
            window_secs,
            throttled_max_calls,
            ..self.config
        };
        next.validate()?;
        self.config = next;
        Ok(LimiterEvent::LimitsUpdated {
            max_calls_per_window,
            window_secs,
            throttled_max_calls,
        })
    }

    fn free_or_oldest_caller_slot(&self) -> usize {
        if let Some(i) = self.callers.iter().position(|e| e.is_none()) {
            return i;
        }
        let mut oldest = 0;
        let mut oldest_start = u64::MAX;
        for (i, e) in self.callers.iter().enumerate() {
            if let Some(w) = e {
                if w.window_start_secs < oldest_start {
                    oldest = i;
                    oldest_start = w.window_start_secs;
                }
            }
        }
        oldest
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
                let mut oldest_at = u64::MAX;
                for (i, e) in self.last_report_by.iter().enumerate() {
                    if let Some((_, at)) = e {
                        if *at < oldest_at {
                            oldest = i;
                            oldest_at = *at;
                        }
                    }
                }
                oldest
            });
        self.last_report_by[slot] = Some((reporter, now_secs));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(n: u8) -> [u8; 32] {
        [n; 32]
    }

    fn cfg() -> LimiterConfig {
        LimiterConfig {
            max_calls_per_window: 3,
            window_secs: 60,
            throttled_max_calls: 1,
            report_quorum: 3,
            report_cooldown_secs: 86_400,
        }
    }

    fn limiter() -> HealthFactorLimiter {
        HealthFactorLimiter::new(cfg()).unwrap()
    }

    #[test]
    fn rejects_out_of_bounds_config() {
        let bad = [
            LimiterConfig {
                max_calls_per_window: 0,
                ..cfg()
            },
            LimiterConfig {
                max_calls_per_window: MAX_CALLS_CEILING + 1,
                ..cfg()
            },
            LimiterConfig {
                window_secs: 0,
                ..cfg()
            },
            LimiterConfig {
                window_secs: MAX_WINDOW_SECS + 1,
                ..cfg()
            },
            LimiterConfig {
                throttled_max_calls: 0,
                ..cfg()
            },
            LimiterConfig {
                throttled_max_calls: 4,
                ..cfg()
            },
            LimiterConfig {
                report_quorum: MAX_OPEN_REPORTS as u32 + 1,
                ..cfg()
            },
        ];
        for c in bad {
            assert_eq!(
                HealthFactorLimiter::new(c),
                Err(LimiterError::InvalidConfig)
            );
        }
        assert!(HealthFactorLimiter::new(LimiterConfig {
            report_quorum: 0,
            ..cfg()
        })
        .is_ok());
    }

    #[test]
    fn allows_up_to_the_limit_then_rate_limits_until_window_resets() {
        let mut l = limiter();
        for left in [2, 1, 0] {
            assert_eq!(
                l.check_and_record(id(1), 100),
                Ok(LimiterEvent::Allowed {
                    remaining: left,
                    throttled: false
                })
            );
        }
        assert_eq!(
            l.check_and_record(id(1), 130),
            Err(LimiterError::RateLimited {
                retry_after_secs: 30
            })
        );
        // last second of the window is still limited, the next one is a new window
        assert_eq!(
            l.check_and_record(id(1), 159),
            Err(LimiterError::RateLimited {
                retry_after_secs: 1
            })
        );
        assert_eq!(
            l.check_and_record(id(1), 160),
            Ok(LimiterEvent::Allowed {
                remaining: 2,
                throttled: false
            })
        );
    }

    #[test]
    fn callers_are_isolated() {
        let mut l = limiter();
        for _ in 0..3 {
            l.check_and_record(id(1), 0).unwrap();
        }
        assert!(l.check_and_record(id(1), 1).is_err());
        assert!(l.check_and_record(id(2), 1).is_ok());
    }

    #[test]
    fn invalid_inputs_still_use_up_the_allowance() {
        let mut l = limiter();
        assert_eq!(
            l.query_health_factor(id(1), -1, 5, 8_000, 0),
            Err(LimiterError::NegativeAmount)
        );
        assert_eq!(
            l.query_health_factor(id(1), 5, 5, 0, 0),
            Err(LimiterError::InvalidThreshold)
        );
        assert_eq!(
            l.query_health_factor(id(1), 5, 5, 10_001, 0),
            Err(LimiterError::InvalidThreshold)
        );
        assert_eq!(
            l.query_health_factor(id(1), 5, 5, 8_000, 0),
            Err(LimiterError::RateLimited {
                retry_after_secs: 60
            })
        );
    }

    #[test]
    fn health_factor_math() {
        assert_eq!(
            compute_health_factor(10_000, 0, 8_000),
            Ok(HealthFactor::NoDebt)
        );
        assert!(!HealthFactor::NoDebt.is_liquidatable());
        let exactly_one = compute_health_factor(10_000, 8_000, 8_000).unwrap();
        assert_eq!(exactly_one, HealthFactor::Bps(10_000));
        assert!(!exactly_one.is_liquidatable());
        let below = compute_health_factor(10_000, 8_001, 8_000).unwrap();
        assert_eq!(below, HealthFactor::Bps(9_998));
        assert!(below.is_liquidatable());
        assert_eq!(compute_health_factor(0, 1, 8_000), Ok(HealthFactor::Bps(0)));
        assert_eq!(
            compute_health_factor(1, -1, 8_000),
            Err(LimiterError::NegativeAmount)
        );
        assert_eq!(
            compute_health_factor(i128::MAX, 1, 8_000),
            Err(LimiterError::Overflow)
        );
    }

    #[test]
    fn metered_query_returns_health_factor_and_remaining_budget() {
        let mut l = limiter();
        assert_eq!(
            l.query_health_factor(id(1), 10_000, 8_000, 8_000, 0),
            Ok((
                HealthFactor::Bps(10_000),
                LimiterEvent::Allowed {
                    remaining: 2,
                    throttled: false
                }
            ))
        );
    }

    #[test]
    fn quorum_of_distinct_reporters_throttles_but_never_blocks() {
        let mut l = limiter();
        let target = id(9);
        l.file_report(id(1), target, 1, 10).unwrap();
        l.file_report(id(2), target, 2, 10).unwrap();
        assert!(!l.is_throttled(&target));
        assert_eq!(
            l.file_report(id(3), target, 3, 10),
            Ok(LimiterEvent::ReportFiled {
                id: 3,
                open_against_subject: 3,
                throttled: true
            })
        );
        assert_eq!(
            l.check_and_record(target, 20),
            Ok(LimiterEvent::Allowed {
                remaining: 0,
                throttled: true
            })
        );
        assert!(matches!(
            l.check_and_record(target, 21),
            Err(LimiterError::RateLimited { .. })
        ));
        // other callers are unaffected
        assert_eq!(
            l.check_and_record(id(8), 21),
            Ok(LimiterEvent::Allowed {
                remaining: 2,
                throttled: false
            })
        );
    }

    #[test]
    fn reports_against_different_callers_do_not_add_up() {
        let mut l = limiter();
        l.file_report(id(1), id(7), 1, 0).unwrap();
        l.file_report(id(2), id(8), 1, 0).unwrap();
        l.file_report(id(3), id(9), 1, 0).unwrap();
        assert!(!l.is_throttled(&id(7)) && !l.is_throttled(&id(8)) && !l.is_throttled(&id(9)));
    }

    #[test]
    fn one_reporter_cannot_throttle_alone_and_is_rate_limited() {
        let mut l = limiter();
        l.file_report(id(1), id(9), 1, 10).unwrap();
        assert_eq!(
            l.file_report(id(1), id(9), 2, 20),
            Err(ReportError::DuplicateReporter)
        );
        assert_eq!(
            l.file_report(id(1), id(8), 2, 20),
            Err(ReportError::DuplicateReporter)
        );
        l.resolve_report(true, 1).unwrap();
        assert_eq!(
            l.file_report(id(1), id(9), 2, 30),
            Err(ReportError::ReporterRateLimited {
                remaining_secs: 86_380
            })
        );
        assert!(l.file_report(id(1), id(9), 2, 10 + 86_400).is_ok());
    }

    #[test]
    fn hostile_report_input_is_refused() {
        let mut l = limiter();
        assert_eq!(
            l.file_report(id(1), id(9), 0, 0),
            Err(ReportError::InvalidReason)
        );
        assert_eq!(
            l.file_report(id(1), id(9), 4, 0),
            Err(ReportError::InvalidReason)
        );
        assert_eq!(
            l.file_report(id(9), id(9), 1, 0),
            Err(ReportError::SelfReport)
        );
        assert_eq!(l.open_reports(), 0);
    }

    #[test]
    fn resolving_is_admin_only_and_lifts_the_throttle() {
        let mut l = limiter();
        for n in 1..=3 {
            l.file_report(id(n), id(9), 1, 0).unwrap();
        }
        assert!(l.is_throttled(&id(9)));
        assert_eq!(
            l.resolve_report(false, 1),
            Err(ReportError::UnauthorizedAdmin)
        );
        assert!(l.is_throttled(&id(9)));
        assert_eq!(
            l.resolve_report(true, 1),
            Ok(LimiterEvent::ReportResolved {
                id: 1,
                open_against_subject: 2,
                throttled: false
            })
        );
        assert_eq!(l.resolve_report(true, 1), Err(ReportError::UnknownReport));
        assert_eq!(l.resolve_report(true, 99), Err(ReportError::UnknownReport));
        assert!(!l.is_throttled(&id(9)));
    }

    #[test]
    fn quorum_zero_disables_throttling() {
        let mut l = HealthFactorLimiter::new(LimiterConfig {
            report_quorum: 0,
            ..cfg()
        })
        .unwrap();
        for n in 1..=5 {
            l.file_report(id(n), id(9), 1, 0).unwrap();
        }
        assert!(!l.is_throttled(&id(9)));
    }

    #[test]
    fn report_intake_and_caller_tracking_stay_bounded() {
        let mut l = HealthFactorLimiter::new(LimiterConfig {
            report_cooldown_secs: 0,
            ..cfg()
        })
        .unwrap();
        for n in 0..MAX_OPEN_REPORTS as u8 {
            l.file_report(id(n), id(200), 1, 0).unwrap();
        }
        assert_eq!(
            l.file_report(id(150), id(200), 1, 0),
            Err(ReportError::IntakeFull)
        );
        assert_eq!(l.open_reports(), MAX_OPEN_REPORTS as u32);

        let mut l = limiter();
        for n in 0..=255u8 {
            l.check_and_record(id(n), n as u64).unwrap();
        }
        assert_eq!(l.tracked_callers(), MAX_TRACKED_CALLERS);
        // the most recent caller is still tracked and counted
        assert_eq!(
            l.check_and_record(id(255), 255),
            Ok(LimiterEvent::Allowed {
                remaining: 1,
                throttled: false
            })
        );
    }

    #[test]
    fn only_the_admin_can_retune_limits_and_only_within_bounds() {
        let mut l = limiter();
        assert_eq!(
            l.update_limits(false, 10, 60, 1),
            Err(LimiterError::UnauthorizedAdmin)
        );
        assert_eq!(
            l.update_limits(true, 0, 60, 1),
            Err(LimiterError::InvalidConfig)
        );
        assert_eq!(
            l.update_limits(true, 10, 0, 1),
            Err(LimiterError::InvalidConfig)
        );
        assert_eq!(
            l.update_limits(true, 10, 60, 0),
            Err(LimiterError::InvalidConfig)
        );
        assert_eq!(l.config(), cfg());
        assert_eq!(
            l.update_limits(true, 10, 120, 2),
            Ok(LimiterEvent::LimitsUpdated {
                max_calls_per_window: 10,
                window_secs: 120,
                throttled_max_calls: 2
            })
        );
        assert_eq!(l.config().max_calls_per_window, 10);
        assert_eq!(l.config().report_quorum, 3);
    }
}
