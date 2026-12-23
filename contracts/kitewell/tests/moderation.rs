//! Moderator removal, re-registration block, and lift (#719).

use kitewell::{Error, Kitewell, KitewellClient, Removal, Role};
use soroban_sdk::{
    testutils::{Address as _, Events as _, Ledger as _, MockAuth, MockAuthInvoke},
    vec, Address, Env, IntoVal, String, Symbol, Val, Vec,
};

/// Grant a role through the action queue and apply it at the earliest ledger.
fn grant_now(env: &Env, client: &KitewellClient, admin: &Address, address: &Address, role: Role) {
    client.grant_role(admin, address, &role);
    let page = client.pending_actions(&0, &50);
    let pending = page.get(page.len() - 1).expect("queued grant");
    env.ledger().with_mut(|info| {
        info.sequence_number = pending.earliest_ledger;
    });
    client.execute(admin, &pending.id);
}

fn setup() -> (Env, KitewellClient<'static>, Address, Address) {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let moderator = Address::generate(&env);
    let id = env.register(Kitewell, (admin.clone(),));
    let client = KitewellClient::new(&env, &id);
    grant_now(&env, &client, &admin, &moderator, Role::Moderator);
    (env, client, admin, moderator)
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
fn moderate_remove_drops_entry_index_and_count() {
    let (env, client, _admin, moderator) = setup();
    let builder = Address::generate(&env);

    client.register(&builder, &String::from_str(&env, "cem"));
    assert_eq!(client.builder_count(), 1);

    client.moderate_remove(&moderator, &builder, &1);

    assert_eq!(client.get_builder(&builder), None);
    assert_eq!(client.builder_count(), 0);
    assert_eq!(client.list_builders(&0, &10).len(), 0);

    let record = client.removal_of(&builder).expect("block recorded");
    assert_eq!(record.moderator, moderator);
    assert_eq!(record.reason, 1);
    assert_eq!(record.ledger, env.ledger().sequence());
}

#[test]
fn register_rejects_blocked_address() {
    let (env, client, _admin, moderator) = setup();
    let builder = Address::generate(&env);

    client.register(&builder, &String::from_str(&env, "cem"));
    client.moderate_remove(&moderator, &builder, &2);

    assert_eq!(
        client.try_register(&builder, &String::from_str(&env, "cem-again")),
        Err(Ok(Error::Blocked))
    );
    assert_eq!(client.get_builder(&builder), None);
    assert_eq!(client.builder_count(), 0);
}

#[test]
fn rename_cannot_run_after_removal() {
    let (env, client, _admin, moderator) = setup();
    let builder = Address::generate(&env);

    client.register(&builder, &String::from_str(&env, "cem"));
    client.moderate_remove(&moderator, &builder, &1);

    assert_eq!(
        client.try_rename(&builder, &String::from_str(&env, "renamed")),
        Err(Ok(Error::NotRegistered))
    );
}

#[test]
fn lift_block_lets_the_address_register_again() {
    let (env, client, _admin, moderator) = setup();
    let builder = Address::generate(&env);

    client.register(&builder, &String::from_str(&env, "cem"));
    client.moderate_remove(&moderator, &builder, &3);
    client.lift_block(&moderator, &builder);

    assert_eq!(client.removal_of(&builder), None);
    client.register(&builder, &String::from_str(&env, "cem-back"));
    assert_eq!(client.builder_count(), 1);
    assert_eq!(
        client.get_builder(&builder),
        Some(String::from_str(&env, "cem-back"))
    );
}

#[test]
fn admin_can_lift_block() {
    let (env, client, admin, moderator) = setup();
    let builder = Address::generate(&env);

    client.register(&builder, &String::from_str(&env, "cem"));
    client.moderate_remove(&moderator, &builder, &1);
    assert!(client.try_lift_block(&admin, &builder).is_ok());
    assert_eq!(client.removal_of(&builder), None);
}

#[test]
fn removal_works_while_paused() {
    let (env, client, admin, moderator) = setup();
    let builder = Address::generate(&env);

    client.register(&builder, &String::from_str(&env, "cem"));
    client.set_paused(&admin, &true);

    assert!(client.try_moderate_remove(&moderator, &builder, &4).is_ok());
    assert_eq!(client.get_builder(&builder), None);
    assert_eq!(client.builder_count(), 0);
    assert!(client.removal_of(&builder).is_some());

    // Self-service unregister stays blocked by pause; the block still holds.
    assert_eq!(
        client.try_register(&builder, &String::from_str(&env, "again")),
        Err(Ok(Error::Blocked))
    );
}

#[test]
fn removing_an_unregistered_address_blocks_it_anyway() {
    let (env, client, _admin, moderator) = setup();
    let stranger = Address::generate(&env);

    // Decision: a moderator may block an address that never checked in, so it
    // cannot register later. Count and index stay unchanged.
    client.moderate_remove(&moderator, &stranger, &5);

    assert_eq!(client.builder_count(), 0);
    assert_eq!(client.list_builders(&0, &10).len(), 0);
    let record = client.removal_of(&stranger).expect("unregistered block");
    assert_eq!(record.reason, 5);
    assert_eq!(
        client.try_register(&stranger, &String::from_str(&env, "late")),
        Err(Ok(Error::Blocked))
    );
}

#[test]
fn removing_the_last_index_slot_keeps_earlier_rows() {
    let (env, client, _admin, moderator) = setup();
    let a = Address::generate(&env);
    let b = Address::generate(&env);
    let c = Address::generate(&env);

    client.register(&a, &String::from_str(&env, "ada"));
    client.register(&b, &String::from_str(&env, "gus"));
    client.register(&c, &String::from_str(&env, "lin"));

    client.moderate_remove(&moderator, &c, &1);

    assert_eq!(client.builder_count(), 2);
    let page = client.list_builders(&0, &10);
    assert_eq!(page.len(), 2);
    assert_eq!(page.get(0), Some(a));
    assert_eq!(page.get(1), Some(b));
    assert_eq!(page.len(), client.builder_count());
}

#[test]
fn removing_a_middle_index_slot_keeps_the_other_rows() {
    let (env, client, _admin, moderator) = setup();
    let a = Address::generate(&env);
    let b = Address::generate(&env);
    let c = Address::generate(&env);

    client.register(&a, &String::from_str(&env, "ada"));
    client.register(&b, &String::from_str(&env, "gus"));
    client.register(&c, &String::from_str(&env, "lin"));

    client.moderate_remove(&moderator, &b, &1);

    assert_eq!(client.builder_count(), 2);
    let page = client.list_builders(&0, &10);
    assert_eq!(page.len(), 2);
    assert_eq!(page.get(0), Some(a));
    assert_eq!(page.get(1), Some(c));
    assert_eq!(page.len(), client.builder_count());
}

#[test]
fn lift_missing_block_is_rejected() {
    let (env, client, _admin, moderator) = setup();
    let stranger = Address::generate(&env);

    assert_eq!(
        client.try_lift_block(&moderator, &stranger),
        Err(Ok(Error::NotBlocked))
    );
    assert_eq!(client.removal_of(&stranger), None);
}

#[test]
fn lapsed_ttl_does_not_make_the_address_registrable() {
    let (env, client, _admin, moderator) = setup();
    let builder = Address::generate(&env);

    client.register(&builder, &String::from_str(&env, "cem"));
    client.moderate_remove(&moderator, &builder, &1);

    env.ledger().with_mut(|info| {
        info.sequence_number = info.sequence_number.saturating_add(5_001);
    });

    // Expiry of the original TTL window is not a lift. The record, if the
    // host restores it, still blocks, and `removal_of` extends the TTL again.
    assert!(client.removal_of(&builder).is_some());
    assert_eq!(
        client.try_register(&builder, &String::from_str(&env, "again")),
        Err(Ok(Error::Blocked))
    );
}

#[test]
fn moderator_can_remove_self_or_admin() {
    let (env, client, admin, moderator) = setup();

    client.register(&moderator, &String::from_str(&env, "mod-builder"));
    client.register(&admin, &String::from_str(&env, "admin-builder"));

    assert!(client
        .try_moderate_remove(&moderator, &moderator, &1)
        .is_ok());
    assert!(client.try_moderate_remove(&moderator, &admin, &1).is_ok());
    assert_eq!(client.get_builder(&moderator), None);
    assert_eq!(client.get_builder(&admin), None);
    assert_eq!(client.builder_count(), 0);
}

#[test]
fn non_moderator_cannot_remove() {
    let (env, client, admin, _moderator) = setup();
    let builder = Address::generate(&env);
    let stranger = Address::generate(&env);
    client.register(&builder, &String::from_str(&env, "cem"));

    assert_eq!(
        client.try_moderate_remove(&admin, &builder, &1),
        Err(Ok(Error::NotAdmin))
    );
    assert_eq!(
        client.try_moderate_remove(&stranger, &builder, &1),
        Err(Ok(Error::NotAdmin))
    );
    assert_eq!(
        client.get_builder(&builder),
        Some(String::from_str(&env, "cem"))
    );
}

#[test]
fn pauser_cannot_remove_or_lift() {
    let (env, client, admin, moderator) = setup();
    let pauser = Address::generate(&env);
    let builder = Address::generate(&env);
    grant_now(&env, &client, &admin, &pauser, Role::Pauser);
    client.register(&builder, &String::from_str(&env, "cem"));

    assert_eq!(
        client.try_moderate_remove(&pauser, &builder, &1),
        Err(Ok(Error::NotAdmin))
    );

    client.moderate_remove(&moderator, &builder, &1);
    assert_eq!(
        client.try_lift_block(&pauser, &builder),
        Err(Ok(Error::NotAdmin))
    );
}

#[test]
fn moderate_remove_requires_moderator_auth() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let moderator = Address::generate(&env);
    let builder = Address::generate(&env);

    env.mock_all_auths();
    let id = env.register(Kitewell, (admin.clone(),));
    let client = KitewellClient::new(&env, &id);
    grant_now(&env, &client, &admin, &moderator, Role::Moderator);
    client.register(&builder, &String::from_str(&env, "cem"));

    mock_invoke(
        &env,
        &id,
        &admin,
        "moderate_remove",
        vec![
            &env,
            admin.clone().into_val(&env),
            builder.clone().into_val(&env),
            1u32.into_val(&env),
        ],
    );
    assert_eq!(
        client.try_moderate_remove(&admin, &builder, &1),
        Err(Ok(Error::NotAdmin))
    );
    assert_eq!(
        client.get_builder(&builder),
        Some(String::from_str(&env, "cem"))
    );
}

