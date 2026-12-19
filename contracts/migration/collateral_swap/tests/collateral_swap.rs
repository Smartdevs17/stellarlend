#![cfg(test)]

use soroban_sdk::{contract, contractimpl, testutils::Address as _, Address, Env, Error};
use stellarlend_collateral_swap::{CollateralSwap, CollateralSwapClient, CollateralSwapError};

#[contract]
struct MockSwapRouter;

#[contractimpl]
impl MockSwapRouter {
    pub fn swap(
        _env: Env,
        _borrower: Address,
        _token_in: Address,
        _token_out: Address,
        amount_in: i128,
        _min_amount_out: i128,
    ) -> i128 {
        amount_in - amount_in / 1_000
    }
}

#[contract]
struct ZeroOutputRouter;

#[contractimpl]
impl ZeroOutputRouter {
    pub fn swap(
        _env: Env,
        _borrower: Address,
        _token_in: Address,
        _token_out: Address,
        _amount_in: i128,
        _min_amount_out: i128,
    ) -> i128 {
        0
    }
}

fn setup() -> (Env, Address, Address, Address, Address, Address, Address) {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register_contract(None, CollateralSwap);
    let client = CollateralSwapClient::new(&env, &contract_id);
    let admin = Address::generate(&env);
    let router = Address::generate(&env);
    let borrower = Address::generate(&env);
    let token_in = Address::generate(&env);
    let token_out = Address::generate(&env);
    client.initialize(&admin);
    (env, contract_id, admin, router, borrower, token_in, token_out)
}

#[test]
fn swap_calls_only_an_allow_listed_router_and_checks_slippage() {
    let (env, contract_id, admin, _router, borrower, token_in, token_out) = setup();
    let client = CollateralSwapClient::new(&env, &contract_id);
    let unlisted_router = Address::generate(&env);

    assert_eq!(
        client.try_swap(&borrower, &unlisted_router, &token_in, &token_out, &10_000, &9_000),
        Err(Ok(Error::from_contract_error(
            CollateralSwapError::RouterNotAllowed as u32
        )))
    );

    let router_id = env.register_contract(None, MockSwapRouter);
    client.set_router(&admin, &router_id, &true);
    assert!(client.is_router_allowed(&router_id));
    assert!(!client.is_router_allowed(&unlisted_router));

    assert_eq!(
        client.swap(&borrower, &router_id, &token_in, &token_out, &10_000, &9_990),
        9_990
    );
    assert_eq!(
        client.try_swap(&borrower, &router_id, &token_in, &token_out, &10_000, &9_991),
        Err(Ok(Error::from_contract_error(
            CollateralSwapError::SlippageExceeded as u32
        )))
    );

    let zero_router = env.register_contract(None, ZeroOutputRouter);
    client.set_router(&admin, &zero_router, &true);
    assert_eq!(
        client.try_swap(&borrower, &zero_router, &token_in, &token_out, &10_000, &1),
        Err(Ok(Error::from_contract_error(
            CollateralSwapError::InvalidRouterOutput as u32
        )))
    );
}

#[test]
fn only_the_configured_admin_can_manage_the_bounded_allow_list() {
    let (env, contract_id, admin, router, _borrower, _token_in, _token_out) = setup();
    let client = CollateralSwapClient::new(&env, &contract_id);
    let intruder = Address::generate(&env);

    assert_eq!(
        client.try_set_router(&intruder, &router, &true),
        Err(Ok(Error::from_contract_error(
            CollateralSwapError::UnauthorizedAdmin as u32
        )))
    );
    client.set_router(&admin, &router, &true);
    client.set_router(&admin, &router, &true);
    assert!(client.is_router_allowed(&router));
    for _ in 1..stellarlend_collateral_swap::MAX_ROUTERS {
        client.set_router(&admin, &Address::generate(&env), &true);
    }
    client.set_router(&admin, &router, &true);
    assert_eq!(
        client.try_set_router(&admin, &Address::generate(&env), &true),
        Err(Ok(Error::from_contract_error(
            CollateralSwapError::RouterListFull as u32
        )))
    );

    client.set_router(&admin, &router, &false);
    assert!(!client.is_router_allowed(&router));
    client.set_router(&admin, &router, &false);
    client.set_router(&admin, &router, &true);
    assert!(client.is_router_allowed(&router));
}

#[test]
fn rejects_invalid_swap_arguments_before_router_execution() {
    let (env, contract_id, admin, _router, borrower, token_in, token_out) = setup();
    let client = CollateralSwapClient::new(&env, &contract_id);
    let router_id = env.register_contract(None, MockSwapRouter);
    client.set_router(&admin, &router_id, &true);

    assert_eq!(
        client.try_swap(&borrower, &router_id, &token_in, &token_in, &1, &1),
        Err(Ok(Error::from_contract_error(
            CollateralSwapError::InvalidTokenPair as u32
        )))
    );
    assert_eq!(
        client.try_swap(&borrower, &router_id, &token_in, &token_out, &0, &1),
        Err(Ok(Error::from_contract_error(
            CollateralSwapError::InvalidAmount as u32
        )))
    );
    assert_eq!(
        client.try_swap(&borrower, &router_id, &token_in, &token_out, &1, &0),
        Err(Ok(Error::from_contract_error(
            CollateralSwapError::InvalidSlippageLimit as u32
        )))
    );
}
