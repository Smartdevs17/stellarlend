// SPDX-License-Identifier: MIT
//! Enforced timelock for governance actions.
//!
//! `TIMELOCK_DELAY_CONFIG` used to be a free-floating config value that
//! nothing read on an execution path: every admin entrypoint took effect
//! instantly, `set_timelock_delay` accepted a zero delay, and emergency mode
//! was a permanent, silent bypass flag. This module makes the delay binding:
//!
//! * admin actions are committed via [`schedule`] with a hash of their
//!   payload and become executable only after the configured delay elapses;
//! * [`execute`] re-checks the payload hash, so a queued action cannot be
//!   swapped for a different payload while it waits;
//! * queued actions expire [`ACTION_GRACE_SECS`] after their ETA instead of
//!   lingering as latent, forgotten mutations;
//! * emergency mode auto-expires after [`EMERGENCY_WINDOW_SECS`] and every
//!   use of the bypass emits its own event, so it cannot silently neuter the
//!   timelock forever.
//!
//! Every state transition publishes an event for off-chain monitoring.

use soroban_sdk::{contracttype, symbol_short, Address, BytesN, Env, Symbol};

use crate::TIMELOCK_DELAY_CONFIG;

/// Floor on the configured delay: 1 hour. A zero delay would make the
/// timelock decorative.
pub const MIN_TIMELOCK_DELAY_SECS: u64 = 3_600;
/// Ceiling on the configured delay: 30 days.
pub const MAX_TIMELOCK_DELAY_SECS: u64 = 2_592_000;
/// Execution window after the ETA; afterwards the action expires.
pub const ACTION_GRACE_SECS: u64 = 1_209_600;
/// Emergency mode switches itself off this long after being enabled.
pub const EMERGENCY_WINDOW_SECS: u64 = 86_400;

const NEXT_ID_KEY: Symbol = symbol_short!("TL_NEXT");
const ACTION_KEY: Symbol = symbol_short!("TL_ACT");
const EMERGENCY_UNTIL_KEY: Symbol = symbol_short!("EMERG_TTL");
const VETO_WINDOW_KEY: Symbol = symbol_short!("VETO_WIN");
const EVENT_TOPIC: Symbol = symbol_short!("timelock");

/// Lifecycle state of a queued action.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ActionState {
    Pending = 0,
    Executed = 1,
    Cancelled = 2,
}

/// A committed governance action waiting out its timelock.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QueuedAction {
    pub id: u64,
    /// Named governance action, e.g. `set_quorum`.
    pub action: Symbol,
    /// Hash of the action payload committed at schedule time. The executor
    /// must present the same hash, preventing payload substitution.
    pub payload_hash: BytesN<32>,
    pub proposer: Address,
    /// Timestamp the action was committed.
    pub scheduled_at: u64,
    /// Earliest timestamp at which `execute` succeeds.
    pub eta: u64,
    /// Latest timestamp at which `execute` succeeds.
    pub expires_at: u64,
    pub state: ActionState,
}

/// Whether a delay is inside the allowed `[1 h, 30 d]` window.
pub fn validate_delay(delay: u64) -> bool {
    (MIN_TIMELOCK_DELAY_SECS..=MAX_TIMELOCK_DELAY_SECS).contains(&delay)
}

/// Commit an action for later execution; returns its id.
pub fn schedule(env: &Env, proposer: Address, action: Symbol, payload_hash: BytesN<32>) -> u64 {
    let now = env.ledger().timestamp();
    let delay: u64 = env
        .storage()
        .instance()
        .get(&TIMELOCK_DELAY_CONFIG)
        .unwrap_or(MIN_TIMELOCK_DELAY_SECS);
    // The stored delay is validated on write, but clamp anyway so a legacy
    // zero-delay config can never produce an instantly-executable action.
    let delay = delay.max(MIN_TIMELOCK_DELAY_SECS);

    let id: u64 = env.storage().instance().get(&NEXT_ID_KEY).unwrap_or(1u64);
    env.storage().instance().set(&NEXT_ID_KEY, &(id + 1));

    let eta = now.saturating_add(delay);
    let queued = QueuedAction {
        id,
        action: action.clone(),
        payload_hash: payload_hash.clone(),
        proposer: proposer.clone(),
        scheduled_at: now,
        eta,
        expires_at: eta.saturating_add(ACTION_GRACE_SECS),
        state: ActionState::Pending,
    };
    env.storage().persistent().set(&(ACTION_KEY, id), &queued);

    env.events().publish(
        (EVENT_TOPIC, symbol_short!("schedule")),
        (id, proposer, action, payload_hash, eta),
    );
    id
}