#[test]
fn moderate_remove_publishes_address_topic_and_reason() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let moderator = Address::generate(&env);
    let builder = Address::generate(&env);
    let id = env.register(Kitewell, (admin.clone(),));
    let client = KitewellClient::new(&env, &id);
    grant_now(&env, &client, &admin, &moderator, Role::Moderator);
    client.register(&builder, &String::from_str(&env, "cem"));

    client.moderate_remove(&moderator, &builder, &7);

    assert_eq!(
        env.events().all(),
        vec![
            &env,
            (
                id,
                vec![
                    &env,
                    Symbol::new(&env, "moderate_remove").into_val(&env),
                    builder.into_val(&env),
                ],
                7u32.into_val(&env),
            )
        ]
    );
}

#[test]
fn lift_block_publishes_address_topic_and_reason() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let moderator = Address::generate(&env);
    let builder = Address::generate(&env);
    let id = env.register(Kitewell, (admin.clone(),));
    let client = KitewellClient::new(&env, &id);
    grant_now(&env, &client, &admin, &moderator, Role::Moderator);
    client.register(&builder, &String::from_str(&env, "cem"));
    client.moderate_remove(&moderator, &builder, &7);

    client.lift_block(&moderator, &builder);

    assert_eq!(
        env.events().all(),
        vec![
            &env,
            (
                id,
                vec![
                    &env,
                    Symbol::new(&env, "lift_block").into_val(&env),
                    builder.into_val(&env),
                ],
                7u32.into_val(&env),
            )
        ]
    );
}

#[test]
fn rejected_moderation_publishes_nothing() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let moderator = Address::generate(&env);
    let builder = Address::generate(&env);
    let id = env.register(Kitewell, (admin.clone(),));
    let client = KitewellClient::new(&env, &id);
    grant_now(&env, &client, &admin, &moderator, Role::Moderator);

    assert_eq!(
        client.try_lift_block(&moderator, &builder),
        Err(Ok(Error::NotBlocked))
    );
    assert!(env.events().all().events().is_empty());
}

#[test]
fn removal_of_missing_address_is_none() {
    let (env, client, _admin, _moderator) = setup();
    let stranger = Address::generate(&env);
    assert_eq!(client.removal_of(&stranger), None::<Removal>);
}
