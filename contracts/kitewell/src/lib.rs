#![no_std]
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contractmeta, contracttype, symbol_short,
    Address, Env, String, Symbol, Vec,
};

/// Interface revision of the registry entry points and events.
///
/// Keep in sync with the `interface_version` contract metadata entry.
pub const INTERFACE_VERSION: u32 = 1;

contractmeta!(key = "name", val = "Kitewell Registry");
contractmeta!(
    key = "desc",
    val = "On-chain builder check-in registry for the Kitewell Testnet lab"
);
contractmeta!(
    key = "source_repo",
    val = "https://github.com/Kitewell-lab/Kitewell"
);
contractmeta!(key = "version", val = env!("CARGO_PKG_VERSION"));
contractmeta!(key = "interface_version", val = "1");
#[cfg(has_build_commit)]
contractmeta!(key = "commit", val = env!("KITEWELL_BUILD_COMMIT_VALUE"));

const LAB: Symbol = symbol_short!("KITEWELL");
const COUNT: Symbol = symbol_short!("COUNT");
const INDEX: Symbol = symbol_short!("INDEX");

/// Hard cap on one `list_builders` page, so a single read stays small.
const BUILDER_PAGE_MAX: u32 = 50;

/// Hard cap on one `list_role_members` page.
const ROLE_PAGE_MAX: u32 = 50;

/// TTL bump used for every role write, matching builder storage.
const ROLE_TTL_THRESHOLD: u32 = 1000;
const ROLE_TTL_EXTEND_TO: u32 = 5000;

/// TTL bump used for every removal record. Expiry alone never lifts a block:
/// `register` treats a stored record as active even after the original TTL
/// window, and a read of the record extends its TTL again.
const REMOVAL_TTL_THRESHOLD: u32 = 1000;
const REMOVAL_TTL_EXTEND_TO: u32 = 5000;

fn read_index(env: &Env) -> Vec<Address> {
    env.storage()
        .persistent()
        .get(&INDEX)
        .unwrap_or(Vec::new(env))
}

fn index_position(index: &Vec<Address>, address: &Address) -> Option<u32> {
    let mut cursor = 0;
    while cursor < index.len() {
        if index.get(cursor).as_ref() == Some(address) {
            return Some(cursor);
        }
        cursor += 1;
    }
    None
}
const ADMIN: Symbol = symbol_short!("ADMIN");
const PENDING_ADMIN: Symbol = symbol_short!("PENDING");
const PAUSED: Symbol = symbol_short!("PAUSED");
const MIN_DELAY: Symbol = symbol_short!("DELAY");
const NEXT_ID: Symbol = symbol_short!("NEXT_ID");
const ACTION_INDEX: Symbol = symbol_short!("ACT_IDX");

/// Default ledger delay stored at creation: about one hour at 5 s per ledger.
const DEFAULT_MIN_DELAY: u32 = 720;

/// Lowest delay `SetMinDelay` accepts, so the queue cannot be switched off.
const MIN_DELAY_FLOOR: u32 = 720;

/// Highest delay `SetMinDelay` accepts (about one week), so a typo cannot
/// lock every privileged change away for months.
const MIN_DELAY_CEILING: u32 = 120_960;

/// Ledgers after `earliest_ledger` during which a queued action may still execute.
const ACTION_GRACE_LEDGERS: u32 = 1_000;

/// Hard cap on one `pending_actions` page.
const ACTION_PAGE_MAX: u32 = 50;

/// Named authority stored per address.
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum Role {
    Admin,
    Pauser,
    Moderator,
}

/// Persistent keys for role holders and per-role member lists.
#[contracttype]
#[derive(Clone)]
enum RoleKey {
    Holder(Role, Address),
    Members(Role),
}

/// Persistent key for one address's moderator removal record.
#[contracttype]
#[derive(Clone)]
enum RemovalKey {
    Record(Address),
}

/// Record written when a moderator removes or blocks an address.
///
/// The reason is a code, not free text. The record stays until `lift_block`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Removal {
    pub moderator: Address,
    pub reason: u32,
    pub ledger: u32,
}

/// Contract errors.
///
/// Pattern chosen: a `#[contracterror]` enum returned as `Result<_, Error>`.
/// Compared with a stringly `panic!`, this keeps `EmptyName` in the contract
/// spec and lets the generated `try_register` surface it as
/// `Err(Ok(Error::EmptyName))`. (`panic_with_error!(&env, Error::EmptyName)` is
/// the equivalent for a fn that must keep a non-`Result` signature.)
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    EmptyName = 1,
    AlreadyInit = 2,
    NotAdmin = 3,
    Paused = 4,
    NoPendingAdmin = 5,
    NotRegistered = 6,
    AlreadyHasRole = 7,
    RoleNotHeld = 8,
    LastAdmin = 9,
    Blocked = 10,
    NotBlocked = 11,
    TooEarly = 12,
    Expired = 13,
    UnknownAction = 14,
    InvalidDelay = 15,
}

/// Privileged change that can only take effect through the action queue.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum PrivilegedAction {
    GrantRole(Address, Role),
    RevokeRole(Address, Role),
    ProposeAdmin(Address),
    Unpause,
    SetMinDelay(u32),
}

/// One scheduled action waiting for its delay (or cancellation).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingAction {
    pub id: u64,
    pub action: PrivilegedAction,
    pub proposer: Address,
    pub earliest_ledger: u32,
    pub expiry_ledger: u32,
}

/// Persistent key for a queued action body.
#[contracttype]
#[derive(Clone)]
enum ActionKey {
    Entry(u64),
}

/// Emitted by every successful `register`.
///
/// Topics: `("register", caller)`, data: `(name, is_new)` — `is_new` is true
/// only for the caller's first check-in, so an indexer can follow the builder
/// count without re-reading state.
#[contractevent(topics = ["register"], data_format = "vec")]
pub struct Register {
    #[topic]
    pub caller: Address,
    pub name: String,
    pub is_new: bool,
}

/// Emitted by every successful `set_paused`.
///
/// Topics: `("paused",)`, data: the new pause flag, so both pausing and
/// unpausing are visible off-chain.
#[contractevent(topics = ["paused"], data_format = "single-value")]
pub struct Paused {
    pub paused: bool,
}

/// Emitted when an address is granted a role.
///
/// Topics: `("role_granted", address)`, data: the granted `Role`.
#[contractevent(topics = ["role_granted"], data_format = "single-value")]
pub struct RoleGranted {
    #[topic]
    pub address: Address,
    pub role: Role,
}