/// Execute a queued action whose timelock has elapsed.
///
/// While emergency mode is active the ETA check is waived — but the payload
/// hash, expiry, and single-execution checks still apply, and the bypass is
/// reported through a dedicated `emergency` event.
pub fn execute(env: &Env, executor: Address, id: u64, payload_hash: BytesN<32>) {
    let mut queued = load(env, id);
    match queued.state {
        ActionState::Executed => panic!("Action already executed"),
        ActionState::Cancelled => panic!("Action cancelled"),
        ActionState::Pending => {}
    }

    let now = env.ledger().timestamp();
    if now > queued.expires_at {
        panic!("Action expired");
    }
    let emergency_bypass = now < queued.eta;
    if emergency_bypass && !is_emergency_active(env) {
        panic!("Timelock not elapsed");
    }
    if payload_hash != queued.payload_hash {
        panic!("Payload hash mismatch");
    }

    queued.state = ActionState::Executed;
    env.storage().persistent().set(&(ACTION_KEY, id), &queued);

    env.events().publish(
        (EVENT_TOPIC, symbol_short!("execute")),
        (id, executor.clone(), queued.action.clone()),
    );
    if emergency_bypass {
        env.events().publish(
            (EVENT_TOPIC, symbol_short!("em_exec")),
            (id, executor, queued.action),
        );
    }
}

/// Cancel a pending action before it executes.
pub fn cancel(env: &Env, admin: Address, id: u64) {
    let mut queued = load(env, id);
    match queued.state {
        ActionState::Executed => panic!("Action already executed"),
        ActionState::Cancelled => panic!("Action cancelled"),
        ActionState::Pending => {}
    }
    queued.state = ActionState::Cancelled;
    env.storage().persistent().set(&(ACTION_KEY, id), &queued);

    env.events()
        .publish((EVENT_TOPIC, symbol_short!("cancel")), (id, admin));
}

/// Look up a queued action.
pub fn get_action(env: &Env, id: u64) -> Option<QueuedAction> {
    env.storage().persistent().get(&(ACTION_KEY, id))
}

/// Enable the emergency bypass for [`EMERGENCY_WINDOW_SECS`].
pub fn enable_emergency(env: &Env, admin: Address) {
    let until = env
        .ledger()
        .timestamp()
        .saturating_add(EMERGENCY_WINDOW_SECS);
    env.storage().instance().set(&EMERGENCY_UNTIL_KEY, &until);
    env.events()
        .publish((EVENT_TOPIC, symbol_short!("em_on")), (admin, until));
}

/// Disable the emergency bypass before its window closes.
pub fn disable_emergency(env: &Env, admin: Address) {
    env.storage().instance().remove(&EMERGENCY_UNTIL_KEY);
    env.events()
        .publish((EVENT_TOPIC, symbol_short!("em_off")), admin);
}

/// Whether the emergency bypass is currently active. Expiry is evaluated on
/// read, so a forgotten emergency flag cannot outlive its window.
pub fn is_emergency_active(env: &Env) -> bool {
    let until: u64 = env
        .storage()
        .instance()
        .get(&EMERGENCY_UNTIL_KEY)
        .unwrap_or(0);
    env.ledger().timestamp() < until
}

/// Set the veto window duration in seconds.
pub fn set_veto_window(env: &Env, window_secs: u64) {
    env.storage().instance().set(&VETO_WINDOW_KEY, &window_secs);
}

/// Get the current veto window duration.
pub fn get_veto_window(env: &Env) -> u64 {
    env.storage().instance().get(&VETO_WINDOW_KEY).unwrap_or(0)
}

