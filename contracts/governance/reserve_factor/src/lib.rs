#![no_std]
//! Governance-owned reserve factor with a persistence boundary (issue #1907).
//!
//! The reserve factor moved out of `contracts/admin/reserve_factor` so the
//! concept has exactly one home per language:
//!
//! - The domain core stays pure: `ReserveFactorConfig` splits accrued borrower
//!   interest with exact integer conservation
//!   (`protocol_reserve + supplier_yield == accrued_interest`) and floors the
//!   protocol share, and `ReserveFactorState::plan_update` applies the admin,
//!   cap, max-step and cooldown guardrails without mutating anything.
//! - Everything that survives a restart crosses [`ReserveFactorStore`].
//!   [`ReserveFactorGovernor`] loads the persisted state before it decides,
//!   writes the new state plus one append-only journal record per accepted
//!   update, and reloads from the store for every interest split.
//! - Updates are idempotent at the boundary: replaying an `update_id` returns
//!   the stored record and state unchanged; the same id with a different target
//!   is an `UpdateConflict`, never a silent overwrite.
//! - Every outcome reports one [`ReserveFactorGovernanceEvent`] and bumps
//!   [`ReserveFactorGovernanceMetrics`].
//!
//! The TypeScript mirror (same invariants, same boundary) lives in
//! `contracts/governance/reserve_factor/index.ts`; the property/fuzz harness in
//! `fuzz/reserve_factor.ts` drives that mirror.

/// Basis-points denominator (100% = 10_000 bps).
pub const BPS_DENOMINATOR: u32 = 10_000;
/// Default hard upper bound on the reserve factor (50% = 5_000 bps).
pub const DEFAULT_MAX_RESERVE_FACTOR_BPS: u32 = 5_000;
/// Default maximum change allowed in a single admin update (10% = 1_000 bps).
pub const DEFAULT_MAX_STEP_BPS: u32 = 1_000;
/// Default minimum seconds between consecutive updates.
pub const DEFAULT_MIN_UPDATE_INTERVAL_SECS: u64 = 3_600;
/// Bounded capacity of the in-memory reference store.
pub const MEMORY_STORE_STATES: usize = 16;
/// Bounded capacity of the in-memory update journal.
pub const MEMORY_STORE_JOURNAL: usize = 64;

/// Errors returned by reserve factor configuration, interest splitting and the
/// persistence boundary.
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
    /// No persisted reserve factor state exists for the asset.
    UnknownAsset { asset_id: u64 },
    /// The update journal already holds this update id with another target.
    UpdateConflict { update_id: u64 },
    /// The bounded reference journal is full.
    JournalFull { capacity: usize },
}

/// Admin-governed reserve factor configuration (pure domain core).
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

/// Persisted, versioned reserve factor state of one asset.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ReserveFactorState {
    pub asset_id: u64,
    /// 1 at genesis, +1 per applied update.
    pub version: u32,
    pub factor_bps: u32,
    pub max_factor_bps: u32,
    pub max_step_bps: u32,
    pub min_update_interval_secs: u64,
    pub last_updated_secs: u64,
    pub initialized_at_secs: u64,
}

impl ReserveFactorState {
    /// Genesis state from a validated configuration.
    pub fn from_config(
        asset_id: u64,
        config: &ReserveFactorConfig,
        initialized_at_secs: u64,
    ) -> Result<Self, ReserveFactorError> {
        ci_validate_config(config)?;
        Ok(Self {
            asset_id,
            version: 1,
            factor_bps: config.factor_bps,
            max_factor_bps: config.max_factor_bps,
            max_step_bps: config.max_step_bps,
            min_update_interval_secs: config.min_update_interval_secs,
            last_updated_secs: config.last_updated_secs.max(initialized_at_secs),
            initialized_at_secs,
        })
    }
    /// Pure domain view used by the split and guardrail math.
    pub const fn to_config(&self) -> ReserveFactorConfig {
        ReserveFactorConfig {
            factor_bps: self.factor_bps,
            max_factor_bps: self.max_factor_bps,
            max_step_bps: self.max_step_bps,
            min_update_interval_secs: self.min_update_interval_secs,
            last_updated_secs: self.last_updated_secs,
        }
    }
    /// Pure planner: returns the next state, never mutates `self`.
    pub fn plan_update(
        &self,
        new_factor_bps: u32,
        now_secs: u64,
    ) -> Result<Self, ReserveFactorError> {
        let mut config = self.to_config();
        config.apply_update(true, new_factor_bps, now_secs)?;
        Ok(Self {
            asset_id: self.asset_id,
            version: self.version + 1,
            factor_bps: config.factor_bps,
            max_factor_bps: self.max_factor_bps,
            max_step_bps: self.max_step_bps,
            min_update_interval_secs: self.min_update_interval_secs,
            last_updated_secs: config.last_updated_secs,
            initialized_at_secs: self.initialized_at_secs,
        })
    }
    /// Splits accrued interest with the persisted factor.
    pub fn split_interest(
        &self,
        accrued_interest: i128,
    ) -> Result<InterestSplit, ReserveFactorError> {
        self.to_config().split_interest(accrued_interest)
    }
}

