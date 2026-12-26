# Kitewell — Soroban contract

On-chain builder check-in for the Kitewell Testnet experience.

## Methods

| Method | Description |
|--------|-------------|
| `__constructor(admin)` | Runs at create; stores the admin and the minimum delay. The admin must authorise deployment |
| `init(admin)` | Legacy claim path for contracts deployed before the constructor; returns `AlreadyInit` once an admin is stored |
| `get_admin()` | Returns the current admin, if initialised |
| `propose_admin(admin, new_admin)` | Queues a successor proposal |
| `accept_admin(new_admin)` | Pending admin accepts and takes over |
| `set_paused(admin, paused)` | Pause immediately; unpause is queued |
| `grant_role(admin, address, role)` | Queues a grant of `Admin`, `Pauser`, or `Moderator` |
| `revoke_role(admin, address, role)` | Queues a role revoke |
| `schedule(admin, action)` | Queues a privileged action and returns its id |
| `execute(caller, id)` | Applies a queued action after the delay and before expiry |
| `cancel(admin, id)` | Removes a queued action |
| `pending_actions(start, limit)` | Page queued actions |
| `get_min_delay()` | Current minimum delay in ledgers |
| `has_role(address, role)` | Whether an address holds a role |
| `list_role_members(role, start, limit)` | Page addresses that hold a role |
| `interface_version()` | Interface revision (`u32`), matching the Wasm `interface_version` metadata entry |
| `lab_name()` | Returns `"Kitewell"` |
| `builder_count()` | Number of unique registered builders |
| `register(caller, name)` | Auth-gated check-in; stores nickname |
| `unregister(caller)` | Auth-gated check-out; removes the caller's row |
| `get_builder(address)` | Lookup nickname |

## Behavior notes

**Auth gate.** `register(caller, name)` and `unregister(caller)` both call
`caller.require_auth()` before they touch storage, so every check-in and
check-out must be signed by the `caller` address passed in. The read methods
(`lab_name`, `builder_count`, `get_builder`, `get_admin`) are permissionless
and need no auth entry. The admin-bearing methods (`init`, `set_paused`,
`propose_admin`, `accept_admin`) are described below.

**Count on first register.** `builder_count()` is incremented only the first
time a given `caller` is seen: `register` checks whether the persistent
`(KITEWELL, caller)` entry already exists, writes the nickname, and bumps the
instance counter only when the entry was missing. Calling `register` again for
the same address overwrites the stored name without changing the count.

**Count on unregister.** `unregister(caller)` removes the persistent
`(KITEWELL, caller)` entry and decrements `builder_count()` by one (a
saturating subtraction, so it can never go below zero). It is rejected with
`NotRegistered` (`6`) when the caller has no entry, and with `Paused` (`4`)
while the registry is paused, matching `register`. Because a removed builder is
no longer counted, a later `register` for the same address counts as new again.

**TTL extend on write.** `register` is the only method that extends storage
TTL. When a new builder is added it extends the instance storage TTL with
`extend_ttl(1000, 5000)` alongside the counter update, and it always extends the
persistent `(KITEWELL, caller)` entry TTL with `extend_ttl(1000, 5000)` after
writing the name. Reads never extend TTL, so a long-idle registry can still
require a write to keep entries live.

## Admin transfer (two-step)

The constructor (or the legacy `init`) stores the admin once, grants that
address the `Admin` role, and records the default minimum delay of 720 ledgers
(about one hour). `SetMinDelay` accepts 720 to 120960 ledgers (about one week);
other values return `InvalidDelay` (15). Authority is
stored per address as `Admin`, `Pauser`, or `Moderator`. Role grants, role
revokes, admin proposals, unpausing, and delay changes take effect only after
`schedule` / `execute`. Pausing stays immediate. `has_role` and
`list_role_members` are permissionless reads.

A shared admin guard replaces the old load-and-compare checks.
`propose_admin` still requires an admin. `set_paused` accepts either an admin
or a pauser. A contract deployed before roles existed still treats the
instance `ADMIN` key as `Admin`.

To hand control to a new address without a single irreversible call, use the
two-step flow:

1. **Propose.** The current admin calls
   `propose_admin(admin, new_admin)`. It requires `admin.require_auth()` and
   checks that the signer holds `Admin`; on mismatch it returns
   `NotAdmin` (3). On success the proposal is queued. After the delay,
   `execute` records `new_admin` as *pending* and the current admin keeps
   full control. A later executed proposal overwrites the pending address.
2. **Accept.** The pending address calls `accept_admin(new_admin)`. It requires
   `new_admin.require_auth()` and must match the pending address; a different
   signer returns `NotAdmin` (3). If nothing is pending it returns the new
   `NoPendingAdmin` (5). On success `new_admin` becomes the live `ADMIN`, the
   `Admin` role moves to the successor, the previous admin loses that role,
   and the pending slot is cleared.

