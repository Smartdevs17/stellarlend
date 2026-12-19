#![no_std]

use soroban_sdk::{
    contract, contractclient, contracterror, contractimpl, contracttype, symbol_short, Address, Env,
};

pub const MAX_ROUTERS: u32 = 16;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum CollateralSwapError {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    UnauthorizedAdmin = 3,
    RouterNotAllowed = 4,
    RouterListFull = 5,
    InvalidTokenPair = 6,
    InvalidAmount = 7,
    InvalidSlippageLimit = 8,
    SlippageExceeded = 9,
    InvalidRouterOutput = 10,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    Router(Address),
    RouterCount,
}

#[contractclient(name = "SwapRouterClient")]
pub trait SwapRouter {
    fn swap(
        env: Env,
        borrower: Address,
        token_in: Address,
        token_out: Address,
        amount_in: i128,
        min_amount_out: i128,
    ) -> i128;
}

#[contract]
pub struct CollateralSwap;

#[contractimpl]
impl CollateralSwap {
    pub fn initialize(env: Env, admin: Address) -> Result<(), CollateralSwapError> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(CollateralSwapError::AlreadyInitialized);
        }
        admin.require_auth();

        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage()
            .instance()
            .set(&DataKey::RouterCount, &0_u32);
        env.events()
            .publish((symbol_short!("CSADMIN"),), admin);
        Ok(())
    }

    pub fn set_router(
        env: Env,
        admin: Address,
        router: Address,
        allowed: bool,
    ) -> Result<(), CollateralSwapError> {
        Self::require_admin(&env, &admin)?;

        let key = DataKey::Router(router.clone());
        let was_allowed = env.storage().instance().get::<_, bool>(&key).unwrap_or(false);
        if was_allowed == allowed {
            return Ok(());
        }

        let count = env
            .storage()
            .instance()
            .get::<_, u32>(&DataKey::RouterCount)
            .unwrap_or(0);
        if allowed && count >= MAX_ROUTERS {
            return Err(CollateralSwapError::RouterListFull);
        }

        if allowed {
            env.storage().instance().set(&key, &true);
            env.storage()
                .instance()
                .set(&DataKey::RouterCount, &(count + 1));
        } else {
            env.storage().instance().remove(&key);
            env.storage()
                .instance()
                .set(&DataKey::RouterCount, &(count - 1));
        }

        env.events()
            .publish((symbol_short!("CSROUTER"), admin), (router, allowed));
        Ok(())
    }

    pub fn is_router_allowed(env: Env, router: Address) -> bool {
        env.storage()
            .instance()
            .get::<_, bool>(&DataKey::Router(router))
            .unwrap_or(false)
    }

    pub fn swap(
        env: Env,
        borrower: Address,
        router: Address,
        token_in: Address,
        token_out: Address,
        amount_in: i128,
        min_amount_out: i128,
    ) -> Result<i128, CollateralSwapError> {
        borrower.require_auth();

        if !Self::is_router_allowed(env.clone(), router.clone()) {
            return Err(CollateralSwapError::RouterNotAllowed);
        }
        if token_in == token_out {
            return Err(CollateralSwapError::InvalidTokenPair);
        }
        if amount_in <= 0 {
            return Err(CollateralSwapError::InvalidAmount);
        }
        if min_amount_out <= 0 {
            return Err(CollateralSwapError::InvalidSlippageLimit);
        }

        let amount_out = SwapRouterClient::new(&env, &router).swap(
            &borrower,
            &token_in,
            &token_out,
            &amount_in,
            &min_amount_out,
        );
        if amount_out <= 0 {
            return Err(CollateralSwapError::InvalidRouterOutput);
        }
        if amount_out < min_amount_out {
            return Err(CollateralSwapError::SlippageExceeded);
        }

        env.events().publish(
            (symbol_short!("CSWAP"), borrower),
            (router, token_in, token_out, amount_in, amount_out),
        );
        Ok(amount_out)
    }

    fn require_admin(env: &Env, admin: &Address) -> Result<(), CollateralSwapError> {
        admin.require_auth();
        let configured_admin = env
            .storage()
            .instance()
            .get::<_, Address>(&DataKey::Admin)
            .ok_or(CollateralSwapError::NotInitialized)?;
        if configured_admin != admin.clone() {
            return Err(CollateralSwapError::UnauthorizedAdmin);
        }
        Ok(())
    }
}