/// Emitted when an address loses a role.
///
/// Topics: `("role_revoked", address)`, data: the revoked `Role`.
#[contractevent(topics = ["role_revoked"], data_format = "single-value")]
pub struct RoleRevoked {
    #[topic]
    pub address: Address,
    pub role: Role,
}

/// Emitted when a moderator removes or blocks an address.
///
/// Topics: `("moderate_remove", address)`, data: the reason code.
#[contractevent(topics = ["moderate_remove"], data_format = "single-value")]
pub struct ModerateRemove {
    #[topic]
    pub address: Address,
    pub reason: u32,
}

/// Emitted when a moderator or admin lifts a block.
///
/// Topics: `("lift_block", address)`, data: the reason code that was stored.
#[contractevent(topics = ["lift_block"], data_format = "single-value")]
pub struct LiftBlock {
    #[topic]
    pub address: Address,
    pub reason: u32,
}

/// Emitted when a privileged action is queued.
///
/// Topics: `("scheduled", id)`, data: the proposer.
#[contractevent(topics = ["scheduled"], data_format = "single-value")]
pub struct ActionScheduled {
    #[topic]
    pub id: u64,
    pub proposer: Address,
}

/// Emitted when a queued action is applied.
///
/// Topics: `("executed", id)`.
#[contractevent(topics = ["executed"], data_format = "single-value")]
pub struct ActionExecuted {
    #[topic]
    pub id: u64,
    pub caller: Address,
}

/// Emitted when a queued action is cancelled.
///
/// Topics: `("cancelled", id)`.
#[contractevent(topics = ["cancelled"], data_format = "single-value")]
pub struct ActionCancelled {
    #[topic]
    pub id: u64,
    pub admin: Address,
}

fn holder_key(role: Role, address: &Address) -> RoleKey {
    RoleKey::Holder(role, address.clone())
}

fn members_key(role: Role) -> RoleKey {
    RoleKey::Members(role)
}

fn read_members(env: &Env, role: Role) -> Vec<Address> {
    env.storage()
        .persistent()
        .get(&members_key(role))
        .unwrap_or(Vec::new(env))
}

fn write_members(env: &Env, role: Role, members: &Vec<Address>) {
    env.storage().persistent().set(&members_key(role), members);
    env.storage().persistent().extend_ttl(
        &members_key(role),
        ROLE_TTL_THRESHOLD,
        ROLE_TTL_EXTEND_TO,
    );
}

/// A role holder entry is a plain marker: a role lasts until it is revoked.
/// Only the storage TTL is extended, never the meaning of the entry.
fn holder_live(env: &Env, address: &Address, role: Role) -> bool {
    env.storage().persistent().has(&holder_key(role, address))
}

/// Keep a role holder entry from archiving while the role is in use.
fn touch_role(env: &Env, address: &Address, role: Role) {
    let key = holder_key(role, address);
    if env.storage().persistent().has(&key) {
        env.storage()
            .persistent()
            .extend_ttl(&key, ROLE_TTL_THRESHOLD, ROLE_TTL_EXTEND_TO);
    }
}

fn primary_admin(env: &Env) -> Option<Address> {
    env.storage().instance().get(&ADMIN)
}

/// True when the persistent Admin member list has never been written, which
/// is how a contract deployed before roles looks: only the `ADMIN` key is set.
fn roles_uninitialized(env: &Env) -> bool {
    env.storage()
        .persistent()
        .get::<_, Vec<Address>>(&members_key(Role::Admin))
        .is_none()
}

fn address_has_role(env: &Env, address: &Address, role: Role) -> bool {
    if holder_live(env, address, role) {
        return true;
    }

    // A missing holder must not grant a role by itself. The one exception is
    // the primary admin on a pre-roles deployment: the instance `ADMIN` key is
    // the long-lived source of that authority.
    if role == Role::Admin {
        if let Some(admin) = primary_admin(env) {
            if address == &admin {
                return roles_uninitialized(env) || !holder_live(env, address, role);
            }
        }
    }

    false
}

fn live_role_members(env: &Env, role: Role) -> Vec<Address> {
    let stored = read_members(env, role);
    let mut live = Vec::new(env);
    let mut cursor = 0;
    while cursor < stored.len() {
        if let Some(address) = stored.get(cursor) {
            if address_has_role(env, &address, role) {
                live.push_back(address);
            }
        }
        cursor += 1;
    }

    if role == Role::Admin {
        if let Some(admin) = primary_admin(env) {
            if address_has_role(env, &admin, Role::Admin) && index_position(&live, &admin).is_none()
            {
                live.push_back(admin);
            }
        }
    }

    live
}

fn admin_count(env: &Env) -> u32 {
    live_role_members(env, Role::Admin).len()
}

fn require_admin(env: &Env, caller: &Address) -> Result<(), Error> {
    if address_has_role(env, caller, Role::Admin) {
        touch_role(env, caller, Role::Admin);
        Ok(())
    } else {
        Err(Error::NotAdmin)
    }
}

fn require_admin_or_pauser(env: &Env, caller: &Address) -> Result<(), Error> {
    if address_has_role(env, caller, Role::Admin) {
        touch_role(env, caller, Role::Admin);
        Ok(())
    } else if address_has_role(env, caller, Role::Pauser) {
        touch_role(env, caller, Role::Pauser);
        Ok(())
    } else {
        Err(Error::NotAdmin)
    }
}

fn require_moderator(env: &Env, caller: &Address) -> Result<(), Error> {
    if address_has_role(env, caller, Role::Moderator) {
        Ok(())
    } else {
        Err(Error::NotAdmin)
    }
}

fn require_moderator_or_admin(env: &Env, caller: &Address) -> Result<(), Error> {
    if address_has_role(env, caller, Role::Moderator) || address_has_role(env, caller, Role::Admin)
    {
        Ok(())
    } else {
        Err(Error::NotAdmin)
    }
}

fn removal_key(address: &Address) -> RemovalKey {
    RemovalKey::Record(address.clone())
}

fn bump_removal_ttl(env: &Env, address: &Address) {
    let key = removal_key(address);
    if env.storage().persistent().has(&key) {
        env.storage()
            .persistent()
            .extend_ttl(&key, REMOVAL_TTL_THRESHOLD, REMOVAL_TTL_EXTEND_TO);
    }
}

