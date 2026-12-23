use kitewell::{Error, Kitewell, KitewellClient, PrivilegedAction, Role};
use soroban_sdk::{
    testutils::{Address as _, Events as _, Ledger as _},
    vec, Address, Env, IntoVal, Symbol,
};

fn setup() -> (Env, KitewellClient<'static>, Address) {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let id = env.register(Kitewell, (admin.clone(),));
    let client = KitewellClient::new(&env, &id);
    (env, client, admin)
}

fn set_ledger(env: &Env, sequence: u32) {
    env.ledger().with_mut(|info| {
        info.sequence_number = sequence;
    });
}

fn latest(client: &KitewellClient) -> kitewell::PendingAction {
    let page = client.pending_actions(&0, &50);
    page.get(page.len() - 1).expect("queued action")
}

#[test]
fn setup_stores_the_default_minimum_delay() {
    let (_env, client, _admin) = setup();
    assert_eq!(client.get_min_delay(), 720);
}

#[test]
fn constructor_stores_the_minimum_delay() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let id = env.register(Kitewell, (admin.clone(),));
    let client = KitewellClient::new(&env, &id);
    assert_eq!(client.get_min_delay(), 720);
}

#[test]
fn min_delay_outside_the_bounds_is_rejected() {
    let (_env, client, admin) = setup();
    assert_eq!(
        client.try_schedule(&admin, &PrivilegedAction::SetMinDelay(0)),
        Err(Ok(Error::InvalidDelay))
    );
    assert_eq!(
        client.try_schedule(&admin, &PrivilegedAction::SetMinDelay(719)),
        Err(Ok(Error::InvalidDelay))
    );
    assert_eq!(
        client.try_schedule(&admin, &PrivilegedAction::SetMinDelay(120_961)),
        Err(Ok(Error::InvalidDelay))
    );
    assert!(client.pending_actions(&0, &10).is_empty());
}

#[test]
fn execute_is_rejected_before_the_earliest_ledger() {
    let (env, client, admin) = setup();
    let target = Address::generate(&env);
    let id = client.schedule(
        &admin,
        &PrivilegedAction::GrantRole(target.clone(), Role::Pauser),
    );
    let pending = latest(&client);

    assert_eq!(client.try_execute(&admin, &id), Err(Ok(Error::TooEarly)));
    set_ledger(&env, pending.earliest_ledger - 1);
    assert_eq!(client.try_execute(&admin, &id), Err(Ok(Error::TooEarly)));
    assert!(!client.has_role(&target, &Role::Pauser));
}

#[test]
fn execute_succeeds_exactly_at_the_earliest_ledger() {
    let (env, client, admin) = setup();
    let target = Address::generate(&env);
    let id = client.schedule(
        &admin,
        &PrivilegedAction::GrantRole(target.clone(), Role::Pauser),
    );
    let pending = latest(&client);
    set_ledger(&env, pending.earliest_ledger);

    assert!(client.try_execute(&admin, &id).is_ok());
    assert!(client.has_role(&target, &Role::Pauser));
    assert_eq!(client.pending_actions(&0, &10).len(), 0);
}

#[test]
fn execute_succeeds_exactly_at_the_expiry_ledger() {
    let (env, client, admin) = setup();
    let target = Address::generate(&env);
    let id = client.schedule(
        &admin,
        &PrivilegedAction::GrantRole(target.clone(), Role::Moderator),
    );
    let pending = latest(&client);
    set_ledger(&env, pending.expiry_ledger);

    assert!(client.try_execute(&admin, &id).is_ok());
    assert!(client.has_role(&target, &Role::Moderator));
}

#[test]
fn execute_is_rejected_after_expiry() {
    let (env, client, admin) = setup();
    let target = Address::generate(&env);
    let id = client.schedule(
        &admin,
        &PrivilegedAction::GrantRole(target.clone(), Role::Pauser),
    );
    let pending = latest(&client);
    set_ledger(&env, pending.expiry_ledger + 1);

    assert_eq!(client.try_execute(&admin, &id), Err(Ok(Error::Expired)));
    assert!(!client.has_role(&target, &Role::Pauser));
}

#[test]
fn cancel_removes_a_queued_action() {
    let (env, client, admin) = setup();
    let target = Address::generate(&env);
    let id = client.schedule(
        &admin,
        &PrivilegedAction::GrantRole(target.clone(), Role::Pauser),
    );

    assert!(client.try_cancel(&admin, &id).is_ok());
    assert_eq!(
        client.try_execute(&admin, &id),
        Err(Ok(Error::UnknownAction))
    );
    assert!(!client.has_role(&target, &Role::Pauser));
}

#[test]
fn unknown_action_is_rejected() {
    let (_env, client, admin) = setup();
    assert_eq!(
        client.try_execute(&admin, &99),
        Err(Ok(Error::UnknownAction))
    );
    assert_eq!(
        client.try_cancel(&admin, &99),
        Err(Ok(Error::UnknownAction))
    );
}

