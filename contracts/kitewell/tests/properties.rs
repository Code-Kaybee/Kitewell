use kitewell::{Error, Kitewell, KitewellClient};
use soroban_sdk::testutils::EnvTestConfig;

use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    Address, Env, String as Name,
};
use std::{collections::BTreeSet, fmt::Debug};

const ACTORS: usize = 6;
const CASES: u64 = 24;
const STEPS: usize = 64;

#[derive(Clone, Copy, Debug)]
enum Step {
    Register(usize, &'static str),
    Rename(usize, &'static str),
    Unregister(usize),
    Pause(bool),
    Propose(usize),
    Accept(usize),
}

fn equal<T: Debug + PartialEq>(actual: T, expected: T, label: &str) -> Result<(), String> {
    if actual == expected {
        Ok(())
    } else {
        Err(format!("{label}: got {actual:?}, expected {expected:?}"))
    }
}

fn execute_latest(env: &Env, client: &KitewellClient, caller: &Address) {
    let page = client.pending_actions(&0, &50);
    let pending = page.get(page.len() - 1).expect("queued action");
    env.ledger().with_mut(|info| {
        info.sequence_number = pending.earliest_ledger;
    });
    client.execute(caller, &pending.id);
}

fn evaluate(steps: &[Step]) -> Result<(), String> {
    let env = Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    env.mock_all_auths();
    let actors: [Address; ACTORS] = std::array::from_fn(|_| Address::generate(&env));
    let mut admin = 0;
    let contract = env.register(Kitewell, (actors[admin].clone(),));
    let client = KitewellClient::new(&env, &contract);
    let mut pending = None;
    let mut paused = false;
    let mut names = [None; ACTORS];

    for (position, step) in steps.iter().copied().enumerate() {
        let (actual, expected) = match step {
            Step::Register(actor, text) | Step::Rename(actor, text) => {
                let name = Name::from_str(&env, text);
                let register = matches!(step, Step::Register(..));
                let expected = if text.is_empty() {
                    Err(Ok(Error::EmptyName))
                } else if paused {
                    Err(Ok(Error::Paused))
                } else if !register && names[actor].is_none() {
                    Err(Ok(Error::NotRegistered))
                } else {
                    names[actor] = Some(text);
                    Ok(Ok(()))
                };
                let actual = if register {
                    client.try_register(&actors[actor], &name)
                } else {
                    client.try_rename(&actors[actor], &name)
                };
                (actual, expected)
            }
            Step::Unregister(actor) => {
                let expected = if paused {
                    Err(Ok(Error::Paused))
                } else if names[actor].take().is_none() {
                    Err(Ok(Error::NotRegistered))
                } else {
                    Ok(Ok(()))
                };
                (client.try_unregister(&actors[actor]), expected)
            }
            Step::Pause(value) => {
                let actual = client.try_set_paused(&actors[admin], &value);
                if actual == Ok(Ok(())) {
                    if value {
                        paused = true;
                    } else if paused {
                        // Unpause is queued; apply it so the registry model stays current.
                        execute_latest(&env, &client, &actors[admin]);
                        paused = false;
                    }
                }
                (actual, Ok(Ok(())))
            }
            Step::Propose(actor) => {
                let actual = client.try_propose_admin(&actors[admin], &actors[actor]);
                if actual == Ok(Ok(())) {
                    execute_latest(&env, &client, &actors[admin]);
                    pending = Some(actor);
                }
                (actual, Ok(Ok(())))
            }
            Step::Accept(actor) => {
                let expected = match pending {
                    Some(proposed) if proposed == actor => {
                        admin = actor;
                        pending = None;
                        Ok(Ok(()))
                    }
                    Some(_) => Err(Ok(Error::NotAdmin)),
                    None => Err(Ok(Error::NoPendingAdmin)),
                };
                (client.try_accept_admin(&actors[actor]), expected)
            }
        };
        equal(
            actual,
            expected,
            &format!("operation {position} ({step:?})"),
        )?;
        equal(client.paused(), paused, "paused")?;
        equal(client.get_admin(), Some(actors[admin].clone()), "admin")?;
        equal(
            client.get_pending_admin(),
            pending.map(|i| actors[i].clone()),
            "pending admin",
        )?;

        let expected_index: BTreeSet<_> = names
            .iter()
            .enumerate()
            .filter_map(|(index, name)| name.map(|_| Some(index)))
            .collect();
        // Read in two-entry pages so offset and the tail are part of the invariant.
        let indexed: Vec<_> = (0..ACTORS as u32)
            .step_by(2)
            .flat_map(|start| client.list_builders(&start, &2).into_iter())
            .collect();
        equal(
            client.builder_count() as usize,
            indexed.len(),
            "count vs index length",
        )?;
        equal(indexed.len(), expected_index.len(), "index vs live entries")?;
        equal(
            indexed
                .iter()
                .map(|address| actors.iter().position(|actor| actor == address))
                .collect::<BTreeSet<_>>(),
            expected_index,
            "index membership",
        )?;
        for (actor, name) in actors.iter().zip(names) {
            equal(
                client.get_builder(actor),
                name.map(|text| Name::from_str(&env, text)),
                "builder name",
            )?;
        }
    }
    Ok(())
}

fn sequence(seed: u64) -> Vec<Step> {
    let mut state = seed;
    let mut next = |limit| {
        // Stable across platforms so a failing seed reproduces in local tests.
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        (state as usize) % limit
    };
    (0..STEPS)
        .map(|_| {
            let actor = next(ACTORS);
            let text = ["alice", "bob", "builder", ""][next(4)];
            match next(8) {
                0 | 1 => Step::Register(actor, text),
                2 => Step::Rename(actor, text),
                3 => Step::Unregister(actor),
                4 => Step::Pause(true),
                5 => Step::Pause(false),
                6 => Step::Propose(actor),
                _ => Step::Accept(actor),
            }
        })
        .collect()
}

#[test]
fn registry_matches_reference_model() {
    let cases = std::env::var("REGISTRY_PROP_CASES").map_or(CASES, |value| {
        value
            .parse()
            .expect("REGISTRY_PROP_CASES must be an integer")
    });
    assert!(cases > 0);
    for case in 0..cases {
        let seed = 0x9e3779b97f4a7c15u64.wrapping_mul(case + 1);
        let mut steps = sequence(seed);
        if evaluate(&steps).is_ok() {
            continue;
        }

        // Repeatedly delete individual operations while retaining a failure.
        let mut i = 0;
        while i < steps.len() {
            let mut candidate = steps.clone();
            candidate.remove(i);
            if evaluate(&candidate).is_err() {
                steps = candidate;
                i = 0;
            } else {
                i += 1;
            }
        }
        let error = evaluate(&steps).unwrap_err();
        panic!("seed {seed}: {error}\nReproduce with use Step::*; then evaluate(&{steps:#?})");
    }
}
