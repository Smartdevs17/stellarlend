//! Timelocked parameter-update pipeline.
//!
//! [`ParameterRegistry::update`] applies a change the moment a privileged
//! caller asks for it. That leaves two gaps: a compromised or over-scoped
//! admin can move risk parameters instantly, and a hostile payload is only
//! rejected at apply time, after it has already been accepted into the
//! governance flow. This module closes both with commit → delay → apply
//! semantics, in the same storage-agnostic style as [`crate::registry`]:
//!
//! * `schedule` validates the payload against the current registry *at commit
//!   time* and rejects anything that could not apply cleanly;
//! * an update becomes executable only once its delay (bounded below by
//!   [`MIN_UPDATE_DELAY_SECS`]) has elapsed;
//! * `execute` re-validates against the registry as it is *now* — if the
//!   registry drifted and the pending change is no longer valid, nothing is
//!   mutated and the stale entry is discarded;
//! * updates that are not executed within [`UPDATE_GRACE_SECS`] of their ETA
//!   expire instead of lingering as a latent, forgotten mutation;
//! * at most one pending update per asset, so a queued change cannot be
//!   silently superseded without an explicit `cancel`.
//!
//! Contracts persist one `UpdateQueue` next to their `ParameterRegistry` and
//! feed in the ledger timestamp; all invariants live here so every caller
//! enforces the same rules.

use crate::registry::{AssetParametersUpdate, ParameterError, ParameterRegistry, MAX_ASSETS};

/// Floor on the scheduling delay: 1 hour. A zero delay would make the
/// timelock decorative.
pub const MIN_UPDATE_DELAY_SECS: u64 = 3_600;
/// Ceiling on the scheduling delay: 30 days.
pub const MAX_UPDATE_DELAY_SECS: u64 = 2_592_000;
/// Execution window after the ETA; afterwards the update expires.
pub const UPDATE_GRACE_SECS: u64 = 1_209_600;

/// Errors returned by the update queue.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum UpdateError {
    /// The delay was below [`MIN_UPDATE_DELAY_SECS`] or above
    /// [`MAX_UPDATE_DELAY_SECS`].
    InvalidDelay,
    /// The asset already has a pending update; cancel it first.
    AlreadyPending,
    /// No pending update exists for the asset.
    NotPending,
    /// All queue slots are occupied.
    QueueFull,
    /// The timelock has not elapsed yet; the update stays queued.
    NotReady,
    /// The execution window has closed; the update was discarded.
    Expired,
    /// The payload failed registry validation, at commit or at apply time.
    Rejected(ParameterError),
}

/// A committed parameter change waiting out its timelock.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PendingUpdate {
    pub asset_id: u64,
    pub update: AssetParametersUpdate,
    /// Timestamp the update was committed.
    pub scheduled_at: u64,
    /// Earliest timestamp at which `execute` succeeds.
    pub eta: u64,
    /// Latest timestamp at which `execute` succeeds.
    pub expires_at: u64,
}

impl PendingUpdate {
    /// Whether the update is inside its execution window.
    pub fn is_ready(&self, now: u64) -> bool {
        now >= self.eta && now <= self.expires_at
    }

    /// Whether the execution window has closed.
    pub fn is_expired(&self, now: u64) -> bool {
        now > self.expires_at
    }
}

/// Fixed-capacity queue of pending updates, one slot per asset.
#[derive(Clone, Copy, Debug)]
pub struct UpdateQueue {
    entries: [Option<PendingUpdate>; MAX_ASSETS],
    len: usize,
}

impl Default for UpdateQueue {
    fn default() -> Self {
        Self::new()
    }
}

impl UpdateQueue {
    /// Create an empty queue.
    pub fn new() -> Self {
        Self {
            entries: [None; MAX_ASSETS],
            len: 0,
        }
    }

    /// Number of pending updates.
    pub fn len(&self) -> usize {
        self.len
    }

