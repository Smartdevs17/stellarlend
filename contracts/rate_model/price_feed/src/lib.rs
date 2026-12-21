#![no_std]
use soroban_sdk::{contract, contractimpl, contracterror, Address, Env, Symbol, symbol_short, BytesN, Map};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum PriceFeedError {
    PriceStale = 1,
    PriceZeroOrNegative = 2,
    OracleNotFound = 3,
    Unauthorized = 4,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub enum DataKey {
    Price(Address),
    Admin,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct PriceQuote {
    pub price: i128,
    pub timestamp: u64,
    pub decimals: u32,
}

const DEFAULT_MAX_STALENESS_SECONDS: u64 = 300;

#[contract]
pub struct PriceFeed;

#[contractimpl]
impl PriceFeed {
    /// Initialize the price feed contract with an admin.
    pub fn initialize(env: Env, admin: Address) {
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);
    }

    /// Set a price for an asset (admin only).
    pub fn set_price(
        env: Env,
        admin: Address,
        asset: Address,
        price: i128,
        timestamp: u64,
        decimals: u32,
    ) -> Result<(), PriceFeedError> {
        let stored_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(PriceFeedError::Unauthorized)?;
        if admin != stored_admin {
            return Err(PriceFeedError::Unauthorized);
        }

        if price <= 0 {
            return Err(PriceFeedError::PriceZeroOrNegative);
        }

        let now = env.ledger().timestamp();
        if timestamp > now + 30 {
            return Err(PriceFeedError::PriceStale);
        }

        let quote = PriceQuote { price, timestamp, decimals };
        env.storage().persistent().set(&DataKey::Price(asset), &quote);

        env.events().publish(
            (symbol_short!("PRICE_SET"), asset.clone()),
            (price, timestamp),
        );

        Ok(())
    }

    /// Get the current price quote for an asset.
    pub fn get_price(env: Env, asset: Address) -> Result<PriceQuote, PriceFeedError> {
        let quote: PriceQuote = env
            .storage()
            .persistent()
            .get(&DataKey::Price(asset))
            .ok_or(PriceFeedError::OracleNotFound)?;

        let now = env.ledger().timestamp();
        if now > quote.timestamp + DEFAULT_MAX_STALENESS_SECONDS {
            return Err(PriceFeedError::PriceStale);
        }

        Ok(quote)
    }

    /// Get the admin address.
    pub fn get_admin(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::Admin)
    }
}
