// SPDX-License-Identifier: MIT

#![no_std]

pub mod quorum;
pub mod delegation;
pub mod timelock;

#[cfg(test)]
mod test;

use soroban_sdk::{contract, contractimpl, symbol_short, Address, BytesN, Env, Symbol};

use timelock::QueuedAction;

pub const GOVERNANCE_ADMIN: Symbol = symbol_short!("ADMIN");
pub const TIMELOCK_DELAY_CONFIG: Symbol = symbol_short!("TL_DELAY");

#[contract]
pub struct GovernanceContract;

#[contractimpl]
impl GovernanceContract {
    /// Initialize governance with admin and timelock delay configuration
    pub fn initialize(env: Env, admin: Address, timelock_delay: u64) {
        if env.storage().instance().has(&GOVERNANCE_ADMIN) {
            panic!("Already initialized");
        }
        if !timelock::validate_delay(timelock_delay) {
            panic!("Invalid timelock delay");
        }
        env.storage().instance().set(&GOVERNANCE_ADMIN, &admin);
        env.storage().instance().set(&TIMELOCK_DELAY_CONFIG, &timelock_delay);
    }

    /// Set the timelock delay for proposal execution (#1453).
    /// Must stay inside the `[1 h, 30 d]` window enforced by `timelock`.
    pub fn set_timelock_delay(env: Env, caller: Address, delay: u64) {
        Self::require_admin(&env, &caller);
        if !timelock::validate_delay(delay) {
            panic!("Invalid timelock delay");
        }
        env.storage().instance().set(&TIMELOCK_DELAY_CONFIG, &delay);
    }

    /// Get the current timelock delay
    pub fn get_timelock_delay(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&TIMELOCK_DELAY_CONFIG)
            .unwrap_or(86400) // Default 1 day in seconds
    }

    /// Queue a governance action behind the timelock. `payload_hash` commits
    /// the action's arguments; execution must present the same hash.
    pub fn queue_action(
        env: Env,
        caller: Address,
        action: Symbol,
        payload_hash: BytesN<32>,
    ) -> u64 {
        Self::require_admin(&env, &caller);
        timelock::schedule(&env, caller, action, payload_hash)
    }

    /// Execute a queued action once its timelock has elapsed (or, inside the
    /// emergency window, before — see `timelock::execute`).
    pub fn execute_action(env: Env, caller: Address, id: u64, payload_hash: BytesN<32>) {
        Self::require_admin(&env, &caller);
        timelock::execute(&env, caller, id, payload_hash);
    }

    /// Cancel a pending action before it executes.
    pub fn cancel_action(env: Env, caller: Address, id: u64) {
        Self::require_admin(&env, &caller);
        timelock::cancel(&env, caller, id);
    }

    /// Look up a queued action.
    pub fn get_action(env: Env, id: u64) -> Option<QueuedAction> {
        timelock::get_action(&env, id)
    }

    /// Set veto window duration in seconds.
    pub fn set_veto_window(env: Env, caller: Address, window_secs: u64) {
        Self::require_admin(&env, &caller);
        timelock::set_veto_window(&env, window_secs);
    }

    /// Get the current veto window duration.
    pub fn get_veto_window(env: Env) -> u64 {
        timelock::get_veto_window(&env)
    }

    /// Enable emergency governance fast-path for critical situations (#1455).
    /// The bypass auto-expires after `timelock::EMERGENCY_WINDOW_SECS`.
    pub fn enable_emergency_mode(env: Env, caller: Address) {
        Self::require_admin(&env, &caller);
        timelock::enable_emergency(&env, caller);
    }

    /// Disable emergency governance fast-path
    pub fn disable_emergency_mode(env: Env, caller: Address) {
        Self::require_admin(&env, &caller);
        timelock::disable_emergency(&env, caller);
    }

    /// Check if emergency mode is active
    pub fn is_emergency_mode(env: Env) -> bool {
        timelock::is_emergency_active(&env)
    }

    /// Set quorum configuration (#1454)
    pub fn set_quorum(env: Env, caller: Address, threshold: i128) {
        Self::require_admin(&env, &caller);
        if threshold <= 0 {
            panic!("Invalid quorum threshold");
        }
        quorum::set_quorum_config(&env, threshold);
    }

    /// Get current quorum configuration
    pub fn get_quorum(env: Env) -> i128 {
        quorum::get_quorum_config(&env)
    }

    /// Delegate voting power (#1452)
    pub fn delegate_votes(env: Env, delegator: Address, delegate: Address) {
        delegation::delegate_voting_power(&env, delegator, delegate);
    }

    /// Revoke voting power delegation
    pub fn revoke_delegation(env: Env, delegator: Address) {
        delegation::revoke_delegation(&env, delegator);
    }

    /// Get the delegate of an address
    pub fn get_delegate(env: Env, delegator: Address) -> Option<Address> {
        delegation::get_delegate(&env, delegator)
    }

    fn require_admin(env: &Env, caller: &Address) {
        caller.require_auth();
        let admin: Address = env
            .storage()
            .instance()
            .get(&GOVERNANCE_ADMIN)
            .unwrap_or_else(|| panic!("Not initialized"));
        if *caller != admin {
            panic!("Not authorized");
        }
    }
}
