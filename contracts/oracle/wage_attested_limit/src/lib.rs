#![no_std]
//! Wage-attested borrow limit with attestation-key rotation (issue #1974).
//!
//! A borrower's unsecured limit is derived from a wage attestation signed by
//! an off-chain attester. This crate does not verify signatures (the host
//! contract does that with `env.crypto()`); it enforces everything around the
//! signature that a review would otherwise have to take on trust:
//!
//! - only keys in the keyring are accepted, and only while they are valid;
//! - after a rotation the previous key keeps working for a bounded grace
//!   window, so in-flight attestations do not fail, and is then refused;
//! - a revoked key (suspected compromise) is refused at once, with no grace;
//! - attestations expire, may not be dated in the future, and carry a strictly
//!   increasing nonce per borrower, so a captured attestation cannot be replayed;
//! - the limit is capped and computed with checked math.

pub const BPS_DENOMINATOR: u32 = 10_000;
/// Longest grace window a rotation may grant the previous key (7 days).
pub const MAX_ROTATION_GRACE_SECS: u64 = 7 * 24 * 3_600;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WageLimitError {
    UnauthorizedAdmin,
    UnknownKey,
    KeyRevoked,
    /// The previous key's grace window after rotation has ended.
    KeyRetired,
    /// Rotation must introduce a key id never used before.
    KeyIdReused,
    GraceTooLong,
    AttestationExpired,
    AttestationFromFuture,
    /// Nonce is not greater than the last accepted one for this borrower.
    ReplayedNonce,
    InvalidAmount,
    Overflow,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Attestation {
    pub key_id: u32,
    /// Monthly wage in the asset's smallest unit.
    pub monthly_wage: i128,
    pub issued_at_secs: u64,
    pub expires_at_secs: u64,
    pub nonce: u64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum KeyringEvent {
    Rotated {
        new_key_id: u32,
        previous_key_id: u32,
        previous_valid_until_secs: u64,
    },
    Revoked {
        key_id: u32,
    },
}

/// Active attester key, the previous key (during its grace window) and a
/// record of every id ever used, so a retired id can never come back.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Keyring {
    pub active_key_id: u32,
    pub previous_key_id: Option<u32>,
    pub previous_valid_until_secs: u64,
    pub highest_key_id: u32,
    pub revoked: [Option<u32>; 8],
}

impl Keyring {
    pub fn new(active_key_id: u32) -> Self {
        Self {
            active_key_id,
            previous_key_id: None,
            previous_valid_until_secs: 0,
            highest_key_id: active_key_id,
            revoked: [None; 8],
        }
    }

    /// Admin rotates to `new_key_id`; the old active key stays valid for
    /// `grace_secs`. Key ids must increase, so a retired key cannot be re-added.
    pub fn rotate(
        &mut self,
        caller_is_admin: bool,
        new_key_id: u32,
        grace_secs: u64,
        now_secs: u64,
    ) -> Result<KeyringEvent, WageLimitError> {
        if !caller_is_admin {
            return Err(WageLimitError::UnauthorizedAdmin);
        }
        if new_key_id <= self.highest_key_id {
            return Err(WageLimitError::KeyIdReused);
        }
        if grace_secs > MAX_ROTATION_GRACE_SECS {
            return Err(WageLimitError::GraceTooLong);
        }
        let previous = self.active_key_id;
        self.previous_key_id = if self.is_revoked(previous) {
            None
        } else {
            Some(previous)
        };
        self.previous_valid_until_secs = now_secs.saturating_add(grace_secs);
        self.active_key_id = new_key_id;
        self.highest_key_id = new_key_id;
        Ok(KeyringEvent::Rotated {
            new_key_id,
            previous_key_id: previous,
            previous_valid_until_secs: self.previous_valid_until_secs,
        })
    }

    /// Admin revokes a key immediately (compromise). Revoking the active key
    /// leaves no valid key until the next rotation: the safe failure mode.
    pub fn revoke(
        &mut self,
        caller_is_admin: bool,
        key_id: u32,
    ) -> Result<KeyringEvent, WageLimitError> {
        if !caller_is_admin {
            return Err(WageLimitError::UnauthorizedAdmin);
        }
        if key_id != self.active_key_id && self.previous_key_id != Some(key_id) {
            return Err(WageLimitError::UnknownKey);
        }
        if !self.is_revoked(key_id) {
            let slot = self.revoked.iter().position(|k| k.is_none()).unwrap_or(0);
            self.revoked[slot] = Some(key_id);
        }
        if self.previous_key_id == Some(key_id) {
            self.previous_key_id = None;
        }
        Ok(KeyringEvent::Revoked { key_id })
    }

    pub fn is_revoked(&self, key_id: u32) -> bool {
        self.revoked.contains(&Some(key_id))
    }

    pub fn check_key(&self, key_id: u32, now_secs: u64) -> Result<(), WageLimitError> {
        if self.is_revoked(key_id) {
            return Err(WageLimitError::KeyRevoked);
        }
        if key_id == self.active_key_id {
            return Ok(());
        }
        if self.previous_key_id == Some(key_id) {
            return if now_secs < self.previous_valid_until_secs {
                Ok(())
            } else {
                Err(WageLimitError::KeyRetired)
            };
        }
        if key_id < self.highest_key_id {
            return Err(WageLimitError::KeyRetired);
        }
        Err(WageLimitError::UnknownKey)
    }
}

/// Limit policy: `min(monthly_wage * multiplier_bps / 10_000, cap)`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct LimitPolicy {
    pub multiplier_bps: u32,
    pub cap: i128,
    pub max_attestation_age_secs: u64,
}