/// One append-only journal record per accepted update.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ReserveFactorUpdateRecord {
    pub update_id: u64,
    pub asset_id: u64,
    pub from_factor_bps: u32,
    pub to_factor_bps: u32,
    pub applied_at_secs: u64,
    /// Admin actor id that signed the update off.
    pub applied_by: u64,
    /// State version the update produced.
    pub resulting_version: u32,
}

/// Persistence boundary: everything that survives a restart crosses this trait.
pub trait ReserveFactorStore {
    fn load_state(&self, asset_id: u64) -> Option<ReserveFactorState>;
    fn save_state(&mut self, state: &ReserveFactorState) -> Result<(), ReserveFactorError>;
    fn find_update(&self, update_id: u64) -> Option<ReserveFactorUpdateRecord>;
    fn update_count(&self, asset_id: u64) -> usize;
    fn update_at(&self, asset_id: u64, index: usize) -> Option<ReserveFactorUpdateRecord>;
    fn append_update(
        &mut self,
        record: &ReserveFactorUpdateRecord,
    ) -> Result<(), ReserveFactorError>;
}

/// Bounded in-memory reference store: no allocation, deterministic order.
#[derive(Debug)]
pub struct MemoryReserveFactorStore {
    states: [Option<(u64, ReserveFactorState)>; MEMORY_STORE_STATES],
    journal: [Option<ReserveFactorUpdateRecord>; MEMORY_STORE_JOURNAL],
    state_len: usize,
    journal_len: usize,
}

impl MemoryReserveFactorStore {
    pub const fn new() -> Self {
        Self {
            states: [None; MEMORY_STORE_STATES],
            journal: [None; MEMORY_STORE_JOURNAL],
            state_len: 0,
            journal_len: 0,
        }
    }
}

impl Default for MemoryReserveFactorStore {
    fn default() -> Self {
        Self::new()
    }
}

impl ReserveFactorStore for MemoryReserveFactorStore {
    fn load_state(&self, asset_id: u64) -> Option<ReserveFactorState> {
        self.states
            .iter()
            .flatten()
            .find(|(stored_id, _)| *stored_id == asset_id)
            .map(|(_, state)| *state)
    }
    fn save_state(&mut self, state: &ReserveFactorState) -> Result<(), ReserveFactorError> {
        for (stored_id, stored) in self.states.iter_mut().take(self.state_len).flatten() {
            if *stored_id == state.asset_id {
                *stored = *state;
                return Ok(());
            }
        }
        if self.state_len >= MEMORY_STORE_STATES {
            return Err(ReserveFactorError::JournalFull {
                capacity: MEMORY_STORE_STATES,
            });
        }
        self.states[self.state_len] = Some((state.asset_id, *state));
        self.state_len += 1;
        Ok(())
    }
    fn find_update(&self, update_id: u64) -> Option<ReserveFactorUpdateRecord> {
        self.journal
            .iter()
            .flatten()
            .find(|record| record.update_id == update_id)
            .copied()
    }
    fn update_count(&self, asset_id: u64) -> usize {
        self.journal
            .iter()
            .flatten()
            .filter(|record| record.asset_id == asset_id)
            .count()
    }
    fn update_at(&self, asset_id: u64, index: usize) -> Option<ReserveFactorUpdateRecord> {
        self.journal
            .iter()
            .flatten()
            .filter(|record| record.asset_id == asset_id)
            .nth(index)
            .copied()
    }
    fn append_update(
        &mut self,
        record: &ReserveFactorUpdateRecord,
    ) -> Result<(), ReserveFactorError> {
        if self.find_update(record.update_id).is_some() {
            return Err(ReserveFactorError::UpdateConflict {
                update_id: record.update_id,
            });
        }
        if self.journal_len >= MEMORY_STORE_JOURNAL {
            return Err(ReserveFactorError::JournalFull {
                capacity: MEMORY_STORE_JOURNAL,
            });
        }
        self.journal[self.journal_len] = Some(*record);
        self.journal_len += 1;
        Ok(())
    }
}