#[test]
fn grant_then_revoke_the_same_role_conflict_on_execute_order() {
    let (env, client, admin) = setup();
    let target = Address::generate(&env);

    let grant_id = client.schedule(
        &admin,
        &PrivilegedAction::GrantRole(target.clone(), Role::Pauser),
    );
    let revoke_id = client.schedule(
        &admin,
        &PrivilegedAction::RevokeRole(target.clone(), Role::Pauser),
    );
    assert_eq!(client.pending_actions(&0, &10).len(), 2);

    let grant = client.pending_actions(&0, &10).get(0).unwrap();
    set_ledger(&env, grant.earliest_ledger);

    // Revoke first fails because the grant has not landed yet.
    assert_eq!(
        client.try_execute(&admin, &revoke_id),
        Err(Ok(Error::RoleNotHeld))
    );
    client.execute(&admin, &grant_id);
    assert!(client.has_role(&target, &Role::Pauser));
    client.execute(&admin, &revoke_id);
    assert!(!client.has_role(&target, &Role::Pauser));
}

#[test]
fn queued_grant_and_revoke_can_both_wait_once_the_role_exists() {
    let (env, client, admin) = setup();
    let holder = Address::generate(&env);
    let other = Address::generate(&env);

    let first = client.schedule(
        &admin,
        &PrivilegedAction::GrantRole(holder.clone(), Role::Moderator),
    );
    let pending = latest(&client);
    set_ledger(&env, pending.earliest_ledger);
    client.execute(&admin, &first);

    let grant_id = client.schedule(
        &admin,
        &PrivilegedAction::GrantRole(other.clone(), Role::Moderator),
    );
    let revoke_id = client.schedule(
        &admin,
        &PrivilegedAction::RevokeRole(holder.clone(), Role::Moderator),
    );
    assert_eq!(client.pending_actions(&0, &10).len(), 2);

    let page = client.pending_actions(&0, &10);
    set_ledger(&env, page.get(0).unwrap().earliest_ledger);
    client.execute(&admin, &grant_id);
    client.execute(&admin, &revoke_id);
    assert!(client.has_role(&other, &Role::Moderator));
    assert!(!client.has_role(&holder, &Role::Moderator));
}

#[test]
fn proposer_losing_admin_blocks_execute() {
    let (env, client, admin) = setup();
    let second = Address::generate(&env);
    let target = Address::generate(&env);

    let grant_second = client.schedule(
        &admin,
        &PrivilegedAction::GrantRole(second.clone(), Role::Admin),
    );
    let pending = latest(&client);
    set_ledger(&env, pending.earliest_ledger);
    client.execute(&admin, &grant_second);

    let queued = client.schedule(
        &admin,
        &PrivilegedAction::GrantRole(target.clone(), Role::Pauser),
    );
    let queued_action = latest(&client);

    let revoke_admin = client.schedule(
        &second,
        &PrivilegedAction::RevokeRole(admin.clone(), Role::Admin),
    );
    set_ledger(&env, latest(&client).earliest_ledger);
    client.execute(&second, &revoke_admin);
    assert!(!client.has_role(&admin, &Role::Admin));

    set_ledger(&env, queued_action.earliest_ledger);
    assert_eq!(
        client.try_execute(&second, &queued),
        Err(Ok(Error::NotAdmin))
    );
    assert!(!client.has_role(&target, &Role::Pauser));
}

#[test]
fn delay_change_only_applies_through_the_queue() {
    let (env, client, admin) = setup();
    let id = client.schedule(&admin, &PrivilegedAction::SetMinDelay(900));
    assert_eq!(client.get_min_delay(), 720);

    let pending = latest(&client);
    set_ledger(&env, pending.earliest_ledger);
    client.execute(&admin, &id);
    assert_eq!(client.get_min_delay(), 900);

    let target = Address::generate(&env);
    client.schedule(&admin, &PrivilegedAction::GrantRole(target, Role::Pauser));
    let next = latest(&client);
    assert_eq!(next.earliest_ledger, env.ledger().sequence() + 900);
}

#[test]
fn unpause_goes_through_the_queue_while_pause_is_immediate() {
    let (env, client, admin) = setup();
    client.set_paused(&admin, &true);
    assert!(client.paused());

    client.set_paused(&admin, &false);
    assert!(client.paused());
    let pending = latest(&client);
    assert_eq!(pending.action, PrivilegedAction::Unpause);

    set_ledger(&env, pending.earliest_ledger);
    client.execute(&admin, &pending.id);
    assert!(!client.paused());
}

#[test]
fn propose_admin_only_records_pending_after_execute() {
    let (env, client, admin) = setup();
    let successor = Address::generate(&env);
    client.propose_admin(&admin, &successor);
    assert_eq!(client.get_pending_admin(), None);

    let pending = latest(&client);
    set_ledger(&env, pending.earliest_ledger);
    client.execute(&admin, &pending.id);
    assert_eq!(client.get_pending_admin(), Some(successor));
}