/// Read a removal record if one is stored. A lapsed TTL does not clear the
/// block: presence of the record is enough, and the read extends TTL so later
/// checks keep seeing it.
fn read_removal(env: &Env, address: &Address) -> Option<Removal> {
    let record = env.storage().persistent().get(&removal_key(address));
    if record.is_some() {
        bump_removal_ttl(env, address);
    }
    record
}

fn write_removal(env: &Env, address: &Address, record: &Removal) {
    let key = removal_key(address);
    env.storage().persistent().set(&key, record);
    env.storage()
        .persistent()
        .extend_ttl(&key, REMOVAL_TTL_THRESHOLD, REMOVAL_TTL_EXTEND_TO);
}

/// Drop a builder entry, its index row and one count unit when present.
/// Returns whether an entry existed. Count and index stay unchanged when the
/// address was never registered.
fn drop_builder_if_present(env: &Env, address: &Address) -> bool {
    let key = (LAB, address.clone());
    if !env.storage().persistent().has(&key) {
        return false;
    }
    env.storage().persistent().remove(&key);

    let mut index = read_index(env);
    if let Some(position) = index_position(&index, address) {
        index.remove(position);
        env.storage().persistent().set(&INDEX, &index);
        env.storage().persistent().extend_ttl(&INDEX, 1000, 5000);
    }

    let count: u32 = env.storage().instance().get(&COUNT).unwrap_or(0);
    env.storage()
        .instance()
        .set(&COUNT, &count.saturating_sub(1));
    true
}

fn persist_role(env: &Env, address: &Address, role: Role) {
    env.storage()
        .persistent()
        .set(&holder_key(role, address), &true);
    env.storage().persistent().extend_ttl(
        &holder_key(role, address),
        ROLE_TTL_THRESHOLD,
        ROLE_TTL_EXTEND_TO,
    );

    let mut members = read_members(env, role);
    if index_position(&members, address).is_none() {
        members.push_back(address.clone());
    }
    write_members(env, role, &members);

    RoleGranted {
        address: address.clone(),
        role,
    }
    .publish(env);
}

fn grant_role_internal(env: &Env, address: &Address, role: Role) -> Result<(), Error> {
    if address_has_role(env, address, role) {
        return Err(Error::AlreadyHasRole);
    }
    persist_role(env, address, role);
    Ok(())
}

fn drop_role_storage(env: &Env, address: &Address, role: Role) {
    env.storage()
        .persistent()
        .remove(&holder_key(role, address));

    let mut members = read_members(env, role);
    if let Some(position) = index_position(&members, address) {
        members.remove(position);
        write_members(env, role, &members);
    }

    RoleRevoked {
        address: address.clone(),
        role,
    }
    .publish(env);
}

fn revoke_role_internal(env: &Env, address: &Address, role: Role) -> Result<(), Error> {
    if !address_has_role(env, address, role) {
        return Err(Error::RoleNotHeld);
    }

    if role == Role::Admin && admin_count(env) <= 1 {
        return Err(Error::LastAdmin);
    }

    drop_role_storage(env, address, role);

    // Keep `get_admin` aligned with a remaining Admin if the primary loses it.
    if role == Role::Admin {
        if let Some(current) = primary_admin(env) {
            if address == &current {
                if let Some(next) = live_role_members(env, Role::Admin).get(0) {
                    env.storage().instance().set(&ADMIN, &next);
                }
            }
        }
    }

    Ok(())
}

fn ensure_primary_admin_role(env: &Env) {
    if let Some(admin) = primary_admin(env) {
        if !holder_live(env, &admin, Role::Admin) {
            persist_role(env, &admin, Role::Admin);
        }
    }
}

fn min_delay(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&MIN_DELAY)
        .unwrap_or(DEFAULT_MIN_DELAY)
}

fn next_action_id(env: &Env) -> u64 {
    env.storage().instance().get(&NEXT_ID).unwrap_or(1)
}

fn read_action_index(env: &Env) -> Vec<u64> {
    env.storage()
        .persistent()
        .get(&ACTION_INDEX)
        .unwrap_or(Vec::new(env))
}

fn write_action_index(env: &Env, index: &Vec<u64>, ttl: u32) {
    env.storage().persistent().set(&ACTION_INDEX, index);
    env.storage()
        .persistent()
        .extend_ttl(&ACTION_INDEX, ttl, ttl);
}

fn action_key(id: u64) -> ActionKey {
    ActionKey::Entry(id)
}

fn read_action(env: &Env, id: u64) -> Option<PendingAction> {
    env.storage().persistent().get(&action_key(id))
}

fn action_ttl_ledgers(env: &Env, pending: &PendingAction) -> u32 {
    let now = env.ledger().sequence();
    pending
        .expiry_ledger
        .saturating_sub(now)
        .saturating_add(100)
        .max(ROLE_TTL_EXTEND_TO)
}

fn write_action(env: &Env, pending: &PendingAction) {
    let key = action_key(pending.id);
    env.storage().persistent().set(&key, pending);
    let ttl = action_ttl_ledgers(env, pending);
    env.storage().persistent().extend_ttl(&key, ttl, ttl);
}

fn remaining_index_ttl(env: &Env, index: &Vec<u64>) -> u32 {
    let mut ttl = ROLE_TTL_EXTEND_TO;
    let mut cursor = 0;
    while cursor < index.len() {
        if let Some(id) = index.get(cursor) {
            if let Some(pending) = read_action(env, id) {
                ttl = ttl.max(action_ttl_ledgers(env, &pending));
            }
        }
        cursor += 1;
    }
    ttl
}

fn drop_action(env: &Env, id: u64) {
    env.storage().persistent().remove(&action_key(id));
    let mut index = read_action_index(env);
    let mut cursor = 0;
    while cursor < index.len() {
        if index.get(cursor) == Some(id) {
            index.remove(cursor);
            let ttl = remaining_index_ttl(env, &index);
            write_action_index(env, &index, ttl);
            return;
        }
        cursor += 1;
    }
}

fn proposer_can_authorize(env: &Env, proposer: &Address, action: &PrivilegedAction) -> bool {
    match action {
        PrivilegedAction::Unpause => {
            address_has_role(env, proposer, Role::Admin)
                || address_has_role(env, proposer, Role::Pauser)
        }
        _ => address_has_role(env, proposer, Role::Admin),
    }
}

