#![no_std]
use soroban_sdk::{contract, contractimpl, contracterror, Address, Env, Symbol, symbol_short, BytesN, Vec};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum MisreportEvidenceError {
    InvalidReport = 1,
    AlreadyReported = 2,
    EvidenceNotFound = 3,
    InsufficientReward = 4,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub enum MisreportType {
    PriceManipulation = 0,
    TimestampTampering = 1,
    VolumeInflation = 2,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct MisreportEvidence {
    pub reporter: Address,
    pub reported_contract: Address,
    pub misreport_type: MisreportType,
    pub evidence_hash: BytesN<32>,
    pub reported_at: u64,
    pub resolved: bool,
}

#[contract]
pub struct MisreportEvidenceRegistry;

#[contractimpl]
impl MisreportEvidenceRegistry {
    /// Submit misreport evidence against a contract.
    ///
    /// Evidence is stored immutably and can be resolved by an admin. The
    /// reporter may receive a reward upon successful resolution.
    ///
    /// # Arguments
    /// * `env` - Execution environment.
    /// * `reporter` - Address submitting the evidence.
    /// * `reported_contract` - Contract being reported.
    /// * `misreport_type` - Type of misreport.
    /// * `evidence_hash` - Hash of off-chain evidence.
    ///
    /// # Returns
    /// * `Ok(())` - Evidence recorded.
    /// * `Err(MisreportEvidenceError)` on validation failure.
    pub fn submit_evidence(
        env: Env,
        reporter: Address,
        reported_contract: Address,
        misreport_type: MisreportType,
        evidence_hash: BytesN<32>,
    ) -> Result<(), MisreportEvidenceError> {
        reporter.require_auth();

        let now = env.ledger().timestamp();
        let evidence_id = env
            .storage()
            .persistent()
            .get::<_, u64>(&soroban_sdk::BytesN::from_array(&env, &[0; 32]))
            .unwrap_or(0)
            .saturating_add(1);

        let evidence = MisreportEvidence {
            reporter: reporter.clone(),
            reported_contract,
            misreport_type,
            evidence_hash,
            reported_at: now,
            resolved: false,
        };

        let key = soroban_sdk::BytesN::from_array(&env, &evidence_id.to_le_bytes());
        env.storage().persistent().set(&key, &evidence);

        // Increment evidence counter
        let counter_key = soroban_sdk::BytesN::from_array(&env, &[0; 32]);
        env.storage()
            .persistent()
            .set(&counter_key, &evidence_id);

        env.events().publish(
            (symbol_short!("EVIDENCE_SUBMITTED"), reporter.clone()),
            (evidence_id, reported_contract, evidence_hash, now),
        );

        Ok(())
    }

    /// Resolve a submitted evidence item (admin only).
    ///
    /// # Arguments
    /// * `env` - Execution environment.
    /// * `admin` - Admin address (must be authorized).
    /// * `evidence_id` - ID of the evidence to resolve.
    /// * `reward_bps` - Reward in basis points to pay the reporter.
    ///
    /// # Returns
    /// * `Ok(())` - Evidence resolved.
    /// * `Err(MisreportEvidenceError)` if not found or not authorized.
    pub fn resolve_evidence(
        env: Env,
        admin: Address,
        evidence_id: u64,
        reward_bps: u32,
    ) -> Result<(), MisreportEvidenceError> {
        admin.require_auth();

        let key = soroban_sdk::BytesN::from_array(&env, &evidence_id.to_le_bytes());
        let mut evidence: MisreportEvidence = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(MisreportEvidenceError::EvidenceNotFound)?;

        if evidence.resolved {
            return Err(MisreportEvidenceError::AlreadyReported);
        }

        evidence.resolved = true;
        env.storage().persistent().set(&key, &evidence);

        env.events().publish(
            (symbol_short!("EVIDENCE_RESOLVED"), admin.clone()),
            (evidence_id, evidence.reporter, reward_bps, env.ledger().timestamp()),
        );

        Ok(())
    }

    /// Query evidence by ID.
    pub fn get_evidence(
        env: Env,
        evidence_id: u64,
    ) -> Option<MisreportEvidence> {
        let key = soroban_sdk::BytesN::from_array(&env, &evidence_id.to_le_bytes());
        env.storage().persistent().get(&key)
    }
}
