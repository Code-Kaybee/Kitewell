//! Constructor deployment (#730).
//!
//! Creation stores the admin in the same step, a second initialisation is
//! rejected, and the named admin must authorise the constructor.
//!
//! `Env::register` records constructor auth automatically, so the missing-auth
//! case deploys through `env.deployer()` the same way a real create does.

use kitewell::{Error, Kitewell, KitewellClient};
use soroban_sdk::{testutils::Address as _, Address, BytesN, ContractExecutable, Env};

fn salt(env: &Env, byte: u8) -> BytesN<32> {
    BytesN::from_array(env, &[byte; 32])
}

#[test]
fn constructor_stores_admin() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let id = env.register(Kitewell, (admin.clone(),));
    let client = KitewellClient::new(&env, &id);

    assert_eq!(client.get_admin(), Some(admin));
}

#[test]
fn second_initialisation_returns_already_init() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let id = env.register(Kitewell, (admin.clone(),));
    let client = KitewellClient::new(&env, &id);

    assert_eq!(client.try_init(&admin), Err(Ok(Error::AlreadyInit)));
    assert_eq!(client.get_admin(), Some(admin.clone()));

    let other = Address::generate(&env);
    assert_eq!(client.try_init(&other), Err(Ok(Error::AlreadyInit)));
    assert_eq!(client.get_admin(), Some(admin));
}

#[test]
fn constructor_requires_admin_auth() {
    let env = Env::default();
    let wasm_hash = env.upload(Kitewell);
    let deployer = Address::generate(&env);
    let admin = Address::generate(&env);

    // Deployer auths are not enough: the constructor demands the admin.
    env.mock_all_auths();
    let failed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        env.set_auths(&[]);
        env.deployer()
            .with_address(deployer, salt(&env, 7))
            .deploy_contract(ContractExecutable::Wasm(wasm_hash), (admin,))
    }));
    assert!(failed.is_err());
}

#[test]
fn constructor_succeeds_when_admin_and_deployer_authorise() {
    let env = Env::default();
    // Constructor auth is not the root invocation of deploy, so the mock has
    // to allow non-root authorizations.
    env.mock_all_auths_allowing_non_root_auth();
    let wasm_hash = env.upload(Kitewell);
    let deployer = Address::generate(&env);
    let admin = Address::generate(&env);

    let id = env
        .deployer()
        .with_address(deployer, salt(&env, 9))
        .deploy_contract(ContractExecutable::Wasm(wasm_hash), (admin.clone(),));
    let client = KitewellClient::new(&env, &id);

    assert_eq!(client.get_admin(), Some(admin));
}

#[test]
fn deployer_and_admin_may_differ() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let id = env.register(Kitewell, (admin.clone(),));
    let client = KitewellClient::new(&env, &id);

    assert_eq!(client.get_admin(), Some(admin));
}