Because control only moves on the second step, a typo in the proposed address
leaves the current admin in charge, and the old admin loses admin-only rights
(such as `grant_role`) the moment the transfer completes. The last admin
cannot revoke its own `Admin` role (`LastAdmin`, 9). `get_admin()` reads the
current admin (or `None` before `init`). Role writes extend persistent TTL;
an expired pauser entry does not keep pause rights. Multisig admins are
out of scope.

## Events

The two state-changing methods each publish exactly one event, so an indexer can
follow check-ins and pause changes without polling storage. Events are published
only on success: a call that returns an error (`EmptyName`, `Paused`,
`NotAdmin`) publishes nothing at all.

| Event | Topics | Data | Published by |
|-------|--------|------|--------------|
| `register` | `("register", caller)` | `(name, is_new)` | every successful `register` |
| `paused` | `("paused",)` | `paused` (`bool`) | every successful `set_paused` |
| `role_granted` | `("role_granted", address)` | `Role` | every successful role grant |
| `role_revoked` | `("role_revoked", address)` | `Role` | every successful role revoke |
| `scheduled` | `("scheduled", id)` | proposer | every successful `schedule` |
| `executed` | `("executed", id)` | caller | every successful `execute` |
| `cancelled` | `("cancelled", id)` | admin | every successful `cancel` |

**`register`** — topics `[Symbol("register"), Address(caller)]`, data
`[String(name), Bool(is_new)]` (a two-element vector in this order). `caller`
and `name` are the ones from that call, so on a re-register `name` is the newly
stored nickname. `is_new` is `true` only when the caller had no stored entry
before — exactly when `builder_count()` went up. Re-registering publishes the
same event with `is_new = false`; the event therefore carries everything needed
to keep a mirror of the registry in sync.

**`paused`** — topics `[Symbol("paused")]` (a single topic, no address), data
the new flag as a bare `Bool`. It is published for both pausing and unpausing,
so a sequence of these events is enough to reconstruct the current pause state.

`contracts/kitewell/tests/events.rs` asserts these topics and payloads
exactly, including that a rejected call publishes nothing. Note that
`env.events().all()` exposes only the events of the most recent contract
invocation, which is why each assertion is taken right after the call it
describes.

## Contract metadata

Every workspace crate writes SEP-46 entries into the `contractmetav0` Wasm
custom section with `contractmeta!`:

| Key | Value |
|-----|-------|
| `name` | Human name of the contract |
| `desc` | Short description |
| `source_repo` | Source repository URL |
| `version` | Crate version from `CARGO_PKG_VERSION` |
| `interface_version` | Integer interface revision (string form) |
| `commit` | Build commit, only when `KITEWELL_BUILD_COMMIT` (or `GIT_COMMIT`, `BUILD_COMMIT`) is set at build time |

The registry exposes `interface_version() -> u32`, which returns the same
constant as its `interface_version` metadata entry. A unit test asserts that
the two values match. The build commit entry is absent in local builds unless
`KITEWELL_BUILD_COMMIT` is set. Metadata is not signed or attested, and it does
not make builds reproducible.

### Interface version policy

Increase `interface_version` when a change breaks an existing caller or
indexer:

- a public function is removed or renamed;
- a function argument or return type changes;
- an error code or stored enum changes meaning or shape;
- an event's topics or data layout changes.

Do not change `interface_version` for compatible or additive changes:

- a new function or a new read-only entry point;
- a new event kind;
- documentation, comments, or refactoring that keeps the interface;
- bug fixes that keep signatures and event shapes;
- metadata entries other than `interface_version`.

Build with a commit stamp when available (local builds may omit it):

```bash
KITEWELL_BUILD_COMMIT=$(git rev-parse HEAD) \
  stellar contract build --manifest-path contracts/kitewell/Cargo.toml
```

Read the metadata back from a built Wasm:

```bash
stellar contract info meta --wasm contracts/target/wasm32v1-none/release/kitewell.wasm
```

The Lab tab fetches the deployed code entry through Soroban RPC, decodes the
metadata, and warns when `interface_version` differs from the version the
frontend expects. A contract deployed before this change has no custom
entries and shows "No metadata".

## Contract accounts (C addresses)

The registry takes any `Address` as `caller`, so a contract account registers,
renames and unregisters like a keypair account. `require_auth` makes the host
call that account's `__check_auth`, and the builder is stored under its C
address. Events and `get_builder` carry the C address too.

`passkey_account` is a test-only account contract that accepts one WebAuthn
(secp256r1) signature. It has no recovery or spending policy, ignores what is
being authorised and does not check the relying party. Do not keep value in it.
`kitewell/tests/passkey_account.rs` drives the registry through it with real
authorization entries.

The Lab's "Passkey account" panel uses a copy installed on Testnet
(`46dc7403a6c74c0d053be466e459731aa939fe14967d1504ab701a63ce797aef`). After a
Testnet reset, install it again and set `VITE_PASSKEY_ACCOUNT_WASM_HASH`:

```bash
stellar contract build --manifest-path contracts/Cargo.toml --package passkey-account
stellar contract upload --network testnet --source <identity> \
  --wasm contracts/target/wasm32v1-none/release/passkey_account.wasm
```

## Build

Requires Rust. Unit tests:

