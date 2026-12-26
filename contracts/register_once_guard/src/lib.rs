//! Register a caller once. A later call from the same caller is a no-op.

#![no_std]

mod register;

use soroban_sdk::{contract, contractimpl, contractmeta, contracttype, Address, Env};

pub use register::{decide, Decision, Registration};

/// Interface revision of the guard's entry points.
///
/// Keep in sync with the `interface_version` contract metadata entry.
pub const INTERFACE_VERSION: u32 = 1;

contractmeta!(key = "name", val = "Register Once Guard");
contractmeta!(
    key = "desc",
    val = "Register a caller once and treat later calls as idempotent"
);
contractmeta!(
    key = "source_repo",
    val = "https://github.com/Kitewell-lab/Kitewell"
);
contractmeta!(key = "version", val = env!("CARGO_PKG_VERSION"));
contractmeta!(key = "interface_version", val = "1");
#[cfg(has_build_commit)]
contractmeta!(key = "commit", val = env!("KITEWELL_BUILD_COMMIT_VALUE"));

#[contracttype]
enum DataKey {
    Registered(Address),
}

#[contract]
pub struct RegisterOnceGuard;

#[contractimpl]
impl RegisterOnceGuard {
    /// Records `caller` at the current ledger time.
    ///
    /// Returns true only on the first successful call. Later calls keep the
    /// original timestamp and return false.
    pub fn register(env: Env, caller: Address) -> bool {
        caller.require_auth();
        let key = DataKey::Registered(caller);
        let existing = env
            .storage()
            .persistent()
            .get(&key)
            .map(|at| Registration { at });
        match decide(existing, env.ledger().timestamp()) {
            Decision::Idempotent(_) => false,
            Decision::Created(registration) => {
                env.storage().persistent().set(&key, &registration.at);
                true
            }
        }
    }

    /// Ledger time of the first registration, if `caller` has registered.
    pub fn registered_at(env: Env, caller: Address) -> Option<u64> {
        env.storage().persistent().get(&DataKey::Registered(caller))
    }
}

#[cfg(test)]
mod tests;