fn require_scheduler(env: &Env, caller: &Address, action: &PrivilegedAction) -> Result<(), Error> {
    if proposer_can_authorize(env, caller, action) {
        // Refresh holder TTL on use, matching the admin/pauser guards.
        if address_has_role(env, caller, Role::Admin) {
            touch_role(env, caller, Role::Admin);
        }
        if matches!(action, PrivilegedAction::Unpause)
            && address_has_role(env, caller, Role::Pauser)
        {
            touch_role(env, caller, Role::Pauser);
        }
        Ok(())
    } else {
        Err(Error::NotAdmin)
    }
}

fn validate_action(env: &Env, action: &PrivilegedAction) -> Result<(), Error> {
    match action {
        PrivilegedAction::GrantRole(address, role) => {
            if address_has_role(env, address, *role) {
                Err(Error::AlreadyHasRole)
            } else {
                Ok(())
            }
        }
        PrivilegedAction::RevokeRole(address, role) => {
            // A revoke may be queued before a conflicting grant executes, so
            // a missing role is checked only when the action is applied.
            if *role == Role::Admin
                && address_has_role(env, address, Role::Admin)
                && admin_count(env) <= 1
            {
                Err(Error::LastAdmin)
            } else {
                Ok(())
            }
        }
        PrivilegedAction::SetMinDelay(delay) => {
            if *delay < MIN_DELAY_FLOOR || *delay > MIN_DELAY_CEILING {
                Err(Error::InvalidDelay)
            } else {
                Ok(())
            }
        }
        PrivilegedAction::ProposeAdmin(_) | PrivilegedAction::Unpause => Ok(()),
    }
}

fn apply_action(env: &Env, action: &PrivilegedAction) -> Result<(), Error> {
    match action {
        PrivilegedAction::GrantRole(address, role) => {
            ensure_primary_admin_role(env);
            grant_role_internal(env, address, *role)
        }
        PrivilegedAction::RevokeRole(address, role) => {
            ensure_primary_admin_role(env);
            revoke_role_internal(env, address, *role)
        }
        PrivilegedAction::ProposeAdmin(new_admin) => {
            env.storage().instance().set(&PENDING_ADMIN, new_admin);
            Ok(())
        }
        PrivilegedAction::Unpause => {
            env.storage().instance().set(&PAUSED, &false);
            Paused { paused: false }.publish(env);
            Ok(())
        }
        PrivilegedAction::SetMinDelay(delay) => {
            env.storage().instance().set(&MIN_DELAY, delay);
            Ok(())
        }
    }
}

fn queue_action(env: &Env, proposer: &Address, action: PrivilegedAction) -> Result<u64, Error> {
    require_scheduler(env, proposer, &action)?;
    validate_action(env, &action)?;

    let id = next_action_id(env);
    let now = env.ledger().sequence();
    let earliest = now.saturating_add(min_delay(env));
    let pending = PendingAction {
        id,
        action,
        proposer: proposer.clone(),
        earliest_ledger: earliest,
        expiry_ledger: earliest.saturating_add(ACTION_GRACE_LEDGERS),
    };

    write_action(env, &pending);
    let mut index = read_action_index(env);
    index.push_back(id);
    write_action_index(env, &index, action_ttl_ledgers(env, &pending));
    env.storage()
        .instance()
        .set(&NEXT_ID, &id.saturating_add(1));
    // Keep the instance live at least until the action can expire.
    let instance_ttl = action_ttl_ledgers(env, &pending).max(5000);
    env.storage()
        .instance()
        .extend_ttl(instance_ttl, instance_ttl);

    ActionScheduled {
        id,
        proposer: proposer.clone(),
    }
    .publish(env);

    Ok(id)
}

#[contract]
pub struct Kitewell;

#[contractimpl]
impl Kitewell {
    /// Set the admin in the same transaction that creates the contract.
    ///
    /// The named admin must authorise deployment. A failed constructor aborts
    /// creation, so a contract id never exists without an admin.
    pub fn __constructor(env: Env, admin: Address) {
        admin.require_auth();
        env.storage().instance().set(&ADMIN, &admin);
        env.storage().instance().set(&MIN_DELAY, &DEFAULT_MIN_DELAY);
        env.storage().instance().set(&NEXT_ID, &1u64);
        persist_role(&env, &admin, Role::Admin);
    }

    /// Legacy initialiser for contracts deployed before the constructor.
    ///
    /// Decision: keep `init` so an older two-step deployment that was never
    /// initialised can still be claimed after an upgrade (constructors do not
    /// run on upgrade). Once a constructor has stored `ADMIN`, every later
    /// `init` returns `AlreadyInit`. New Lab deployments never call this.
    pub fn init(env: Env, admin: Address) -> Result<(), Error> {
        if env.storage().instance().has(&ADMIN) {
            return Err(Error::AlreadyInit);
        }
        admin.require_auth();
        env.storage().instance().set(&ADMIN, &admin);
        env.storage().instance().set(&MIN_DELAY, &DEFAULT_MIN_DELAY);
        env.storage().instance().set(&NEXT_ID, &1u64);
        persist_role(&env, &admin, Role::Admin);
        Ok(())
    }

    /// Propose a successor admin. Current admin only.
    ///
    /// The proposal is queued; it does not record a pending admin until the
    /// queued action is executed after the ledger delay.
    pub fn propose_admin(env: Env, admin: Address, new_admin: Address) -> Result<(), Error> {
        admin.require_auth();
        queue_action(&env, &admin, PrivilegedAction::ProposeAdmin(new_admin))?;
        Ok(())
    }

    /// Accept a pending admin transfer. Must be called by the pending admin.
    ///
    /// The caller signs the call and must equal the address stored by
    /// `propose_admin`; on success it becomes the live admin and the pending
    /// slot is cleared.
    pub fn accept_admin(env: Env, new_admin: Address) -> Result<(), Error> {
        new_admin.require_auth();
        let pending: Address = env
            .storage()
            .instance()
            .get(&PENDING_ADMIN)
            .ok_or(Error::NoPendingAdmin)?;
        if new_admin != pending {
            return Err(Error::NotAdmin);
        }
        let previous = primary_admin(&env);
        env.storage().instance().set(&ADMIN, &new_admin);
        env.storage().instance().remove(&PENDING_ADMIN);

        // Move the Admin role with the two-step transfer so the previous
        // admin loses admin-only rights the moment accept succeeds. Last-admin
        // protection does not apply here: the successor is taking the seat.
        if let Some(previous_admin) = previous {
            if previous_admin != new_admin {
                if holder_live(&env, &previous_admin, Role::Admin)
                    || index_position(&read_members(&env, Role::Admin), &previous_admin).is_some()
                {
                    drop_role_storage(&env, &previous_admin, Role::Admin);
                } else {
                    RoleRevoked {
                        address: previous_admin,
                        role: Role::Admin,
                    }
                    .publish(&env);
                }
            }
        }
        if !holder_live(&env, &new_admin, Role::Admin) {
            persist_role(&env, &new_admin, Role::Admin);
        }

        Ok(())
    }