```bash
cargo test --manifest-path contracts/kitewell/Cargo.toml
```

Release WASM (needs [Stellar CLI](https://developers.stellar.org/docs/tools/cli) **v25.2.0+**):

```bash
stellar contract build --manifest-path contracts/kitewell/Cargo.toml
```

> `cargo build --target wasm32v1-none` alone is not enough on soroban-sdk 28 — use `stellar contract build`.

## Deploy (Testnet)

Quick path: `bash scripts/dev-bootstrap.sh --deploy` builds the Wasm, creates a
funded Testnet identity, deploys the registry, runs `init(admin)` and writes
`KITEWELL_CONTRACT_ID` into `backend/.env`. Use `--dry-run` to preview it.

Manual path with the [Stellar CLI](https://developers.stellar.org/docs/tools/cli):

```bash
stellar contract deploy \
  --wasm target/wasm32v1-none/release/kitewell.wasm \
  --source-account <IDENTITY> \
  --network testnet \
  -- \
  --admin <ADMIN_ADDRESS>
```

The constructor argument is the admin. Creation fails as a whole if the admin
does not authorise the deploy, so there is no window in which anyone can call
`init` and take a freshly created id.

Set the contract id on the backend (`_FUTURENET` for Futurenet):

```bash
export KITEWELL_CONTRACT_ID_TESTNET=C...
```

### Deploy from the Lab tab (no backend id)

When the backend has no id for the network, the frontend Lab tab can deploy this same
contract without leaving the browser:

1. Build the Wasm locally: `npm run build:contracts` (or `stellar contract build
   --manifest-path contracts/kitewell/Cargo.toml`). The file is
   `contracts/target/wasm32v1-none/release/kitewell.wasm`.
2. Start the backend, connect Freighter on Testnet, and open the **Lab** tab.
3. Choose the Wasm file under **Deploy from Wasm** and click **Deploy contract**.
   Two Freighter signatures are requested in order: upload Wasm, then create
   the contract with the connected account as the constructor admin. There is
   no separate `init` transaction.
4. The new contract id is shown, copied to the clipboard when available, and
   used for the whole Lab. This browser keeps it, with the create transaction
   and ledger, until you remove it. Deploying again asks for confirmation and
   keeps every earlier id visible.

The panel never writes backend environment variables. To use the id in
every browser, set it yourself:

```bash
export KITEWELL_CONTRACT_ID_TESTNET=C...   # the id shown in the Lab tab
```

A failed deploy shows no contract id. Creation either stores the constructor
admin or fails as a whole.

`init` remains only so a contract deployed before this change, and never
initialised, can still be claimed after an upgrade (constructors do not run on
upgrade). Once the constructor has stored an admin, `init` always returns
`AlreadyInit`. If the backend is configured with such a pre-constructor id
that still has no admin, the Lab warns that anyone can claim it and does not
initialise it silently.

## Register from the Lab tab

After deploy, the frontend Lab tab reads `lab_name()`, `builder_count()`, and
`get_builder(viewer)` via Soroban RPC, and lets Freighter sign a
`register(caller, name)` invoke:

1. Start the backend (`npm run dev:backend`) so `/api/network` serves
   the contract id, then open the Lab tab.
2. Enter a builder name (≤ 64 chars) and hit **Sign & register**. Freighter
   pops up to sign the assembled Soroban transaction.
3. The UI polls for on-chain confirmation, then refreshes `builder_count` and
   shows your nickname from `get_builder`, with an explorer link for the tx.

Reads and registration use the public Testnet RPC
(`https://soroban-testnet.stellar.org`, env-overridable via
`SOROBAN_RPC_URL` on both backend and frontend).

### Workspace verification

Run `npm run test:contracts` from the repository root to test all four crates.
Set `REGISTRY_PROP_CASES` to increase the number of deterministic registry
sequences. A failure reports its seed and a reduced sequence of operations.
The registry cost test compares native SDK CPU estimates with checked-in
limits. Run `npm run build:contracts` to build all Wasm artifacts.

The registry's one-time `init` call requires the configured admin's
authorization. Sign initialization with that account when deploying a new
instance.

## Verify a tagged release

Download `SHA256SUMS`, `release-manifest-<tag>.json`, and the artifacts from
the GitHub release. Verify the downloaded files first:

```bash
sha256sum --check SHA256SUMS
```

Compare each file's `size` and `sha256` in the manifest with the downloaded
file. The manifest records the release tag, source commit, Rust toolchain, and
each artifact's name, kind, size, and SHA-256 digest. To verify GitHub's build
provenance for every release asset, install GitHub CLI and run:

```bash
gh attestation verify kitewell.wasm --repo Kitewell-lab/Kitewell
gh attestation verify kitewell-site-v<tag>.tar.gz --repo Kitewell-lab/Kitewell
gh attestation verify kitewell-backend-v<tag>.tar.gz --repo Kitewell-lab/Kitewell
```

Repeat the attestation command for each downloaded Wasm file. Only deploy a
Wasm after its checksum matches the manifest and its attestation verifies
against this repository.