/// Counters surfaced for logs and metrics backends.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct ReserveFactorGovernanceMetrics {
    pub assets_initialized: u32,
    pub updates_applied: u32,
    pub updates_replayed: u32,
    pub updates_rejected: u32,
    pub splits_computed: u32,
    pub persistence_mismatches: u32,
}

/// One event per governance outcome; callers forward these to their sink.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ReserveFactorGovernanceEvent {
    Initialized {
        asset_id: u64,
        version: u32,
    },
    UpdateApplied {
        asset_id: u64,
        update_id: u64,
        to_factor_bps: u32,
        version: u32,
        replayed: bool,
    },
    UpdateRejected {
        asset_id: Option<u64>,
        update_id: Option<u64>,
        code: ReserveFactorError,
    },
    Split {
        asset_id: u64,
        factor_bps: u32,
        protocol_reserve: i128,
    },
    PersistenceMismatch {
        asset_id: u64,
    },
}

impl ReserveFactorGovernanceEvent {
    pub const fn label(&self) -> &'static str {
        match self {
            Self::Initialized { .. } => "reserve_factor.initialized",
            Self::UpdateApplied { .. } => "reserve_factor.update_applied",
            Self::UpdateRejected { .. } => "reserve_factor.update_rejected",
            Self::Split { .. } => "reserve_factor.split",
            Self::PersistenceMismatch { .. } => "reserve_factor.persistence_mismatch",
        }
    }
}

/// Outcome of an idempotent genesis write.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ReserveFactorInitialization {
    pub state: ReserveFactorState,
    pub already_initialized: bool,
    pub event: ReserveFactorGovernanceEvent,
}

/// Outcome of one admin update crossing the persistence boundary.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct AppliedReserveFactorUpdate {
    pub state: ReserveFactorState,
    pub record: ReserveFactorUpdateRecord,
    pub replayed: bool,
    pub event: ReserveFactorGovernanceEvent,
}

/// Outcome of one interest split taken from the persisted state.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ReserveFactorSplit {
    pub split: InterestSplit,
    pub factor_bps: u32,
    pub version: u32,
    pub event: ReserveFactorGovernanceEvent,
}

/// Governance service over a [`ReserveFactorStore`].
#[derive(Debug)]
pub struct ReserveFactorGovernor<S: ReserveFactorStore> {
    store: S,
    admin_actor: u64,
    metrics: ReserveFactorGovernanceMetrics,
}

