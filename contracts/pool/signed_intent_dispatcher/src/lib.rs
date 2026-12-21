//! Signed intent dispatcher with short-lived scoped tokens (issue #1970).
//!
//! A pool action (supply, withdraw, borrow, repay) is dispatched only when:
//! - the intent's signature verifies,
//! - the caller's scoped token is live, short-lived and covers the action and pool,
//! - the intent itself has not passed its deadline and its nonce is fresh.
//!
//! Every attempt, accepted or refused, is appended to the audit trail with its
//! outcome, so a reviewer can reconstruct who tried what and why it failed.
#![no_std]

extern crate alloc;

use alloc::collections::BTreeSet;
use alloc::vec::Vec;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    Supply,
    Withdraw,
    Borrow,
    Repay,
}

impl Action {
    pub const fn scope_bit(self) -> u32 {
        match self {
            Action::Supply => 1,
            Action::Withdraw => 1 << 1,
            Action::Borrow => 1 << 2,
            Action::Repay => 1 << 3,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ScopedToken {
    pub holder: u64,
    pub pool: u64,
    /// Bitmask of [`Action::scope_bit`] values.
    pub scopes: u32,
    pub issued_at: u64,
    pub expires_at: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Intent {
    pub holder: u64,
    pub pool: u64,
    pub action: Action,
    pub amount: i128,
    pub nonce: u64,
    pub deadline: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DispatchError {
    BadSignature,
    TokenNotYetValid,
    TokenExpired,
    TokenTtlTooLong,
    HolderMismatch,
    PoolMismatch,
    ScopeMissing,
    IntentExpired,
    InvalidAmount,
    NonceReplayed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AuditEntry {
    pub at: u64,
    pub holder: u64,
    pub pool: u64,
    pub action: Action,
    pub nonce: u64,
    pub outcome: Result<(), DispatchError>,
}

/// Checks an intent signature. The host supplies the real scheme (ed25519 on chain).
pub trait IntentVerifier {
    fn verify(&self, intent: &Intent, signature: &[u8]) -> bool;
}

pub struct Dispatcher {
    max_token_ttl: u64,
    used_nonces: BTreeSet<(u64, u64)>,
    audit: Vec<AuditEntry>,
}

impl Dispatcher {
    pub fn new(max_token_ttl: u64) -> Self {
        Self {
            max_token_ttl,
            used_nonces: BTreeSet::new(),
            audit: Vec::new(),
        }
    }

    pub fn audit_trail(&self) -> &[AuditEntry] {
        &self.audit
    }

    /// Validates and records the intent. On success the nonce is consumed.
    pub fn dispatch<V: IntentVerifier>(
        &mut self,
        verifier: &V,
        token: &ScopedToken,
        intent: &Intent,
        signature: &[u8],
        now: u64,
    ) -> Result<(), DispatchError> {
        let outcome = self.check(verifier, token, intent, signature, now);
        if outcome.is_ok() {
            self.used_nonces.insert((intent.holder, intent.nonce));
        }
        self.audit.push(AuditEntry {
            at: now,
            holder: intent.holder,
            pool: intent.pool,
            action: intent.action,
            nonce: intent.nonce,
            outcome,
        });
        outcome
    }

    fn check<V: IntentVerifier>(
        &self,
        verifier: &V,
        token: &ScopedToken,
        intent: &Intent,
        signature: &[u8],
        now: u64,
    ) -> Result<(), DispatchError> {
        if !verifier.verify(intent, signature) {
            return Err(DispatchError::BadSignature);
        }
        if token.expires_at <= token.issued_at
            || token.expires_at - token.issued_at > self.max_token_ttl
        {
            return Err(DispatchError::TokenTtlTooLong);
        }
        if now < token.issued_at {
            return Err(DispatchError::TokenNotYetValid);
        }
        if now >= token.expires_at {
            return Err(DispatchError::TokenExpired);
        }
        if token.holder != intent.holder {
            return Err(DispatchError::HolderMismatch);
        }
        if token.pool != intent.pool {
            return Err(DispatchError::PoolMismatch);
        }
        if token.scopes & intent.action.scope_bit() == 0 {
            return Err(DispatchError::ScopeMissing);
        }
        if now > intent.deadline {
            return Err(DispatchError::IntentExpired);
        }
        if intent.amount <= 0 {
            return Err(DispatchError::InvalidAmount);
        }
        if self.used_nonces.contains(&(intent.holder, intent.nonce)) {
            return Err(DispatchError::NonceReplayed);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Accepts a signature equal to the intent nonce's little-endian bytes.
    struct NonceSig;
    impl IntentVerifier for NonceSig {
        fn verify(&self, intent: &Intent, signature: &[u8]) -> bool {
            signature == intent.nonce.to_le_bytes()
        }
    }

    const TOKEN: ScopedToken = ScopedToken {
        holder: 7,
        pool: 1,
        scopes: 1 | (1 << 3),
        issued_at: 100,
        expires_at: 400,
    };

    fn intent(action: Action, nonce: u64) -> Intent {
        Intent {
            holder: 7,
            pool: 1,
            action,
            amount: 50,
            nonce,
            deadline: 300,
        }
    }

    fn run(
        d: &mut Dispatcher,
        token: &ScopedToken,
        i: &Intent,
        now: u64,
    ) -> Result<(), DispatchError> {
        d.dispatch(&NonceSig, token, i, &i.nonce.to_le_bytes(), now)
    }

    #[test]
    fn dispatches_an_in_scope_intent_and_audits_it() {
        let mut d = Dispatcher::new(600);
        assert_eq!(run(&mut d, &TOKEN, &intent(Action::Supply, 1), 200), Ok(()));
        assert_eq!(d.audit_trail().len(), 1);
        assert_eq!(d.audit_trail()[0].outcome, Ok(()));
    }

    #[test]
    fn refuses_a_replayed_nonce_but_audits_both_attempts() {
        let mut d = Dispatcher::new(600);
        let i = intent(Action::Repay, 9);
        assert_eq!(run(&mut d, &TOKEN, &i, 200), Ok(()));
        assert_eq!(
            run(&mut d, &TOKEN, &i, 201),
            Err(DispatchError::NonceReplayed)
        );
        assert_eq!(
            d.audit_trail()[1].outcome,
            Err(DispatchError::NonceReplayed)
        );
    }

    #[test]
    fn refuses_a_bad_signature_without_consuming_the_nonce() {
        let mut d = Dispatcher::new(600);
        let i = intent(Action::Supply, 3);
        assert_eq!(
            d.dispatch(&NonceSig, &TOKEN, &i, b"forged", 200),
            Err(DispatchError::BadSignature)
        );
        assert_eq!(run(&mut d, &TOKEN, &i, 200), Ok(()));
    }

    #[test]
    fn refuses_out_of_scope_actions_and_other_pools_or_holders() {
        let mut d = Dispatcher::new(600);
        assert_eq!(
            run(&mut d, &TOKEN, &intent(Action::Borrow, 1), 200),
            Err(DispatchError::ScopeMissing)
        );
        let mut other_pool = intent(Action::Supply, 2);
        other_pool.pool = 2;
        assert_eq!(
            run(&mut d, &TOKEN, &other_pool, 200),
            Err(DispatchError::PoolMismatch)
        );
        let mut other_holder = intent(Action::Supply, 3);
        other_holder.holder = 8;
        assert_eq!(
            run(&mut d, &TOKEN, &other_holder, 200),
            Err(DispatchError::HolderMismatch)
        );
    }

    #[test]
    fn enforces_token_lifetime() {
        let mut d = Dispatcher::new(600);
        assert_eq!(
            run(&mut d, &TOKEN, &intent(Action::Supply, 1), 99),
            Err(DispatchError::TokenNotYetValid)
        );
        assert_eq!(
            run(&mut d, &TOKEN, &intent(Action::Supply, 2), 400),
            Err(DispatchError::TokenExpired)
        );
        let mut strict = Dispatcher::new(60);
        assert_eq!(
            run(&mut strict, &TOKEN, &intent(Action::Supply, 3), 200),
            Err(DispatchError::TokenTtlTooLong)
        );
        let inverted = ScopedToken {
            expires_at: 100,
            ..TOKEN
        };
        assert_eq!(
            run(&mut d, &inverted, &intent(Action::Supply, 4), 100),
            Err(DispatchError::TokenTtlTooLong)
        );
    }

    #[test]
    fn refuses_an_expired_intent_and_non_positive_amounts() {
        let mut d = Dispatcher::new(600);
        assert_eq!(
            run(&mut d, &TOKEN, &intent(Action::Supply, 1), 301),
            Err(DispatchError::IntentExpired)
        );
        let mut zero = intent(Action::Supply, 2);
        zero.amount = 0;
        assert_eq!(
            run(&mut d, &TOKEN, &zero, 200),
            Err(DispatchError::InvalidAmount)
        );
        let mut negative = intent(Action::Supply, 3);
        negative.amount = -5;
        assert_eq!(
            run(&mut d, &TOKEN, &negative, 200),
            Err(DispatchError::InvalidAmount)
        );
    }

    #[test]
    fn nonces_are_scoped_per_holder() {
        let mut d = Dispatcher::new(600);
        assert_eq!(run(&mut d, &TOKEN, &intent(Action::Supply, 1), 200), Ok(()));
        let token8 = ScopedToken { holder: 8, ..TOKEN };
        let mut i8 = intent(Action::Supply, 1);
        i8.holder = 8;
        assert_eq!(run(&mut d, &token8, &i8, 200), Ok(()));
    }
}
