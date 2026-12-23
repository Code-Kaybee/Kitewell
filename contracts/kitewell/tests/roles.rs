use kitewell::{Error, Kitewell, KitewellClient, Role};
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, Events as _, Ledger as _, MockAuth, MockAuthInvoke},
    vec, Address, Env, IntoVal, Symbol, Val, Vec,
};

fn execute_latest(env: &Env, client: &KitewellClient, caller: &Address) {
    let page = client.pending_actions(&0, &50);
    let pending = page.get(page.len() - 1).expect("queued action");
    env.ledger().with_mut(|info| {
        info.sequence_number = pending.earliest_ledger;
    });
    client.execute(caller, &pending.id);
}

fn grant_now(env: &Env, client: &KitewellClient, admin: &Address, address: &Address, role: &Role) {
    client.grant_role(admin, address, role);
    execute_latest(env, client, admin);
}

fn mock_invoke(
    env: &Env,
    contract: &Address,
    signer: &Address,
    fn_name: &'static str,
    args: Vec<Val>,
) {
    env.mock_auths(&[MockAuth {
        address: signer,
        invoke: &MockAuthInvoke {
            contract,
            fn_name,
            args,
            sub_invokes: &[],
        },
    }]);
}

#[test]
fn init_grants_admin_role() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let id = env.register(Kitewell, (admin.clone(),));
    let client = KitewellClient::new(&env, &id);

    assert!(client.has_role(&admin, &Role::Admin));
    assert!(!client.has_role(&admin, &Role::Pauser));
    assert_eq!(client.list_role_members(&Role::Admin, &0, &10).len(), 1);
    assert_eq!(
        client.list_role_members(&Role::Admin, &0, &10).get(0),
        Some(admin)
    );
}

#[test]
fn grant_and_revoke_pauser() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let pauser = Address::generate(&env);
    let id = env.register(Kitewell, (admin.clone(),));
    let client = KitewellClient::new(&env, &id);

    grant_now(&env, &client, &admin, &pauser, &Role::Pauser);
    assert!(client.has_role(&pauser, &Role::Pauser));
    assert!(!client.has_role(&pauser, &Role::Admin));

    client.revoke_role(&admin, &pauser, &Role::Pauser);
    execute_latest(&env, &client, &admin);
    assert!(!client.has_role(&pauser, &Role::Pauser));
}

#[test]
fn grant_already_held_role_is_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let pauser = Address::generate(&env);
    let id = env.register(Kitewell, (admin.clone(),));
    let client = KitewellClient::new(&env, &id);

    grant_now(&env, &client, &admin, &pauser, &Role::Pauser);
    assert_eq!(
        client.try_grant_role(&admin, &pauser, &Role::Pauser),
        Err(Ok(Error::AlreadyHasRole))
    );
    assert!(client.has_role(&pauser, &Role::Pauser));
}

#[test]
fn revoke_missing_role_is_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let stranger = Address::generate(&env);
    let id = env.register(Kitewell, (admin.clone(),));
    let client = KitewellClient::new(&env, &id);

    client.revoke_role(&admin, &stranger, &Role::Moderator);
    let pending = client.pending_actions(&0, &10).get(0).unwrap();
    env.ledger().with_mut(|info| {
        info.sequence_number = pending.earliest_ledger;
    });
    assert_eq!(
        client.try_execute(&admin, &pending.id),
        Err(Ok(Error::RoleNotHeld))
    );
}

#[test]
fn last_admin_cannot_revoke_own_admin_role() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let id = env.register(Kitewell, (admin.clone(),));
    let client = KitewellClient::new(&env, &id);

    assert_eq!(
        client.try_revoke_role(&admin, &admin, &Role::Admin),
        Err(Ok(Error::LastAdmin))
    );
    assert_eq!(client.pending_actions(&0, &10).len(), 0);
    assert!(client.has_role(&admin, &Role::Admin));
    assert_eq!(client.get_admin(), Some(admin));
}