/// Validate an attestation (signature already checked by the host) and return
/// the borrow limit. `last_nonce` is the borrower's last accepted nonce; store
/// `attestation.nonce` after success.
pub fn attested_limit(
    keyring: &Keyring,
    policy: &LimitPolicy,
    attestation: &Attestation,
    last_nonce: Option<u64>,
    now_secs: u64,
) -> Result<i128, WageLimitError> {
    keyring.check_key(attestation.key_id, now_secs)?;
    if attestation.issued_at_secs > now_secs {
        return Err(WageLimitError::AttestationFromFuture);
    }
    if now_secs >= attestation.expires_at_secs
        || now_secs - attestation.issued_at_secs > policy.max_attestation_age_secs
    {
        return Err(WageLimitError::AttestationExpired);
    }
    if matches!(last_nonce, Some(last) if attestation.nonce <= last) {
        return Err(WageLimitError::ReplayedNonce);
    }
    if attestation.monthly_wage < 0 || policy.cap < 0 {
        return Err(WageLimitError::InvalidAmount);
    }
    let raw = attestation
        .monthly_wage
        .checked_mul(policy.multiplier_bps as i128)
        .ok_or(WageLimitError::Overflow)?
        / BPS_DENOMINATOR as i128;
    Ok(raw.min(policy.cap))
}

#[cfg(test)]
mod tests {
    use super::*;

    const POLICY: LimitPolicy = LimitPolicy {
        multiplier_bps: 30_000,
        cap: 50_000,
        max_attestation_age_secs: 86_400,
    };

    fn att(key_id: u32, nonce: u64) -> Attestation {
        Attestation {
            key_id,
            monthly_wage: 10_000,
            issued_at_secs: 1_000,
            expires_at_secs: 50_000,
            nonce,
        }
    }

    #[test]
    fn happy_path_limit_is_wage_times_multiplier_capped() {
        let ring = Keyring::new(1);
        assert_eq!(
            attested_limit(&ring, &POLICY, &att(1, 1), None, 2_000),
            Ok(30_000)
        );
        let rich = Attestation {
            monthly_wage: 1_000_000,
            ..att(1, 1)
        };
        assert_eq!(
            attested_limit(&ring, &POLICY, &rich, None, 2_000),
            Ok(50_000)
        );
    }