#[test]
fn action_entry_ttl_covers_a_delay_past_the_default_ttl() {
    let (env, client, admin) = setup();
    let delay_id = client.schedule(&admin, &PrivilegedAction::SetMinDelay(6_000));
    let delay_action = latest(&client);
    set_ledger(&env, delay_action.earliest_ledger);
    client.execute(&admin, &delay_id);
    assert_eq!(client.get_min_delay(), 6_000);

    let target = Address::generate(&env);
    let grant_id = client.schedule(
        &admin,
        &PrivilegedAction::GrantRole(target.clone(), Role::Pauser),
    );
    let grant = latest(&client);

    // Jump to the earliest ledger, well past the default persistent TTL.
    set_ledger(&env, grant.earliest_ledger);
    assert!(client.try_execute(&admin, &grant_id).is_ok());
    assert!(client.has_role(&target, &Role::Pauser));
}

#[test]
fn queue_ids_are_not_reused_after_cancel_cycles() {
    let (env, client, admin) = setup();
    let target = Address::generate(&env);
    let mut seen = soroban_sdk::Vec::<u64>::new(&env);

    for _ in 0..8 {
        let id = client.schedule(
            &admin,
            &PrivilegedAction::GrantRole(target.clone(), Role::Pauser),
        );
        assert!(!seen.contains(id));
        seen.push_back(id);
        client.cancel(&admin, &id);
    }

    let first = seen.get(0).unwrap();
    let last = seen.get(seen.len() - 1).unwrap();
    assert_eq!(first, 1);
    assert_eq!(last, 8);
}

#[test]
fn pending_actions_pages_the_queue() {
    let (env, client, admin) = setup();
    let a = Address::generate(&env);
    let b = Address::generate(&env);
    client.schedule(&admin, &PrivilegedAction::GrantRole(a, Role::Pauser));
    client.schedule(&admin, &PrivilegedAction::GrantRole(b, Role::Moderator));

    let first = client.pending_actions(&0, &1);
    assert_eq!(first.len(), 1);
    assert_eq!(first.get(0).unwrap().id, 1);

    let second = client.pending_actions(&1, &10);
    assert_eq!(second.len(), 1);
    assert_eq!(second.get(0).unwrap().id, 2);

    assert_eq!(client.pending_actions(&9, &10).len(), 0);
}

#[test]
fn schedule_execute_and_cancel_publish_the_action_id_topic() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let target = Address::generate(&env);
    let contract_id = env.register(Kitewell, (admin.clone(),));
    let client = KitewellClient::new(&env, &contract_id);

    let id = client.schedule(
        &admin,
        &PrivilegedAction::GrantRole(target.clone(), Role::Pauser),
    );
    assert_eq!(
        env.events().all(),
        vec![
            &env,
            (
                contract_id.clone(),
                vec![
                    &env,
                    Symbol::new(&env, "scheduled").into_val(&env),
                    id.into_val(&env),
                ],
                admin.clone().into_val(&env),
            )
        ]
    );

    client.cancel(&admin, &id);
    assert_eq!(
        env.events().all(),
        vec![
            &env,
            (
                contract_id.clone(),
                vec![
                    &env,
                    Symbol::new(&env, "cancelled").into_val(&env),
                    id.into_val(&env),
                ],
                admin.clone().into_val(&env),
            )
        ]
    );

    let id = client.schedule(
        &admin,
        &PrivilegedAction::GrantRole(target.clone(), Role::Pauser),
    );
    let pending = latest(&client);
    set_ledger(&env, pending.earliest_ledger);
    client.execute(&admin, &id);

    assert_eq!(
        env.events().all(),
        vec![
            &env,
            (
                contract_id.clone(),
                vec![
                    &env,
                    Symbol::new(&env, "role_granted").into_val(&env),
                    target.into_val(&env),
                ],
                Role::Pauser.into_val(&env),
            ),
            (
                contract_id,
                vec![
                    &env,
                    Symbol::new(&env, "executed").into_val(&env),
                    id.into_val(&env),
                ],
                admin.into_val(&env),
            )
        ]
    );
}

#[test]
fn pauser_can_schedule_unpause_but_not_a_grant() {
    let (env, client, admin) = setup();
    let pauser = Address::generate(&env);
    let target = Address::generate(&env);

    let grant = client.schedule(
        &admin,
        &PrivilegedAction::GrantRole(pauser.clone(), Role::Pauser),
    );
    set_ledger(&env, latest(&client).earliest_ledger);
    client.execute(&admin, &grant);

    client.set_paused(&admin, &true);
    let id = client.schedule(&pauser, &PrivilegedAction::Unpause);
    assert_eq!(latest(&client).id, id);

    assert_eq!(
        client.try_schedule(
            &pauser,
            &PrivilegedAction::GrantRole(target, Role::Moderator),
        ),
        Err(Ok(Error::NotAdmin))
    );
}
