use kitewell::{Kitewell, KitewellClient};
use soroban_sdk::{testutils::Address as _, Address, Env, String};

#[test]
fn register_requires_caller_auth() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let contract_id = env.register(Kitewell, (admin,));
    let client = KitewellClient::new(&env, &contract_id);
    let caller = Address::generate(&env);

    // Drop constructor auths so the later register is unauthenticated.
    env.set_auths(&[]);

    assert!(client
        .try_register(&caller, &String::from_str(&env, "builder"))
        .is_err());
    assert_eq!(client.builder_count(), 0);
}