    /// Read the current admin, if the constructor or legacy `init` has run.
    pub fn get_admin(env: Env) -> Option<Address> {
        env.storage().instance().get(&ADMIN)
    }

    /// Read the pending admin, if one has been proposed.
    pub fn get_pending_admin(env: Env) -> Option<Address> {
        env.storage().instance().get(&PENDING_ADMIN)
    }

    /// Pause / unpause toggle for an admin or a pauser.
    ///
    /// Pausing takes effect immediately. Unpausing is queued and only clears
    /// the flag when the scheduled action is executed after the delay.
    /// On an immediate pause it publishes the `paused` event: topic
    /// `("paused",)`, data the new `paused` flag. A rejected caller publishes
    /// nothing.
    pub fn set_paused(env: Env, admin: Address, paused: bool) -> Result<(), Error> {
        admin.require_auth();
        require_admin_or_pauser(&env, &admin)?;

        if paused {
            env.storage().instance().set(&PAUSED, &true);
            Paused { paused: true }.publish(&env);
            return Ok(());
        }

        let currently_paused: bool = env.storage().instance().get(&PAUSED).unwrap_or(false);
        if currently_paused {
            queue_action(&env, &admin, PrivilegedAction::Unpause)?;
            return Ok(());
        }

        env.storage().instance().set(&PAUSED, &false);
        Paused { paused: false }.publish(&env);
        Ok(())
    }

    /// Whether registration is currently paused.
    pub fn paused(env: Env) -> bool {
        env.storage().instance().get(&PAUSED).unwrap_or(false)
    }

    /// Queue a grant of `role` to `address`. Admin only; the admin must sign.
    /// The role is applied only when the queued action is executed.
    pub fn grant_role(env: Env, admin: Address, address: Address, role: Role) -> Result<(), Error> {
        admin.require_auth();
        queue_action(&env, &admin, PrivilegedAction::GrantRole(address, role))?;
        Ok(())
    }

    /// Queue a revoke of `role` from `address`. Admin only; the admin must sign.
    ///
    /// The last remaining admin cannot drop its own `Admin` role, so the
    /// contract cannot be left without one. The revoke takes effect on execute.
    pub fn revoke_role(
        env: Env,
        admin: Address,
        address: Address,
        role: Role,
    ) -> Result<(), Error> {
        admin.require_auth();
        queue_action(&env, &admin, PrivilegedAction::RevokeRole(address, role))?;
        Ok(())
    }

    /// Queue a privileged action and return its id.
    ///
    /// Admins may schedule any action kind. A pauser may schedule `Unpause`.
    /// The stored delay decides `earliest_ledger`; expiry is a fixed grace
    /// window after that ledger.
    pub fn schedule(env: Env, admin: Address, action: PrivilegedAction) -> Result<u64, Error> {
        admin.require_auth();
        queue_action(&env, &admin, action)
    }

    /// Apply a queued action once the delay has elapsed and before expiry.
    ///
    /// Anyone may call this after the delay; the original proposer must still
    /// hold the role required to schedule that action.
    pub fn execute(env: Env, caller: Address, id: u64) -> Result<(), Error> {
        caller.require_auth();
        let pending = read_action(&env, id).ok_or(Error::UnknownAction)?;
        let now = env.ledger().sequence();
        if now < pending.earliest_ledger {
            return Err(Error::TooEarly);
        }
        if now > pending.expiry_ledger {
            return Err(Error::Expired);
        }
        if !proposer_can_authorize(&env, &pending.proposer, &pending.action) {
            return Err(Error::NotAdmin);
        }
        if address_has_role(&env, &pending.proposer, Role::Admin) {
            touch_role(&env, &pending.proposer, Role::Admin);
        }
        if matches!(pending.action, PrivilegedAction::Unpause)
            && address_has_role(&env, &pending.proposer, Role::Pauser)
        {
            touch_role(&env, &pending.proposer, Role::Pauser);
        }

        apply_action(&env, &pending.action)?;
        drop_action(&env, id);

        ActionExecuted { id, caller }.publish(&env);
        Ok(())
    }

    /// Cancel a queued action. Admin only.
    pub fn cancel(env: Env, admin: Address, id: u64) -> Result<(), Error> {
        admin.require_auth();
        require_admin(&env, &admin)?;
        if read_action(&env, id).is_none() {
            return Err(Error::UnknownAction);
        }
        drop_action(&env, id);
        ActionCancelled { id, admin }.publish(&env);
        Ok(())
    }

    /// Page queued actions that have not been executed or cancelled.
    pub fn pending_actions(env: Env, start: u32, limit: u32) -> Vec<PendingAction> {
        let index = read_action_index(&env);
        let len = index.len();
        let mut page = Vec::new(&env);

        if limit == 0 || start >= len {
            return page;
        }

        let end = start.saturating_add(limit.min(ACTION_PAGE_MAX)).min(len);
        let mut cursor = start;
        while cursor < end {
            if let Some(id) = index.get(cursor) {
                if let Some(pending) = read_action(&env, id) {
                    page.push_back(pending);
                }
            }
            cursor += 1;
        }

        page
    }

    /// Current minimum delay in ledgers, as stored at init or by a queued change.
    pub fn get_min_delay(env: Env) -> u32 {
        min_delay(&env)
    }

    /// Whether `address` currently holds `role`. Readable without auth.
    pub fn has_role(env: Env, address: Address, role: Role) -> bool {
        address_has_role(&env, &address, role)
    }

    /// Page through addresses that currently hold `role`. Readable without auth.
    ///
    /// Expired holder entries are omitted. `start` past the end returns an
    /// empty page. Pages are capped at `ROLE_PAGE_MAX`.
    pub fn list_role_members(env: Env, role: Role, start: u32, limit: u32) -> Vec<Address> {
        let members = live_role_members(&env, role);
        let len = members.len();
        let mut page = Vec::new(&env);

        if limit == 0 || start >= len {
            return page;
        }

        let end = start.saturating_add(limit.min(ROLE_PAGE_MAX)).min(len);
        let mut cursor = start;
        while cursor < end {
            if let Some(address) = members.get(cursor) {
                page.push_back(address);
            }
            cursor += 1;
        }

        page
    }