    /// Whether no updates are pending.
    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// Look up the pending update for an asset.
    pub fn get(&self, asset_id: u64) -> Option<&PendingUpdate> {
        self.entries
            .iter()
            .flatten()
            .find(|entry| entry.asset_id == asset_id)
    }

    /// Iterate over all pending updates.
    pub fn iter<'a>(&'a self) -> impl Iterator<Item = &'a PendingUpdate> + 'a {
        self.entries.iter().flatten()
    }

    /// Commit an update for later execution.
    ///
    /// The payload is dry-run against `registry` so invalid or hostile input
    /// is rejected now, not after the delay has already elapsed. Returns the
    /// queued entry with its ETA and expiry.
    pub fn schedule(
        &mut self,
        registry: &ParameterRegistry,
        asset_id: u64,
        update: AssetParametersUpdate,
        now: u64,
        delay: u64,
    ) -> Result<PendingUpdate, UpdateError> {
        if !(MIN_UPDATE_DELAY_SECS..=MAX_UPDATE_DELAY_SECS).contains(&delay) {
            return Err(UpdateError::InvalidDelay);
        }
        if self.get(asset_id).is_some() {
            return Err(UpdateError::AlreadyPending);
        }
        let mut probe = *registry;
        probe
            .update(asset_id, update)
            .map_err(UpdateError::Rejected)?;

        let eta = now.saturating_add(delay);
        let pending = PendingUpdate {
            asset_id,
            update,
            scheduled_at: now,
            eta,
            expires_at: eta.saturating_add(UPDATE_GRACE_SECS),
        };
        match self.entries.iter_mut().find(|slot| slot.is_none()) {
            Some(slot) => {
                *slot = Some(pending);
                self.len += 1;
                Ok(pending)
            }
            None => Err(UpdateError::QueueFull),
        }
    }

    /// Apply a pending update whose timelock has elapsed.
    ///
    /// Terminal outcomes (applied, expired, or invalid against the current
    /// registry) always remove the entry, so no stale mutation survives; only
    /// [`UpdateError::NotReady`] leaves it queued. The registry is never
    /// mutated on failure.
    pub fn execute(
        &mut self,
        registry: &mut ParameterRegistry,
        asset_id: u64,
        now: u64,
    ) -> Result<PendingUpdate, UpdateError> {
        let pending = *self.get(asset_id).ok_or(UpdateError::NotPending)?;
        if now < pending.eta {
            return Err(UpdateError::NotReady);
        }
        if pending.is_expired(now) {
            self.remove(asset_id);
            return Err(UpdateError::Expired);
        }
        let outcome = registry
            .update(asset_id, pending.update)
            .map_err(UpdateError::Rejected);
        self.remove(asset_id);
        outcome.map(|()| pending)
    }

    /// Withdraw a pending update before it executes.
    pub fn cancel(&mut self, asset_id: u64) -> Result<PendingUpdate, UpdateError> {
        self.remove(asset_id).ok_or(UpdateError::NotPending)
    }

    /// Drop every update whose execution window has closed. Returns how many
    /// entries were removed.
    pub fn purge_expired(&mut self, now: u64) -> usize {
        let mut removed = 0;
        for slot in self.entries.iter_mut() {
            if matches!(slot, Some(entry) if entry.is_expired(now)) {
                *slot = None;
                self.len -= 1;
                removed += 1;
            }
        }
        removed
    }

    fn remove(&mut self, asset_id: u64) -> Option<PendingUpdate> {
        let slot = self
            .entries
            .iter_mut()
            .find(|slot| matches!(slot, Some(entry) if entry.asset_id == asset_id))?;
        let removed = slot.take();
        self.len -= 1;
        removed
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::registry::AssetParameters;

    const NOW: u64 = 1_000_000;
    const DELAY: u64 = MIN_UPDATE_DELAY_SECS;

    fn registry_with_asset() -> ParameterRegistry {
        let mut registry = ParameterRegistry::new();
        registry
            .register(AssetParameters::new(1, 7_500, 8_300, 1_000, 0, 1).unwrap())
            .unwrap();
        registry
    }

    #[test]
    fn schedule_sets_eta_and_expiry() {
        let registry = registry_with_asset();
        let mut queue = UpdateQueue::new();
        let pending = queue
            .schedule(
                &registry,
                1,
                AssetParametersUpdate::collateral_factor(7_000),
                NOW,
                DELAY,
            )
            .unwrap();
        assert_eq!(pending.scheduled_at, NOW);
        assert_eq!(pending.eta, NOW + DELAY);
        assert_eq!(pending.expires_at, NOW + DELAY + UPDATE_GRACE_SECS);
        assert_eq!(queue.len(), 1);
        assert_eq!(queue.get(1), Some(&pending));
    }

    #[test]
    fn delay_bounds_are_enforced() {
        let registry = registry_with_asset();
        let mut queue = UpdateQueue::new();
        let update = AssetParametersUpdate::collateral_factor(7_000);
        assert_eq!(
            queue.schedule(&registry, 1, update, NOW, MIN_UPDATE_DELAY_SECS - 1),
            Err(UpdateError::InvalidDelay)
        );
        assert_eq!(
            queue.schedule(&registry, 1, update, NOW, 0),
            Err(UpdateError::InvalidDelay)
        );
        assert_eq!(
            queue.schedule(&registry, 1, update, NOW, MAX_UPDATE_DELAY_SECS + 1),
            Err(UpdateError::InvalidDelay)
        );
        assert!(queue.is_empty());
    }

    #[test]
    fn hostile_payloads_are_rejected_at_commit_time() {
        let registry = registry_with_asset();
        let mut queue = UpdateQueue::new();
        assert_eq!(
            queue.schedule(
                &registry,
                1,
                AssetParametersUpdate::collateral_factor(9_000),
                NOW,
                DELAY,
            ),
            Err(UpdateError::Rejected(ParameterError::ThresholdBelowFactor))
        );
        assert_eq!(
            queue.schedule(
                &registry,
                2,
                AssetParametersUpdate::collateral_factor(7_000),
                NOW,
                DELAY,
            ),
            Err(UpdateError::Rejected(ParameterError::AssetNotFound))
        );
        assert!(queue.is_empty());
        assert_eq!(registry.get(1).unwrap().collateral_factor_bps, 7_500);
    }

    #[test]
    fn one_pending_update_per_asset() {
        let registry = registry_with_asset();
        let mut queue = UpdateQueue::new();
        queue
            .schedule(
                &registry,
                1,
                AssetParametersUpdate::collateral_factor(7_000),
                NOW,
                DELAY,
            )
            .unwrap();
        assert_eq!(
            queue.schedule(
                &registry,
                1,
                AssetParametersUpdate::collateral_factor(6_000),
                NOW,
                DELAY,
            ),
            Err(UpdateError::AlreadyPending)
        );
        queue.cancel(1).unwrap();
        assert!(queue.is_empty());
        queue
            .schedule(
                &registry,
                1,
                AssetParametersUpdate::collateral_factor(6_000),
                NOW,
                DELAY,
            )
            .unwrap();
    }

    #[test]
    fn execute_before_eta_keeps_the_update_queued() {
        let mut registry = registry_with_asset();
        let mut queue = UpdateQueue::new();
        queue
            .schedule(
                &registry,
                1,
                AssetParametersUpdate::collateral_factor(7_000),
                NOW,
                DELAY,
            )
            .unwrap();
        assert_eq!(
            queue.execute(&mut registry, 1, NOW + DELAY - 1),
            Err(UpdateError::NotReady)
        );
        assert_eq!(queue.len(), 1);
        assert_eq!(registry.get(1).unwrap().collateral_factor_bps, 7_500);
    }

    #[test]
    fn execute_after_eta_applies_once() {
        let mut registry = registry_with_asset();
        let mut queue = UpdateQueue::new();
        queue
            .schedule(
                &registry,
                1,
                AssetParametersUpdate::collateral_factor(7_000),
                NOW,
                DELAY,
            )
            .unwrap();
        queue.execute(&mut registry, 1, NOW + DELAY).unwrap();
        assert_eq!(registry.get(1).unwrap().collateral_factor_bps, 7_000);
        assert!(queue.is_empty());
        assert_eq!(
            queue.execute(&mut registry, 1, NOW + DELAY),
            Err(UpdateError::NotPending)
        );
    }

    #[test]
    fn expired_updates_are_discarded_without_applying() {
        let mut registry = registry_with_asset();
        let mut queue = UpdateQueue::new();
        queue
            .schedule(
                &registry,
                1,
                AssetParametersUpdate::collateral_factor(7_000),
                NOW,
                DELAY,
            )
            .unwrap();
        let too_late = NOW + DELAY + UPDATE_GRACE_SECS + 1;
        assert_eq!(
            queue.execute(&mut registry, 1, too_late),
            Err(UpdateError::Expired)
        );
        assert!(queue.is_empty());
        assert_eq!(registry.get(1).unwrap().collateral_factor_bps, 7_500);
    }

    #[test]
    fn registry_drift_invalidates_the_pending_update() {
        let mut registry = registry_with_asset();
        let mut queue = UpdateQueue::new();
        queue
            .schedule(
                &registry,
                1,
                AssetParametersUpdate::collateral_factor(8_000),
                NOW,
                DELAY,
            )
            .unwrap();
        // The liquidation threshold drops out-of-band while the update waits,
        // so applying the committed collateral factor would now violate
        // `collateral_factor <= liquidation_threshold`.
        registry
            .update(
                1,
                AssetParametersUpdate {
                    collateral_factor_bps: Some(7_000),
                    liquidation_threshold_bps: Some(7_600),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(
            queue.execute(&mut registry, 1, NOW + DELAY),
            Err(UpdateError::Rejected(ParameterError::ThresholdBelowFactor))
        );
        assert!(queue.is_empty());
        assert_eq!(registry.get(1).unwrap().collateral_factor_bps, 7_000);
    }

    #[test]
    fn purge_removes_only_expired_entries() {
        let mut registry = registry_with_asset();
        registry
            .register(AssetParameters::new(2, 7_000, 8_000, 1_000, 0, 2).unwrap())
            .unwrap();
        let mut queue = UpdateQueue::new();
        queue
            .schedule(
                &registry,
                1,
                AssetParametersUpdate::collateral_factor(7_000),
                NOW,
                DELAY,
            )
            .unwrap();
        queue
            .schedule(
                &registry,
                2,
                AssetParametersUpdate::collateral_factor(6_000),
                NOW + DELAY,
                DELAY,
            )
            .unwrap();
        let after_first_expiry = NOW + DELAY + UPDATE_GRACE_SECS + 1;
        assert_eq!(queue.purge_expired(after_first_expiry), 1);
        assert_eq!(queue.len(), 1);
        assert!(queue.get(1).is_none());
        assert!(queue.get(2).is_some());
    }

    #[test]
    fn timestamps_saturate_instead_of_overflowing() {
        let registry = registry_with_asset();
        let mut queue = UpdateQueue::new();
        let pending = queue
            .schedule(
                &registry,
                1,
                AssetParametersUpdate::collateral_factor(7_000),
                u64::MAX - 10,
                MAX_UPDATE_DELAY_SECS,
            )
            .unwrap();
        assert_eq!(pending.eta, u64::MAX);
        assert_eq!(pending.expires_at, u64::MAX);
        assert!(pending.is_ready(u64::MAX));
    }
}
