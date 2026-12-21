#![no_std]
use soroban_sdk::{contract, contractimpl, contracterror, Address, Env, Symbol, symbol_short, BytesN};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum RewardAccrualError {
    AlreadyAccrued = 1,
    InvalidRewardRate = 2,
    InsufficientFunds = 3,
    AccountNotFound = 4,
}

#[contract]
pub struct RewardAccrual;

#[contractimpl]
impl RewardAccrual {
    /// Accrue rewards for a single account deterministically.
    ///
    /// Rewards are computed as `balance * rate * elapsed / SECONDS_PER_YEAR`
    /// using exact integer arithmetic (no floating point). The result is
    /// deterministic given the same inputs, enabling replay-based auditing.
    ///
    /// # Arguments
    /// * `env` - Execution environment.
    /// * `account` - Account address to accrue rewards for.
    /// * `balance` - Account balance at the accrual snapshot.
    /// * `rate_bps` - Annual reward rate in basis points (1/100 of 1%).
    /// * `elapsed_seconds` - Seconds elapsed since the last accrual.
    /// * `last_accrued_at` - Timestamp of the last accrual (for idempotency).
    ///
    /// # Returns
    /// * `Ok(accrued_reward)` - The computed reward amount.
    /// * `Err(RewardAccrualError)` on validation failure.
    pub fn accrue_reward(
        env: Env,
        account: Address,
        balance: i128,
        rate_bps: u32,
        elapsed_seconds: u64,
        last_accrued_at: u64,
    ) -> Result<i128, RewardAccrualError> {
        if rate_bps > 10_000 {
            return Err(RewardAccrualError::InvalidRewardRate);
        }
        if balance < 0 {
            return Err(RewardAccrualError::InsufficientFunds);
        }

        let now = env.ledger().timestamp();
        if last_accrued_at > now {
            return Err(RewardAccrualError::AlreadyAccrued);
        }

        let actual_elapsed = now.saturating_sub(last_accrued_at);
        if actual_elapsed == 0 {
            return Ok(0);
        }

        // Deterministic reward computation: balance * rate_bps * elapsed / SECONDS_PER_YEAR
        const SECONDS_PER_YEAR: u64 = 365 * 24 * 60 * 60;
        const PRECISION_SCALER: i128 = 1_000_000_000_000; // 10^12 for sub-bps precision

        let numerator = balance
            .checked_mul(rate_bps as i128)
            .and_then(|v| v.checked_mul(actual_elapsed as i128))
            .and_then(|v| v.checked_mul(PRECISION_SCALER))
            .ok_or(RewardAccrualError::InsufficientFunds)?;

        let denominator = SECONDS_PER_YEAR as i128 * 10_000i128; // rate_bps is per 10,000
        let accrued = numerator / denominator;

        env.events().publish(
            (symbol_short!("REWARD_ACCRUED"), account.clone()),
            (accrued, now),
        );

        Ok(accrued)
    }

    /// Batch accrue rewards for multiple accounts in a single call.
    ///
    /// Each account is accrued independently; a failure for one account does
    /// not prevent accrual for others (partial-failure semantics). Results are
    /// returned as a vector of `Result<i128, RewardAccrualError>`.
    ///
    /// # Arguments
    /// * `env` - Execution environment.
    /// * `entries` - Vector of `(account, balance, rate_bps, last_accrued_at)` tuples.
    ///
    /// # Returns
    /// * `Vec<Result<i128, RewardAccrualError>>` - Per-account accrual results.
    pub fn batch_accrue_rewards(
        env: Env,
        entries: soroban_sdk::Vec<(Address, i128, u32, u64)>,
    ) -> soroban_sdk::Vec<Result<i128, RewardAccrualError>> {
        let now = env.ledger().timestamp();
        let mut results = soroban_sdk::Vec::new(env);

        for entry in entries.iter() {
            let (account, balance, rate_bps, last_accrued_at) = entry;
            let elapsed = now.saturating_sub(last_accrued_at);

            let result = if rate_bps > 10_000 {
                Err(RewardAccrualError::InvalidRewardRate)
            } else if balance < 0 {
                Err(RewardAccrualError::InsufficientFunds)
            } else if last_accrued_at > now {
                Err(RewardAccrualError::AlreadyAccrued)
            } else if elapsed == 0 {
                Ok(0i128)
            } else {
                const SECONDS_PER_YEAR: u64 = 365 * 24 * 60 * 60;
                const PRECISION_SCALER: i128 = 1_000_000_000_000;

                let numerator = balance
                    .checked_mul(rate_bps as i128)
                    .and_then(|v| v.checked_mul(elapsed as i128))
                    .and_then(|v| v.checked_mul(PRECISION_SCALER))
                    .unwrap_or(0);

                let denominator = SECONDS_PER_YEAR as i128 * 10_000i128;
                Ok(numerator / denominator)
            };

            if let Ok(accrued) = &result {
                env.events().publish(
                    (symbol_short!("REWARD_ACCRUED"), account.clone()),
                    (*accrued, now),
                );
            }

            results.push_back(result);
        }

        results
    }
}