fn load(env: &Env, id: u64) -> QueuedAction {
    env.storage()
        .persistent()
        .get(&(ACTION_KEY, id))
        .unwrap_or_else(|| panic!("Action not found"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{GovernanceContract, GovernanceContractClient};
    use soroban_sdk::testutils::{Address as _, Ledger};
    use soroban_sdk::{Address, BytesN, Env};

    const DELAY: u64 = MIN_TIMELOCK_DELAY_SECS;

    fn setup() -> (Env, GovernanceContractClient<'static>, Address) {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register(GovernanceContract, ());
        let client = GovernanceContractClient::new(&env, &contract_id);
        let admin = Address::generate(&env);
        client.initialize(&admin, &DELAY);
        (env, client, admin)
    }

    fn hash(env: &Env, byte: u8) -> BytesN<32> {
        BytesN::from_array(env, &[byte; 32])
    }

    fn warp_to(env: &Env, timestamp: u64) {
        env.ledger().with_mut(|li| li.timestamp = timestamp);
    }

    #[test]
    #[should_panic(expected = "Invalid timelock delay")]
    fn initialize_rejects_zero_delay() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register(GovernanceContract, ());
        let client = GovernanceContractClient::new(&env, &contract_id);
        client.initialize(&Address::generate(&env), &0u64);
    }

    #[test]
    #[should_panic(expected = "Invalid timelock delay")]
    fn set_timelock_delay_rejects_below_floor() {
        let (_env, client, admin) = setup();
        client.set_timelock_delay(&admin, &(MIN_TIMELOCK_DELAY_SECS - 1));
    }

    #[test]
    #[should_panic(expected = "Invalid timelock delay")]
    fn set_timelock_delay_rejects_above_ceiling() {
        let (_env, client, admin) = setup();
        client.set_timelock_delay(&admin, &(MAX_TIMELOCK_DELAY_SECS + 1));
    }

    #[test]
    fn schedule_assigns_sequential_ids_and_eta() {
        let (env, client, admin) = setup();
        warp_to(&env, 1_000);
        let first = client.queue_action(&admin, &symbol_short!("set_q"), &hash(&env, 1));
        let second = client.queue_action(&admin, &symbol_short!("set_q"), &hash(&env, 2));
        assert_eq!(first, 1);
        assert_eq!(second, 2);

        let action = client.get_action(&first).unwrap();
        assert_eq!(action.scheduled_at, 1_000);
        assert_eq!(action.eta, 1_000 + DELAY);
        assert_eq!(action.expires_at, 1_000 + DELAY + ACTION_GRACE_SECS);
        assert_eq!(action.state, ActionState::Pending);
    }

    #[test]
    #[should_panic(expected = "Timelock not elapsed")]
    fn execute_before_eta_is_rejected() {
        let (env, client, admin) = setup();
        warp_to(&env, 1_000);
        let id = client.queue_action(&admin, &symbol_short!("set_q"), &hash(&env, 1));
        warp_to(&env, 1_000 + DELAY - 1);
        client.execute_action(&admin, &id, &hash(&env, 1));
    }

    #[test]
    fn execute_after_eta_succeeds_once() {
        let (env, client, admin) = setup();
        warp_to(&env, 1_000);
        let id = client.queue_action(&admin, &symbol_short!("set_q"), &hash(&env, 1));
        warp_to(&env, 1_000 + DELAY);
        client.execute_action(&admin, &id, &hash(&env, 1));
        assert_eq!(client.get_action(&id).unwrap().state, ActionState::Executed);
    }

    #[test]
    #[should_panic(expected = "Action already executed")]
    fn double_execute_is_rejected() {
        let (env, client, admin) = setup();
        warp_to(&env, 1_000);
        let id = client.queue_action(&admin, &symbol_short!("set_q"), &hash(&env, 1));
        warp_to(&env, 1_000 + DELAY);
        client.execute_action(&admin, &id, &hash(&env, 1));
        client.execute_action(&admin, &id, &hash(&env, 1));
    }

    #[test]
    #[should_panic(expected = "Payload hash mismatch")]
    fn payload_substitution_is_rejected() {
        let (env, client, admin) = setup();
        warp_to(&env, 1_000);
        let id = client.queue_action(&admin, &symbol_short!("set_q"), &hash(&env, 1));
        warp_to(&env, 1_000 + DELAY);
        client.execute_action(&admin, &id, &hash(&env, 2));
    }

    #[test]
    #[should_panic(expected = "Action cancelled")]
    fn cancelled_action_cannot_execute() {
        let (env, client, admin) = setup();
        warp_to(&env, 1_000);
        let id = client.queue_action(&admin, &symbol_short!("set_q"), &hash(&env, 1));
        client.cancel_action(&admin, &id);
        warp_to(&env, 1_000 + DELAY);
        client.execute_action(&admin, &id, &hash(&env, 1));
    }

    #[test]
    #[should_panic(expected = "Action expired")]
    fn expired_action_cannot_execute() {
        let (env, client, admin) = setup();
        warp_to(&env, 1_000);
        let id = client.queue_action(&admin, &symbol_short!("set_q"), &hash(&env, 1));
        warp_to(&env, 1_000 + DELAY + ACTION_GRACE_SECS + 1);
        client.execute_action(&admin, &id, &hash(&env, 1));
    }

    #[test]
    #[should_panic(expected = "Action not found")]
    fn unknown_action_cannot_execute() {
        let (env, client, admin) = setup();
        client.execute_action(&admin, &99u64, &hash(&env, 1));
    }

    #[test]
    fn emergency_mode_allows_early_execution_and_expires() {
        let (env, client, admin) = setup();
        warp_to(&env, 1_000);
        client.enable_emergency_mode(&admin);
        assert!(client.is_emergency_mode());

        let id = client.queue_action(&admin, &symbol_short!("set_q"), &hash(&env, 1));
        client.execute_action(&admin, &id, &hash(&env, 1));
        assert_eq!(client.get_action(&id).unwrap().state, ActionState::Executed);

        // The bypass switches itself off after its window.
        warp_to(&env, 1_000 + EMERGENCY_WINDOW_SECS);
        assert!(!client.is_emergency_mode());
    }

    #[test]
    #[should_panic(expected = "Timelock not elapsed")]
    fn expired_emergency_mode_no_longer_bypasses() {
        let (env, client, admin) = setup();
        warp_to(&env, 1_000);
        client.enable_emergency_mode(&admin);
        warp_to(&env, 1_000 + EMERGENCY_WINDOW_SECS);
        let id = client.queue_action(&admin, &symbol_short!("set_q"), &hash(&env, 1));
        client.execute_action(&admin, &id, &hash(&env, 1));
    }

    #[test]
    #[should_panic(expected = "Timelock not elapsed")]
    fn disabled_emergency_mode_no_longer_bypasses() {
        let (env, client, admin) = setup();
        warp_to(&env, 1_000);
        client.enable_emergency_mode(&admin);
        client.disable_emergency_mode(&admin);
        let id = client.queue_action(&admin, &symbol_short!("set_q"), &hash(&env, 1));
        client.execute_action(&admin, &id, &hash(&env, 1));
    }

    #[test]
    #[should_panic(expected = "Not authorized")]
    fn non_admin_cannot_schedule() {
        let (env, client, _admin) = setup();
        let outsider = Address::generate(&env);
        client.queue_action(&outsider, &symbol_short!("set_q"), &hash(&env, 1));
    }

    #[test]
    #[should_panic(expected = "Not authorized")]
    fn non_admin_cannot_execute() {
        let (env, client, admin) = setup();
        warp_to(&env, 1_000);
        let id = client.queue_action(&admin, &symbol_short!("set_q"), &hash(&env, 1));
        warp_to(&env, 1_000 + DELAY);
        let outsider = Address::generate(&env);
        client.execute_action(&outsider, &id, &hash(&env, 1));
    }

    #[test]
    #[should_panic(expected = "Not authorized")]
    fn non_admin_cannot_enable_emergency_mode() {
        let (env, client, _admin) = setup();
        let outsider = Address::generate(&env);
        client.enable_emergency_mode(&outsider);
    }
}