#[test]
fn pauser_can_pause_and_unpause() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let pauser = Address::generate(&env);
    let id = env.register(Kitewell, (admin.clone(),));
    let client = KitewellClient::new(&env, &id);

    grant_now(&env, &client, &admin, &pauser, &Role::Pauser);
    assert!(client.try_set_paused(&pauser, &true).is_ok());
    assert!(client.paused());
    assert!(client.try_set_paused(&pauser, &false).is_ok());
    assert!(client.paused());
    execute_latest(&env, &client, &pauser);
    assert!(!client.paused());
}

#[test]
fn pauser_cannot_grant_or_propose() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let pauser = Address::generate(&env);
    let other = Address::generate(&env);

    env.mock_all_auths();
    let id = env.register(Kitewell, (admin.clone(),));
    let client = KitewellClient::new(&env, &id);
    grant_now(&env, &client, &admin, &pauser, &Role::Pauser);

    mock_invoke(
        &env,
        &id,
        &pauser,
        "grant_role",
        vec![
            &env,
            pauser.clone().into_val(&env),
            other.clone().into_val(&env),
            Role::Moderator.into_val(&env),
        ],
    );
    assert_eq!(
        client.try_grant_role(&pauser, &other, &Role::Moderator),
        Err(Ok(Error::NotAdmin))
    );
    assert!(!client.has_role(&other, &Role::Moderator));

    mock_invoke(
        &env,
        &id,
        &pauser,
        "propose_admin",
        vec![
            &env,
            pauser.clone().into_val(&env),
            other.clone().into_val(&env),
        ],
    );
    assert_eq!(
        client.try_propose_admin(&pauser, &other),
        Err(Ok(Error::NotAdmin))
    );
    assert_eq!(client.get_pending_admin(), None);
}

#[test]
fn grant_requires_admin_auth() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let stranger = Address::generate(&env);
    let target = Address::generate(&env);

    env.mock_all_auths();
    let id = env.register(Kitewell, (admin.clone(),));
    let client = KitewellClient::new(&env, &id);

    mock_invoke(
        &env,
        &id,
        &stranger,
        "grant_role",
        vec![
            &env,
            stranger.clone().into_val(&env),
            target.clone().into_val(&env),
            Role::Pauser.into_val(&env),
        ],
    );
    assert_eq!(
        client.try_grant_role(&stranger, &target, &Role::Pauser),
        Err(Ok(Error::NotAdmin))
    );
}

#[test]
fn transfer_moves_admin_role() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let new_admin = Address::generate(&env);
    let id = env.register(Kitewell, (admin.clone(),));
    let client = KitewellClient::new(&env, &id);

    client.propose_admin(&admin, &new_admin);
    execute_latest(&env, &client, &admin);
    client.accept_admin(&new_admin);

    assert_eq!(client.get_admin(), Some(new_admin.clone()));
    assert!(client.has_role(&new_admin, &Role::Admin));
    assert!(!client.has_role(&admin, &Role::Admin));
    assert_eq!(
        client.try_set_paused(&admin, &true),
        Err(Ok(Error::NotAdmin))
    );
    assert!(client.try_set_paused(&new_admin, &true).is_ok());
}

#[test]
fn has_role_and_list_need_no_auth() {
    let env = Env::default();
    let admin = Address::generate(&env);
    env.mock_all_auths();
    let id = env.register(Kitewell, (admin.clone(),));
    let client = KitewellClient::new(&env, &id);

    assert!(client.has_role(&admin, &Role::Admin));
    assert_eq!(client.list_role_members(&Role::Admin, &0, &10).len(), 1);
}