    /// Interface revision of the registry entry points and events.
    ///
    /// Always matches the `interface_version` contract metadata entry.
    pub fn interface_version(_env: Env) -> u32 {
        INTERFACE_VERSION
    }

    /// Returns the lab name. Useful as a smoke-test invoke.
    pub fn lab_name(env: Env) -> String {
        String::from_str(&env, "Kitewell")
    }

    /// How many builders have checked in.
    pub fn builder_count(env: Env) -> u32 {
        env.storage().instance().get(&COUNT).unwrap_or(0)
    }

    /// Page through the addresses in the registry index.
    ///
    /// The index holds one row per registered builder, in check-in order, so
    /// the length always matches `builder_count`. `start` past the end returns
    /// an empty page rather than an error. Pages are capped at
    /// `BUILDER_PAGE_MAX` entries so a single read cannot grow unbounded.
    pub fn list_builders(env: Env, start: u32, limit: u32) -> Vec<Address> {
        let index = read_index(&env);
        let len = index.len();
        let mut page = Vec::new(&env);

        if limit == 0 || start >= len {
            return page;
        }

        let end = start.saturating_add(limit.min(BUILDER_PAGE_MAX)).min(len);
        let mut cursor = start;
        while cursor < end {
            if let Some(address) = index.get(cursor) {
                page.push_back(address);
            }
            cursor += 1;
        }

        page
    }

    /// Check in a builder nickname for `caller`. Overwrites previous name.
    ///
    /// Rejects an empty nickname, so a stored builder always has a name.
    ///
    /// On success it publishes the `register` event: topics
    /// `("register", caller)`, data `(name, is_new)` where `is_new` is true
    /// only when this was the caller's first check-in.
    pub fn register(env: Env, caller: Address, name: String) -> Result<(), Error> {
        caller.require_auth();

        // Empty-name guard: payload validation only, so it stays independent of
        // the admin pause flag (#13) and of any other state-based check.
        if name.is_empty() {
            return Err(Error::EmptyName);
        }

        // A moderator block outlives pause: a removed address stays blocked
        // even while self-service registration is closed, and the more
        // specific `Blocked` error is what the register simulation reports.
        if read_removal(&env, &caller).is_some() {
            return Err(Error::Blocked);
        }

        let paused: bool = env.storage().instance().get(&PAUSED).unwrap_or(false);
        if paused {
            return Err(Error::Paused);
        }

        let key = (LAB, caller.clone());
        let is_new = !env.storage().persistent().has(&key);
        env.storage().persistent().set(&key, &name);

        if is_new {
            let count: u32 = env.storage().instance().get(&COUNT).unwrap_or(0);
            env.storage().instance().set(&COUNT, &(count + 1));
            env.storage().instance().extend_ttl(1000, 5000);

            // The index carries one row per registered builder. It is only
            // appended for a first check-in, so a second register for the same
            // address cannot add a duplicate row.
            let mut index = read_index(&env);
            index.push_back(caller.clone());
            env.storage().persistent().set(&INDEX, &index);
            env.storage().persistent().extend_ttl(&INDEX, 1000, 5000);
        }

        env.storage().persistent().extend_ttl(&key, 1000, 5000);

        // Emitted only after every check passed and storage was written, so a
        // rejected check-in (empty name, paused) publishes nothing.
        Register {
            caller: caller.clone(),
            name,
            is_new,
        }
        .publish(&env);

        Ok(())
    }

    /// Rename a builder's existing nickname. Count unchanged.
    ///
    /// Auth-gated to `caller`. Requires the caller to already be registered,
    /// and rejects an empty new name just like `register`. Blocked while
    /// paused. On success the stored name updates and `COUNT` stays stable,
    /// so a builder who mistyped can edit in place without inflating the
    /// count.
    pub fn rename(env: Env, caller: Address, new_name: String) -> Result<(), Error> {
        caller.require_auth();

        // Empty-name guard: payload validation.
        if new_name.is_empty() {
            return Err(Error::EmptyName);
        }

        let paused: bool = env.storage().instance().get(&PAUSED).unwrap_or(false);
        if paused {
            return Err(Error::Paused);
        }

        let key = (LAB, caller.clone());
        if !env.storage().persistent().has(&key) {
            return Err(Error::NotRegistered);
        }

        env.storage().persistent().set(&key, &new_name);
        env.storage().persistent().extend_ttl(&key, 1000, 5000);

        Ok(())
    }

    /// Remove the caller's own check-in.
    ///
    /// Auth-gated to `caller`, and blocked while paused just like `register`.
    /// Rejects an address that has no entry with `NotRegistered`, so the count
    /// can never be decremented for a builder that was never counted. The
    /// stored nickname is removed and `COUNT` goes down by one; re-registering
    /// later therefore counts as a brand new builder again.
    pub fn unregister(env: Env, caller: Address) -> Result<(), Error> {
        caller.require_auth();

        let paused: bool = env.storage().instance().get(&PAUSED).unwrap_or(false);
        if paused {
            return Err(Error::Paused);
        }

        let key = (LAB, caller.clone());
        if !env.storage().persistent().has(&key) {
            return Err(Error::NotRegistered);
        }
        env.storage().persistent().remove(&key);

        // Drop the caller's row from the index so its length keeps matching
        // `COUNT`. The entry is known to exist, so a stored index built by
        // `register` must contain it.
        let mut index = read_index(&env);
        if let Some(position) = index_position(&index, &caller) {
            index.remove(position);
            env.storage().persistent().set(&INDEX, &index);
            env.storage().persistent().extend_ttl(&INDEX, 1000, 5000);
        }

        // `COUNT` is only bumped together with a stored entry, so it is at
        // least 1 here; saturating_sub keeps the never-below-zero invariant.
        let count: u32 = env.storage().instance().get(&COUNT).unwrap_or(0);
        env.storage()
            .instance()
            .set(&COUNT, &count.saturating_sub(1));

        Ok(())
    }

    /// Look up a builder's registered nickname, if any.
    pub fn get_builder(env: Env, address: Address) -> Option<String> {
        let key = (LAB, address);
        env.storage().persistent().get(&key)
    }