    #[test]
    fn rotation_keeps_previous_key_for_grace_then_retires_it() {
        let mut ring = Keyring::new(1);
        assert_eq!(
            ring.rotate(false, 2, 3_600, 2_000),
            Err(WageLimitError::UnauthorizedAdmin)
        );
        ring.rotate(true, 2, 3_600, 2_000).unwrap();
        assert!(attested_limit(&ring, &POLICY, &att(2, 1), None, 2_500).is_ok());
        assert!(attested_limit(&ring, &POLICY, &att(1, 1), None, 5_599).is_ok());
        assert_eq!(
            attested_limit(&ring, &POLICY, &att(1, 1), None, 5_600),
            Err(WageLimitError::KeyRetired)
        );
        ring.rotate(true, 3, 0, 6_000).unwrap();
        assert_eq!(ring.check_key(1, 6_000), Err(WageLimitError::KeyRetired));
        assert_eq!(ring.check_key(2, 6_000), Err(WageLimitError::KeyRetired));
        assert_eq!(ring.check_key(9, 6_000), Err(WageLimitError::UnknownKey));
    }

    #[test]
    fn rotation_rejects_reused_ids_and_long_grace() {
        let mut ring = Keyring::new(5);
        assert_eq!(ring.rotate(true, 5, 0, 0), Err(WageLimitError::KeyIdReused));
        assert_eq!(ring.rotate(true, 4, 0, 0), Err(WageLimitError::KeyIdReused));
        assert_eq!(
            ring.rotate(true, 6, MAX_ROTATION_GRACE_SECS + 1, 0),
            Err(WageLimitError::GraceTooLong)
        );
    }

    #[test]
    fn revocation_is_immediate_and_skips_grace() {
        let mut ring = Keyring::new(1);
        ring.rotate(true, 2, 3_600, 2_000).unwrap();
        ring.revoke(true, 1).unwrap();
        assert_eq!(
            attested_limit(&ring, &POLICY, &att(1, 1), None, 2_100),
            Err(WageLimitError::KeyRevoked)
        );
        ring.revoke(true, 2).unwrap();
        assert_eq!(ring.check_key(2, 2_100), Err(WageLimitError::KeyRevoked));
        // rotating away from a revoked key gives it no grace
        ring.rotate(true, 3, 3_600, 2_200).unwrap();
        assert_eq!(ring.previous_key_id, None);
        assert_eq!(ring.revoke(true, 1), Err(WageLimitError::UnknownKey));
        assert_eq!(
            ring.revoke(false, 3),
            Err(WageLimitError::UnauthorizedAdmin)
        );
    }

    #[test]
    fn hostile_attestations_are_refused() {
        let ring = Keyring::new(1);
        assert_eq!(
            attested_limit(&ring, &POLICY, &att(1, 5), Some(5), 2_000),
            Err(WageLimitError::ReplayedNonce)
        );
        assert_eq!(
            attested_limit(&ring, &POLICY, &att(1, 4), Some(5), 2_000),
            Err(WageLimitError::ReplayedNonce)
        );
        assert_eq!(
            attested_limit(&ring, &POLICY, &att(1, 1), None, 999),
            Err(WageLimitError::AttestationFromFuture)
        );
        assert_eq!(
            attested_limit(&ring, &POLICY, &att(1, 1), None, 50_000),
            Err(WageLimitError::AttestationExpired)
        );
        assert_eq!(
            attested_limit(&ring, &POLICY, &att(1, 1), None, 1_000 + 86_401),
            Err(WageLimitError::AttestationExpired)
        );
        let negative = Attestation {
            monthly_wage: -1,
            ..att(1, 1)
        };
        assert_eq!(
            attested_limit(&ring, &POLICY, &negative, None, 2_000),
            Err(WageLimitError::InvalidAmount)
        );
        let huge = Attestation {
            monthly_wage: i128::MAX,
            ..att(1, 1)
        };
        assert_eq!(
            attested_limit(&ring, &POLICY, &huge, None, 2_000),
            Err(WageLimitError::Overflow)
        );
    }
}