#[test]
fn list_role_members_pages() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let a = Address::generate(&env);
    let b = Address::generate(&env);
    let id = env.register(Kitewell, (admin.clone(),));
    let client = KitewellClient::new(&env, &id);

    grant_now(&env, &client, &admin, &a, &Role::Moderator);
    grant_now(&env, &client, &admin, &b, &Role::Moderator);

    let first = client.list_role_members(&Role::Moderator, &0, &1);
    assert_eq!(first.len(), 1);
    assert_eq!(first.get(0), Some(a.clone()));

    let second = client.list_role_members(&Role::Moderator, &1, &10);
    assert_eq!(second.len(), 1);
    assert_eq!(second.get(0), Some(b));

    assert_eq!(client.list_role_members(&Role::Moderator, &9, &10).len(), 0);
}

#[test]
fn grant_publishes_event_with_affected_address_topic() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let pauser = Address::generate(&env);
    let id = env.register(Kitewell, (admin.clone(),));
    let client = KitewellClient::new(&env, &id);

    client.grant_role(&admin, &pauser, &Role::Pauser);
    let pending = client.pending_actions(&0, &10).get(0).unwrap();
    env.ledger().with_mut(|info| {
        info.sequence_number = pending.earliest_ledger;
    });
    client.execute(&admin, &pending.id);

    assert_eq!(
        env.events().all(),
        vec![
            &env,
            (
                id.clone(),
                vec![
                    &env,
                    Symbol::new(&env, "role_granted").into_val(&env),
                    pauser.into_val(&env),
                ],
                Role::Pauser.into_val(&env),
            ),
            (
                id,
                vec![
                    &env,
                    Symbol::new(&env, "executed").into_val(&env),
                    pending.id.into_val(&env),
                ],
                admin.into_val(&env),
            )
        ]
    );
}

#[test]
fn contract_address_can_hold_a_role() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let id = env.register(Kitewell, (admin.clone(),));
    let client = KitewellClient::new(&env, &id);
    let other_contract = env.register(Kitewell, (admin.clone(),));

    grant_now(&env, &client, &admin, &other_contract, &Role::Moderator);
    assert!(client.has_role(&other_contract, &Role::Moderator));
    assert_eq!(
        client.list_role_members(&Role::Moderator, &0, &10).get(0),
        Some(other_contract)
    );
}

#[test]
fn legacy_admin_key_still_counts_as_admin() {
    let env = Env::default();
    env.mock_all_auths();
    let deployer = Address::generate(&env);
    let id = env.register(Kitewell, (deployer,));
    let client = KitewellClient::new(&env, &id);
    let admin = Address::generate(&env);

    // Pre-roles deployments only stored the instance ADMIN key; overwrite it
    // with an address that holds no role entry.
    env.as_contract(&id, || {
        env.storage()
            .instance()
            .set(&symbol_short!("ADMIN"), &admin);
    });

    assert_eq!(client.get_admin(), Some(admin.clone()));
    assert!(client.has_role(&admin, &Role::Admin));
    assert!(client.try_set_paused(&admin, &true).is_ok());

    let pauser = Address::generate(&env);
    grant_now(&env, &client, &admin, &pauser, &Role::Pauser);
    assert!(client.has_role(&pauser, &Role::Pauser));
    assert!(client.has_role(&admin, &Role::Admin));
}

#[test]
fn pauser_role_does_not_lapse_after_ledgers_advance() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let pauser = Address::generate(&env);
    let id = env.register(Kitewell, (admin.clone(),));
    let client = KitewellClient::new(&env, &id);

    grant_now(&env, &client, &admin, &pauser, &Role::Pauser);
    assert!(client.has_role(&pauser, &Role::Pauser));

    env.ledger().with_mut(|info| {
        info.sequence_number = info.sequence_number.saturating_add(5_001);
    });

    // A role lasts until it is revoked; advancing the ledger must not drop it.
    assert!(client.has_role(&pauser, &Role::Pauser));
    client.set_paused(&pauser, &true);
    assert!(client.paused());
    assert!(client.has_role(&admin, &Role::Admin));
}