impl<S: ReserveFactorStore> ReserveFactorGovernor<S> {
    pub fn new(store: S, admin_actor: u64) -> Self {
        Self {
            store,
            admin_actor,
            metrics: ReserveFactorGovernanceMetrics::default(),
        }
    }
    pub fn metrics(&self) -> &ReserveFactorGovernanceMetrics {
        &self.metrics
    }
    pub fn store(&self) -> &S {
        &self.store
    }
    /// Escape hatch for adapters and persistence probes; governance decisions
    /// themselves only ever cross [`ReserveFactorStore`].
    pub fn store_mut(&mut self) -> &mut S {
        &mut self.store
    }
    pub fn state(&self, asset_id: u64) -> Option<ReserveFactorState> {
        self.store.load_state(asset_id)
    }
    pub fn journal(&self, asset_id: u64, index: usize) -> Option<ReserveFactorUpdateRecord> {
        self.store.update_at(asset_id, index)
    }
    fn reject(
        &mut self,
        _context: Option<u64>,
        _update_id: Option<u64>,
        error: ReserveFactorError,
    ) -> ReserveFactorError {
        self.metrics.updates_rejected += 1;
        error
    }
    /// Idempotent genesis write: re-initializing returns the persisted state.
    pub fn initialize(
        &mut self,
        asset_id: u64,
        factor_bps: u32,
        max_factor_bps: u32,
        max_step_bps: u32,
        min_update_interval_secs: u64,
        at_secs: u64,
    ) -> Result<ReserveFactorInitialization, ReserveFactorError> {
        if let Some(state) = self.store.load_state(asset_id) {
            return Ok(ReserveFactorInitialization {
                state,
                already_initialized: true,
                event: ReserveFactorGovernanceEvent::Initialized {
                    asset_id,
                    version: state.version,
                },
            });
        }
        let config = match ReserveFactorConfig::new(
            factor_bps,
            max_factor_bps,
            max_step_bps,
            min_update_interval_secs,
            at_secs,
        ) {
            Ok(config) => config,
            Err(error) => return Err(self.reject(Some(asset_id), None, error)),
        };
        let state = ReserveFactorState::from_config(asset_id, &config, at_secs)?;
        self.store
            .save_state(&state)
            .map_err(|error| self.reject(Some(asset_id), None, error))?;
        self.metrics.assets_initialized += 1;
        Ok(ReserveFactorInitialization {
            state,
            already_initialized: false,
            event: ReserveFactorGovernanceEvent::Initialized {
                asset_id,
                version: state.version,
            },
        })
    }
    /// Applies one admin update through the boundary, idempotently.
    pub fn apply_update(
        &mut self,
        asset_id: u64,
        actor: u64,
        update_id: u64,
        new_factor_bps: u32,
        now_secs: u64,
    ) -> Result<AppliedReserveFactorUpdate, ReserveFactorError> {
        if let Some(record) = self.store.find_update(update_id) {
            if record.asset_id != asset_id
                || record.to_factor_bps != new_factor_bps
                || record.applied_by != actor
            {
                return Err(self.reject(
                    Some(asset_id),
                    Some(update_id),
                    ReserveFactorError::UpdateConflict { update_id },
                ));
            }
            let state = match self.store.load_state(asset_id) {
                Some(state) => state,
                None => {
                    return Err(self.reject(
                        Some(asset_id),
                        Some(update_id),
                        ReserveFactorError::UnknownAsset { asset_id },
                    ));
                }
            };
            self.metrics.updates_replayed += 1;
            return Ok(AppliedReserveFactorUpdate {
                state,
                record,
                replayed: true,
                event: ReserveFactorGovernanceEvent::UpdateApplied {
                    asset_id,
                    update_id,
                    to_factor_bps: record.to_factor_bps,
                    version: state.version,
                    replayed: true,
                },
            });
        }
        let state = match self.store.load_state(asset_id) {
            Some(state) => state,
            None => {
                return Err(self.reject(
                    Some(asset_id),
                    Some(update_id),
                    ReserveFactorError::UnknownAsset { asset_id },
                ));
            }
        };
        if actor != self.admin_actor {
            return Err(self.reject(
                Some(asset_id),
                Some(update_id),
                ReserveFactorError::UnauthorizedAdmin,
            ));
        }
        let next = match state.plan_update(new_factor_bps, now_secs) {
            Ok(next) => next,
            Err(error) => return Err(self.reject(Some(asset_id), Some(update_id), error)),
        };
        let record = ReserveFactorUpdateRecord {
            update_id,
            asset_id,
            from_factor_bps: state.factor_bps,
            to_factor_bps: new_factor_bps,
            applied_at_secs: now_secs,
            applied_by: actor,
            resulting_version: next.version,
        };
        self.store
            .append_update(&record)
            .map_err(|error| self.reject(Some(asset_id), Some(update_id), error))?;
        self.store
            .save_state(&next)
            .map_err(|error| self.reject(Some(asset_id), Some(update_id), error))?;
        self.metrics.updates_applied += 1;
        Ok(AppliedReserveFactorUpdate {
            state: next,
            record,
            replayed: false,
            event: ReserveFactorGovernanceEvent::UpdateApplied {
                asset_id,
                update_id,
                to_factor_bps: new_factor_bps,
                version: next.version,
                replayed: false,
            },
        })
    }
    /// Splits accrued interest against the persisted factor, never a cached one.
    pub fn split_interest(
        &mut self,
        asset_id: u64,
        accrued_interest: i128,
    ) -> Result<ReserveFactorSplit, ReserveFactorError> {
        let state = match self.store.load_state(asset_id) {
            Some(state) => state,
            None => {
                return Err(self.reject(
                    Some(asset_id),
                    None,
                    ReserveFactorError::UnknownAsset { asset_id },
                ));
            }
        };
        let split = state.split_interest(accrued_interest)?;
        self.metrics.splits_computed += 1;
        Ok(ReserveFactorSplit {
            split,
            factor_bps: state.factor_bps,
            version: state.version,
            event: ReserveFactorGovernanceEvent::Split {
                asset_id,
                factor_bps: state.factor_bps,
                protocol_reserve: split.protocol_reserve,
            },
        })
    }
    /// Cross-check the persisted state against the journal.
    pub fn verify_persistence(
        &mut self,
        asset_id: u64,
    ) -> (bool, Option<ReserveFactorGovernanceEvent>) {
        let mismatch = &mut self.metrics;
        let event = ReserveFactorGovernanceEvent::PersistenceMismatch { asset_id };
        let state = match self.store.load_state(asset_id) {
            Some(state) => state,
            None => {
                mismatch.persistence_mismatches += 1;
                return (false, Some(event));
            }
        };
        let count = self.store.update_count(asset_id);
        if count != (state.version - 1) as usize {
            mismatch.persistence_mismatches += 1;
            return (false, Some(event));
        }
        let mut previous_to: Option<u32> = None;
        for (offset, index) in (0..count).enumerate() {
            let expected_version = state.version - count as u32 + offset as u32 + 1;
            let record = match self.store.update_at(asset_id, index) {
                Some(record) => record,
                None => {
                    mismatch.persistence_mismatches += 1;
                    return (false, Some(event));
                }
            };
            if record.asset_id != asset_id
                || record.resulting_version != expected_version
                || previous_to.is_some_and(|from| record.from_factor_bps != from)
            {
                mismatch.persistence_mismatches += 1;
                return (false, Some(event));
            }
            previous_to = Some(record.to_factor_bps);
        }
        if previous_to.is_some_and(|to| to != state.factor_bps) {
            mismatch.persistence_mismatches += 1;
            return (false, Some(event));
        }
        (true, None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn governor() -> ReserveFactorGovernor<MemoryReserveFactorStore> {
        ReserveFactorGovernor::new(MemoryReserveFactorStore::new(), 7)
    }
    fn genesis_config() -> ReserveFactorConfig {
        ReserveFactorConfig::new(
            1_000,
            DEFAULT_MAX_RESERVE_FACTOR_BPS,
            DEFAULT_MAX_STEP_BPS,
            DEFAULT_MIN_UPDATE_INTERVAL_SECS,
            1_000,
        )
        .unwrap()
    }

    #[test]
    fn splits_interest_with_exact_conservation() {
        let cfg = genesis_config(); // 10%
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
    fn enforces_admin_cap_step_and_cooldown_on_the_pure_config() {
        let mut cfg = genesis_config();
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
        let cfg = genesis_config();
        assert_eq!(
            cfg.split_interest(-1),
            Err(ReserveFactorError::NegativeInterest)
        );
        let bad = ReserveFactorConfig {
            factor_bps: 6_000,
            max_factor_bps: 5_000,
            max_step_bps: 1_000,
            min_update_interval_secs: DEFAULT_MIN_UPDATE_INTERVAL_SECS,
            last_updated_secs: 0,
        };
        assert_eq!(
            ci_validate_config(&bad),
            Err(ReserveFactorError::InvalidBounds)
        );
    }

    #[test]
    fn plans_updates_without_mutating_the_state() {
        let state = ReserveFactorState::from_config(42, &genesis_config(), 1_000).unwrap();
        let next = state.plan_update(1_800, 4_600).unwrap();
        assert_eq!(state.version, 1);
        assert_eq!(state.factor_bps, 1_000);
        assert_eq!(next.version, 2);
        assert_eq!(next.factor_bps, 1_800);
        assert_eq!(next.last_updated_secs, 4_600);
    }

    #[test]
    fn initializes_persistently_and_replays_genesis_idempotently() {
        let mut gov = governor();
        let first = gov
            .initialize(
                42,
                1_000,
                DEFAULT_MAX_RESERVE_FACTOR_BPS,
                DEFAULT_MAX_STEP_BPS,
                DEFAULT_MIN_UPDATE_INTERVAL_SECS,
                1_000,
            )
            .unwrap();
        assert!(!first.already_initialized);
        assert_eq!(first.state.version, 1);
        assert_eq!(gov.state(42), Some(first.state));
        let second = gov
            .initialize(
                42,
                4_000,
                DEFAULT_MAX_RESERVE_FACTOR_BPS,
                DEFAULT_MAX_STEP_BPS,
                DEFAULT_MIN_UPDATE_INTERVAL_SECS,
                9_999,
            )
            .unwrap();
        assert!(second.already_initialized);
        assert_eq!(second.state, first.state);
        assert_eq!(gov.metrics().assets_initialized, 1);
        assert_eq!(gov.store().update_count(42), 0);
        assert_eq!(
            gov.initialize(
                43,
                6_000,
                DEFAULT_MAX_RESERVE_FACTOR_BPS,
                DEFAULT_MAX_STEP_BPS,
                DEFAULT_MIN_UPDATE_INTERVAL_SECS,
                1_000
            )
            .unwrap_err(),
            ReserveFactorError::InvalidBounds
        );
        assert!(gov.state(43).is_none());
        assert_eq!(gov.metrics().updates_rejected, 1);
    }

    #[test]
    fn applies_updates_behind_the_store_and_journals_them_append_only() {
        let mut gov = governor();
        gov.initialize(
            42,
            1_000,
            DEFAULT_MAX_RESERVE_FACTOR_BPS,
            DEFAULT_MAX_STEP_BPS,
            DEFAULT_MIN_UPDATE_INTERVAL_SECS,
            1_000,
        )
        .unwrap();
        let applied = gov.apply_update(42, 7, 1, 1_800, 4_600).unwrap();
        assert!(!applied.replayed);
        assert_eq!(applied.state.version, 2);
        assert_eq!(applied.state.factor_bps, 1_800);
        assert_eq!(
            applied.record,
            ReserveFactorUpdateRecord {
                update_id: 1,
                asset_id: 42,
                from_factor_bps: 1_000,
                to_factor_bps: 1_800,
                applied_at_secs: 4_600,
                applied_by: 7,
                resulting_version: 2,
            }
        );
        let second = gov.apply_update(42, 7, 2, 1_200, 8_200).unwrap();
        assert_eq!(second.state.version, 3);
        assert_eq!(gov.journal(42, 0), Some(applied.record));
        assert_eq!(gov.journal(42, 1), Some(second.record));
        assert_eq!(gov.metrics().updates_applied, 2);
        assert_eq!(applied.event.label(), "reserve_factor.update_applied");
        assert!(gov.verify_persistence(42).0);
    }

    #[test]
    fn enforces_guardrails_through_the_boundary() {
        let mut gov = governor();
        gov.initialize(
            42,
            1_000,
            DEFAULT_MAX_RESERVE_FACTOR_BPS,
            DEFAULT_MAX_STEP_BPS,
            DEFAULT_MIN_UPDATE_INTERVAL_SECS,
            1_000,
        )
        .unwrap();
        assert_eq!(
            gov.apply_update(42, 9, 1, 1_500, 5_000).unwrap_err(),
            ReserveFactorError::UnauthorizedAdmin
        );
        assert_eq!(
            gov.apply_update(42, 7, 2, 5_001, 5_000).unwrap_err(),
            ReserveFactorError::ExceedsCap {
                requested_bps: 5_001,
                max_bps: 5_000
            }
        );
        assert_eq!(
            gov.apply_update(42, 7, 3, 2_500, 5_000).unwrap_err(),
            ReserveFactorError::StepTooLarge {
                current_bps: 1_000,
                requested_bps: 2_500,
                max_step_bps: 1_000
            }
        );
        assert_eq!(
            gov.apply_update(42, 7, 4, 1_500, 2_000).unwrap_err(),
            ReserveFactorError::CooldownNotElapsed {
                remaining_secs: 2_600
            }
        );
        assert_eq!(
            gov.apply_update(99, 7, 5, 1_200, 9_000).unwrap_err(),
            ReserveFactorError::UnknownAsset { asset_id: 99 }
        );
        assert_eq!(gov.store().update_count(42), 0);
        assert_eq!(gov.state(42).unwrap().factor_bps, 1_000);
        assert_eq!(gov.metrics().updates_rejected, 5);
    }

    #[test]
    fn replays_journaled_updates_and_refuses_conflicting_retries() {
        let mut gov = governor();
        gov.initialize(
            42,
            1_000,
            DEFAULT_MAX_RESERVE_FACTOR_BPS,
            DEFAULT_MAX_STEP_BPS,
            DEFAULT_MIN_UPDATE_INTERVAL_SECS,
            1_000,
        )
        .unwrap();
        let applied = gov.apply_update(42, 7, 1, 1_800, 4_600).unwrap();
        let replay = gov.apply_update(42, 7, 1, 1_800, 99_999).unwrap();
        assert!(replay.replayed);
        assert_eq!(replay.record, applied.record);
        assert_eq!(replay.state, applied.state);
        assert_eq!(gov.store().update_count(42), 1);
        assert_eq!(gov.metrics().updates_replayed, 1);
        assert_eq!(
            gov.apply_update(42, 7, 1, 1_200, 99_999).unwrap_err(),
            ReserveFactorError::UpdateConflict { update_id: 1 }
        );
        assert_eq!(
            gov.apply_update(55, 7, 1, 1_800, 99_999).unwrap_err(),
            ReserveFactorError::UpdateConflict { update_id: 1 }
        );
        assert_eq!(gov.state(42), Some(applied.state));
        assert!(gov.verify_persistence(42).0);
    }

    #[test]
    fn splits_interest_against_the_persisted_factor() {
        let mut gov = governor();
        gov.initialize(
            42,
            1_000,
            DEFAULT_MAX_RESERVE_FACTOR_BPS,
            DEFAULT_MAX_STEP_BPS,
            DEFAULT_MIN_UPDATE_INTERVAL_SECS,
            1_000,
        )
        .unwrap();
        let before = gov.split_interest(42, 10_000).unwrap();
        assert_eq!(before.split.protocol_reserve, 1_000);
        assert_eq!(before.split.supplier_yield, 9_000);
        assert_eq!(before.version, 1);
        gov.apply_update(42, 7, 1, 2_000, 4_600).unwrap();
        let after = gov.split_interest(42, 10_000).unwrap();
        assert_eq!(after.split.protocol_reserve, 2_000);
        assert_eq!(after.split.supplier_yield, 8_000);
        assert_eq!(after.factor_bps, 2_000);
        assert_eq!(after.version, 2);
        assert_eq!(
            gov.split_interest(99, 10).unwrap_err(),
            ReserveFactorError::UnknownAsset { asset_id: 99 }
        );
        assert_eq!(
            gov.split_interest(42, -1).unwrap_err(),
            ReserveFactorError::NegativeInterest
        );
        assert_eq!(gov.metrics().splits_computed, 2);
    }

    #[test]
    fn detects_a_drifted_store_through_the_persistence_cross_check() {
        let mut gov = governor();
        gov.initialize(
            42,
            1_000,
            DEFAULT_MAX_RESERVE_FACTOR_BPS,
            DEFAULT_MAX_STEP_BPS,
            DEFAULT_MIN_UPDATE_INTERVAL_SECS,
            1_000,
        )
        .unwrap();
        gov.apply_update(42, 7, 1, 1_800, 4_600).unwrap();
        assert!(gov.verify_persistence(42).0);
        // A writer that skips the governor drifts the persisted factor.
        let mut drifted = gov.state(42).unwrap();
        drifted.factor_bps = 1_111;
        gov.store_mut().save_state(&drifted).unwrap();
        let (ok, event) = gov.verify_persistence(42);
        assert!(!ok);
        assert_eq!(
            event.map(|event| event.label()),
            Some("reserve_factor.persistence_mismatch")
        );
        assert_eq!(gov.metrics().persistence_mismatches, 1);
        assert!(!gov.verify_persistence(99).0);
        assert_eq!(gov.metrics().persistence_mismatches, 2);
    }
}