    /// Remove a builder (or block an unregistered address) as a moderator.
    ///
    /// Restricted to the moderator role. Pause does not apply: this is not a
    /// self-service call. An address that is not currently registered is still
    /// blocked, so it cannot check in later. The builder entry, index row and
    /// count change only when an entry existed. On success a persistent
    /// `Removal` is stored and a `moderate_remove` event is published with the
    /// address as a topic and the reason code as data.
    pub fn moderate_remove(
        env: Env,
        moderator: Address,
        address: Address,
        reason: u32,
    ) -> Result<(), Error> {
        moderator.require_auth();
        require_moderator(&env, &moderator)?;

        drop_builder_if_present(&env, &address);

        write_removal(
            &env,
            &address,
            &Removal {
                moderator,
                reason,
                ledger: env.ledger().sequence(),
            },
        );

        ModerateRemove { address, reason }.publish(&env);

        Ok(())
    }

    /// The active removal record for `address`, if a moderator block is in
    /// force. Readable without auth.
    pub fn removal_of(env: Env, address: Address) -> Option<Removal> {
        read_removal(&env, &address)
    }

    /// Clear a moderator block so `address` may register again.
    ///
    /// A moderator or an admin may call this. Pause does not apply. Lifting a
    /// block that does not exist is rejected with `NotBlocked`. On success the
    /// record is deleted and a `lift_block` event is published with the
    /// address as a topic and the former reason code as data.
    pub fn lift_block(env: Env, caller: Address, address: Address) -> Result<(), Error> {
        caller.require_auth();
        require_moderator_or_admin(&env, &caller)?;

        let record = read_removal(&env, &address).ok_or(Error::NotBlocked)?;
        env.storage().persistent().remove(&removal_key(&address));

        LiftBlock {
            address,
            reason: record.reason,
        }
        .publish(&env);

        Ok(())
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{
        testutils::{Address as _, Ledger as _},
        Env,
    };

    fn read_meta_u32(bytes: &[u8], cursor: &mut usize) -> u32 {
        let mut buffer = [0u8; 4];
        buffer.copy_from_slice(&bytes[*cursor..*cursor + 4]);
        *cursor += 4;
        u32::from_be_bytes(buffer)
    }

    fn read_meta_text<'a>(bytes: &'a [u8], cursor: &mut usize) -> &'a str {
        let length = read_meta_u32(bytes, cursor) as usize;
        let start = *cursor;
        let end = start + length;
        let text = core::str::from_utf8(&bytes[start..end]).expect("UTF-8 metadata");
        *cursor = start + ((length + 3) & !3);
        text
    }

    #[test]
    fn interface_version_matches_contract_meta() {
        // Generated by `contractmeta!` for key "interface_version".
        let metadata: &[u8] = &super::__CONTRACT_KEY_696e746572666163655f76657273696f6e;
        let mut cursor = 0;
        assert_eq!(read_meta_u32(metadata, &mut cursor), 0);
        assert_eq!(read_meta_text(metadata, &mut cursor), "interface_version");
        let version = read_meta_text(metadata, &mut cursor);
        assert_eq!(cursor, metadata.len());
        assert_eq!(
            version.parse::<u32>().expect("integer version"),
            INTERFACE_VERSION
        );
    }

    #[test]
    fn interface_version_accessor_matches_constant() {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(Kitewell, (Address::generate(&env),));
        let client = KitewellClient::new(&env, &id);
        assert_eq!(client.interface_version(), INTERFACE_VERSION);
    }

    fn execute_latest(env: &Env, client: &KitewellClient, caller: &Address) {
        let page = client.pending_actions(&0, &50);
        let pending = page.get(page.len() - 1).expect("queued action");
        env.ledger().with_mut(|info| {
            info.sequence_number = pending.earliest_ledger;
        });
        client.execute(caller, &pending.id);
    }

    #[test]
    fn lab_name_works() {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(Kitewell, (Address::generate(&env),));
        let client = KitewellClient::new(&env, &id);
        assert_eq!(client.lab_name(), String::from_str(&env, "Kitewell"));
    }

    #[test]
    fn register_and_count() {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(Kitewell, (Address::generate(&env),));
        let client = KitewellClient::new(&env, &id);
        let a = Address::generate(&env);

        assert_eq!(client.builder_count(), 0);
        client.register(&a, &String::from_str(&env, "cem"));
        assert_eq!(client.builder_count(), 1);
        assert_eq!(client.get_builder(&a), Some(String::from_str(&env, "cem")));
    }

    #[test]
    fn register_rejects_empty_name() {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(Kitewell, (Address::generate(&env),));
        let client = KitewellClient::new(&env, &id);
        let a = Address::generate(&env);

        assert_eq!(
            client.try_register(&a, &String::from_str(&env, "")),
            Err(Ok(Error::EmptyName))
        );

        // The rejected check-in wrote nothing: no nickname and no count bump.
        assert_eq!(client.get_builder(&a), None);
        assert_eq!(client.builder_count(), 0);
    }

    #[test]
    fn register_rejects_empty_name_while_paused() {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let id = env.register(Kitewell, (admin.clone(),));
        let client = KitewellClient::new(&env, &id);
        let a = Address::generate(&env);

        client.set_paused(&admin, &true);

        // Empty name is payload validation, so pause does not change the error.
        assert_eq!(
            client.try_register(&a, &String::from_str(&env, "")),
            Err(Ok(Error::EmptyName))
        );
        assert_eq!(client.get_builder(&a), None);
        assert_eq!(client.builder_count(), 0);
    }

    #[test]
    fn get_builder_never_registered_is_none() {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(Kitewell, (Address::generate(&env),));
        let client = KitewellClient::new(&env, &id);
        let stranger = Address::generate(&env);

        // Lookup is a pure read: no auth and nothing written for an unknown addr.
        assert_eq!(client.get_builder(&stranger), None);
    }

    #[test]
    fn register_twice_keeps_count_and_latest_name() {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(Kitewell, (Address::generate(&env),));
        let client = KitewellClient::new(&env, &id);
        let a = Address::generate(&env);

        client.register(&a, &String::from_str(&env, "cem"));
        assert_eq!(client.builder_count(), 1);

        // Re-registering is idempotent for the count and overwrites the nickname.
        client.register(&a, &String::from_str(&env, "cem-late"));
        assert_eq!(client.builder_count(), 1);
        assert_eq!(
            client.get_builder(&a),
            Some(String::from_str(&env, "cem-late"))
        );
    }

    #[test]
    fn init_sets_admin() {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let id = env.register(Kitewell, (admin.clone(),));
        let client = KitewellClient::new(&env, &id);

        // The constructor stores the admin in the create step.
        assert_eq!(client.get_admin(), Some(admin));
    }

    #[test]
    fn init_fails_if_already_set() {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let id = env.register(Kitewell, (admin.clone(),));
        let client = KitewellClient::new(&env, &id);

        assert_eq!(client.try_init(&admin), Err(Ok(Error::AlreadyInit)));
    }

    #[test]
    fn set_paused_works_as_admin() {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let id = env.register(Kitewell, (admin.clone(),));
        let client = KitewellClient::new(&env, &id);

        assert!(client.try_set_paused(&admin, &true).is_ok());
    }

    #[test]
    fn set_paused_rejects_non_admin() {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let id = env.register(Kitewell, (admin.clone(),));
        let client = KitewellClient::new(&env, &id);
        let other = Address::generate(&env);

        assert_eq!(
            client.try_set_paused(&other, &true),
            Err(Ok(Error::NotAdmin))
        );
    }

    #[test]
    fn set_paused_rejects_before_init() {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let id = env.register(Kitewell, (admin,));
        let client = KitewellClient::new(&env, &id);
        let stranger = Address::generate(&env);

        // Constructor already stored an admin, so a different caller is rejected.
        assert_eq!(
            client.try_set_paused(&stranger, &true),
            Err(Ok(Error::NotAdmin))
        );
    }

    #[test]
    fn register_rejects_when_paused() {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let id = env.register(Kitewell, (admin.clone(),));
        let client = KitewellClient::new(&env, &id);
        let a = Address::generate(&env);

        client.set_paused(&admin, &true);

        assert_eq!(
            client.try_register(&a, &String::from_str(&env, "blocked")),
            Err(Ok(Error::Paused))
        );
        assert_eq!(client.builder_count(), 0);
    }

    #[test]
    fn register_resumes_after_unpause() {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let id = env.register(Kitewell, (admin.clone(),));
        let client = KitewellClient::new(&env, &id);
        let a = Address::generate(&env);

        client.set_paused(&admin, &true);
        client.set_paused(&admin, &false);
        execute_latest(&env, &client, &admin);

        client.register(&a, &String::from_str(&env, "cem"));
        assert_eq!(client.builder_count(), 1);
    }

    #[test]
    fn paused_defaults_false_and_follows_set_paused() {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let id = env.register(Kitewell, (admin.clone(),));
        let client = KitewellClient::new(&env, &id);

        // A contract that was never paused reports false, not a missing value.
        assert!(!client.paused());

        client.set_paused(&admin, &true);
        assert!(client.paused());

        client.set_paused(&admin, &false);
        assert!(client.paused());
        execute_latest(&env, &client, &admin);
        assert!(!client.paused());
    }

    #[test]
    fn get_builder_unregistered_address_is_none() {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(Kitewell, (Address::generate(&env),));
        let client = KitewellClient::new(&env, &id);
        let known = Address::generate(&env);
        let stranger = Address::generate(&env);

        // Populate the registry so the miss is not just an empty contract.
        client.register(&known, &String::from_str(&env, "cem"));
        assert_eq!(
            client.get_builder(&known),
            Some(String::from_str(&env, "cem"))
        );

        // A never-registered address has no entry even alongside real ones.
        assert_eq!(client.get_builder(&stranger), None);
        assert_eq!(client.builder_count(), 1);
    }

    #[test]
    fn rename_changes_name_without_changing_count() {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(Kitewell, (Address::generate(&env),));
        let client = KitewellClient::new(&env, &id);
        let a = Address::generate(&env);

        // Register first
        client.register(&a, &String::from_str(&env, "typo"));
        assert_eq!(client.builder_count(), 1);
        assert_eq!(client.get_builder(&a), Some(String::from_str(&env, "typo")));

        // Rename keeps the count stable
        client.rename(&a, &String::from_str(&env, "fixed"));
        assert_eq!(client.builder_count(), 1);
        assert_eq!(
            client.get_builder(&a),
            Some(String::from_str(&env, "fixed"))
        );
    }

    #[test]
    fn rename_twice_keeps_count_stable() {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(Kitewell, (Address::generate(&env),));
        let client = KitewellClient::new(&env, &id);
        let a = Address::generate(&env);

        client.register(&a, &String::from_str(&env, "first"));
        assert_eq!(client.builder_count(), 1);

        client.rename(&a, &String::from_str(&env, "second"));
        assert_eq!(client.builder_count(), 1);

        client.rename(&a, &String::from_str(&env, "third"));
        assert_eq!(client.builder_count(), 1);
        assert_eq!(
            client.get_builder(&a),
            Some(String::from_str(&env, "third"))
        );
    }

    #[test]
    fn rename_rejects_unregistered_caller() {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(Kitewell, (Address::generate(&env),));
        let client = KitewellClient::new(&env, &id);
        let a = Address::generate(&env);

        assert_eq!(
            client.try_rename(&a, &String::from_str(&env, "nope")),
            Err(Ok(Error::NotRegistered))
        );
        assert_eq!(client.get_builder(&a), None);
        assert_eq!(client.builder_count(), 0);
    }

    #[test]
    fn rename_rejects_empty_name() {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(Kitewell, (Address::generate(&env),));
        let client = KitewellClient::new(&env, &id);
        let a = Address::generate(&env);

        client.register(&a, &String::from_str(&env, "valid"));
        assert_eq!(
            client.try_rename(&a, &String::from_str(&env, "")),
            Err(Ok(Error::EmptyName))
        );
        // Name unchanged
        assert_eq!(
            client.get_builder(&a),
            Some(String::from_str(&env, "valid"))
        );
    }

    #[test]
    fn rename_rejects_when_paused() {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let id = env.register(Kitewell, (admin.clone(),));
        let client = KitewellClient::new(&env, &id);
        let a = Address::generate(&env);

        client.register(&a, &String::from_str(&env, "before"));
        client.set_paused(&admin, &true);

        assert_eq!(
            client.try_rename(&a, &String::from_str(&env, "blocked")),
            Err(Ok(Error::Paused))
        );
        // Name unchanged
        assert_eq!(
            client.get_builder(&a),
            Some(String::from_str(&env, "before"))
        );
    }
}
