# Kitewell

![Demo](https://img.shields.io/badge/demo-🌐-brightgreen)

**Kitewell** is an open-source Stellar Testnet monorepo for builders and [Stellar Wave / Drips](https://www.drips.network/wave/stellar) contributors.

When you apply the repo on Drips, tag / describe it across all three layers:

| Layer | Path | Role |
|-------|------|------|
| **Frontend** | `frontend/` | React + Vite + Freighter wallet lab UI |
| **Backend** | `backend/` | Express API — Horizon helpers, network + contract config |
| **Contract** | `contracts/kitewell/` | Soroban registry (`register` / `get_builder` / `lab_name`) |

## Architecture

```
kitewell/
├── frontend/          # Freighter connect, fund, trustlines, send, history, lab panel
├── backend/           # /health, /api/network, account, payment and batch reads
├── contracts/         # Soroban kitewell crate
├── docs/              # Wave backlog notes
└── README.md
```

## Quick start

Requires Node.js 22.13 or later (the optional fee-bump sponsor uses `node:sqlite`).

```bash
# check tools, create backend/.env and frontend/.env from the examples
bash scripts/dev-bootstrap.sh

# install JS workspaces
npm install

# terminal 1 — API
npm run dev:backend

# terminal 2 — UI (http://localhost:5173)
npm run dev:frontend
```

To also build the Wasm, create a funded Testnet identity, deploy the registry,
run `init(admin)` and write `KITEWELL_CONTRACT_ID` into `backend/.env`:

```bash
bash scripts/dev-bootstrap.sh --deploy
```

The script is idempotent: a second run reports what already exists. Use
`--dry-run` to see the actions without changes. It supports bash on Linux,
macOS and Windows (Git Bash or WSL). The identity is stored by the Stellar CLI
outside the repository, and local `.env` files are gitignored.

Manual fallback: copy `backend/.env.example` to `backend/.env` and
`frontend/.env.example` to `frontend/.env`, then run `npm install` and the two
dev commands above (add the optional deploy steps from
[contracts/README.md](./contracts/README.md)).

Freighter must be on **Testnet**.

## Run with Docker

Build from the repository root, because the backend is an npm workspace and
needs the root lockfile:

```bash
cp backend/.env.example backend/.env   # first time only
docker build -f backend/Dockerfile -t kitewell-backend .
docker run --rm -p 8787:8787 --env-file backend/.env kitewell-backend
curl http://localhost:8787/health
```

Or with Compose (health check, restart policy and a volume for the store):

```bash
docker compose up --build
```

The image is multi-stage, pins the base image by digest, installs production
dependencies with `npm ci --omit=dev -w backend --ignore-scripts`, copies only
`backend/src` and the production dependencies, runs as the non-root `node`
user, and works with a read-only filesystem. The only writable path is `/data`
(`STORE_PATH=/data/kitewell-store.json` by default in the image; use
`STORE_DRIVER=memory` for ephemeral runs). `SIGTERM` triggers a graceful
shutdown and exit code `0`. Logs use UTC regardless of host locale. CI builds
the image, waits for `/health`, checks `/api/network`, verifies the non-root
user and health check, and asserts a clean exit on stop.

## Backend configuration

The backend (`backend/`) is configured through one validated schema
(`backend/src/config.js`, `loadConfig`). Every variable is listed below with its
default and whether it is required. Empty and whitespace-only values count as
unset. Invalid numbers, URLs, network names, booleans or contract IDs stop
startup with one message that lists every problem. Print the effective values
with secrets redacted with `node backend/src/index.js --print-config`.

| Variable | Default | Required | Description |
|----------|---------|----------|-------------|
| `PORT` | `8787` | No | HTTP port the API listens on |
| `NETWORK` | `TESTNET` | No | Stellar network: TESTNET or FUTURENET |
| `HORIZON_URL` | `(NETWORK preset)` | No | Horizon API base URL override |
| `FRIENDBOT_URL` | `(NETWORK preset)` | No | Friendbot funding endpoint override |
| `EXPLORER_BASE` | `(NETWORK preset)` | No | Block explorer base for deep links |
| `SOROBAN_RPC_URL` | `(NETWORK preset)` | No | Soroban RPC URL override |
| `RATE_LIMIT_WINDOW_MS` | `60000` | No | Time for an empty rate-limit bucket to refill |
| `RATE_LIMIT_MAX` | `(unset)` | No | One budget for every route group not set individually |
| `RATE_LIMIT_CHEAP_MAX` | `120` | No | Requests per client per window for cheap reads; `0` disables the group |
| `RATE_LIMIT_UPSTREAM_MAX` | `60` | No | Requests per client per window for Horizon and RPC reads; `0` disables the group |
| `RATE_LIMIT_STREAMS_MAX` | `20` | No | Stream opens per client per window; `0` disables the group |
| `RATE_LIMIT_WRITES_MAX` | `20` | No | Sponsor writes per client per window; `0` disables the group |
| `RATE_LIMIT_IPV6_PREFIX` | `64` | No | Leading bits that identify an IPv6 client |
| `RATE_LIMIT_MAX_ENTRIES` | `10000` | No | Rate-limit buckets kept in memory |
| `RATE_LIMIT_SUBJECT_GROUPS` | `(unset)` | No | Groups that count a signed-in caller by identity |
| `TRUST_PROXY` | `(unset)` | No | Trusted reverse proxies: a hop count, or a list of addresses or CIDR ranges |
| `KITEWELL_CONTRACT_ID_TESTNET` | `(unset)` | No | Kitewell contract id on Testnet |
| `KITEWELL_CONTRACT_ID_FUTURENET` | `(unset)` | No | Kitewell contract id on Futurenet |
| `KITEWELL_CONTRACT_ID` | `(unset)` | No | Contract id for `NETWORK`, used when that network's own variable is unset |
| `STORE_DRIVER` | `file` | No | Persistence driver: `file` (durable JSON snapshot) or `memory` (ephemeral) |
| `STORE_PATH` | `./data/kitewell-store.json` | No | File path used when `STORE_DRIVER=file` |
| `INDEXER_DISABLED` | `0` | No | Set to `1` to skip the background registry indexer |
| `INDEXER_START_LEDGER` | `(latest ledger)` | No | First ledger for the indexer on a fresh store |
| `INDEXER_INTERVAL_MS` | `5000` | No | Delay between indexer polls |
| `INDEXER_PAGE_LIMIT` | `100` | No | Events requested per indexer page |
| `SPONSOR_SEED` | `(unset)` | No | Optional fee-bump sponsor signing seed; never commit it |
| `SPONSOR_DB_PATH` | `(in-memory)` | No | Durable SQLite path for the sponsor quota/audit ledger |
| `SPONSOR_CLASSIC_OPERATIONS` | `payment,changeTrust,manageData,bumpSequence` | No | Classic operation types the sponsor allows |
| `SPONSOR_MAX_OPERATIONS` | `2` | No | Maximum operations in one sponsored transaction |
| `SPONSOR_MAX_INNER_FEE` | `100000` | No | Maximum inner fee in stroops |
| `SPONSOR_MAX_RESOURCE_FEE` | `50000` | No | Maximum Soroban resource fee in stroops |
| `SPONSOR_MAX_DURATION_SECONDS` | `120` | No | Maximum inner transaction time bound |
| `SPONSOR_MAX_OUTER_FEE` | `200000` | No | Maximum outer fee-bump fee in stroops |
| `SPONSOR_LOW_BALANCE_STROOPS` | `10000000` | No | Sponsor balance below which readiness reports low balance |
| `SPONSOR_PERIOD_MS` | `86400000` | No | Quota window length |
| `SPONSOR_SUBJECT_COUNT` | `5` | No | Sponsored transactions allowed per subject per period |
| `SPONSOR_SUBJECT_STROOPS` | `500000` | No | Sponsored stroops allowed per subject per period |
| `SPONSOR_GLOBAL_COUNT` | `100` | No | Sponsored transactions allowed globally per period |
| `SPONSOR_GLOBAL_STROOPS` | `10000000` | No | Sponsored stroops allowed globally per period |
| `AUTH_ENABLED` | `(unset)` | No | Set to `true` to require SEP-10 auth secrets, or `false` to disable authentication |
| `AUTH_SERVER_SEED` | `(unset)` | No | Server signing seed for SEP-10 challenges; never commit it |
| `AUTH_TOKEN_SECRET` | `(unset)` | No | HMAC secret for issued bearer tokens, at least 32 characters; never commit it |
| `AUTH_HOME_DOMAIN` | `kitewell.local` | No | Home domain named in SEP-10 challenges |
| `AUTH_CHALLENGE_TTL_SEC` | `300` | No | Seconds a SEP-10 challenge stays valid |
| `AUTH_TOKEN_TTL_SEC` | `900` | No | Seconds an issued bearer token stays valid |
| `AUDIT_OPERATORS` | `(unset)` | No | Comma-separated accounts allowed to read the audit log |
| `AUDIT_RETENTION` | `10000` | No | Audit entries kept before pruning |

## Frontend configuration

The frontend reads `VITE_API_BASE` once (`frontend/src/config.js`). A dev build
falls back to `http://localhost:8787` (the Vite proxy forwards `/api` and
`/health`). A production build without `VITE_API_BASE` disables backend
features explicitly instead of calling localhost.

| Variable | Default | Required | Description |
|----------|---------|----------|-------------|
| `VITE_API_BASE` | `(unset in production)` | No | Backend API base URL used by the frontend |
| `VITE_CSP_PRESET_HOSTS_ONLY` | `false` | No | Build with `connect-src` limited to the backend and preset hosts |
| `VITE_WALLETCONNECT_PROJECT_ID` | `(unset)` | No | WalletConnect Cloud project id; without it the WalletConnect option is disabled |
| `VITE_PASSKEY_ACCOUNT_WASM_HASH` | `(unset)` | No | Testnet wasm hash of `contracts/passkey_account`; the built-in hash is used when unset |

The backend opens the configured store at startup, applies numbered schema
migrations in a transaction, and refuses to start when the on-disk version is
newer than the code. The first migration writes only metadata; later features
add their own tables. `backend/data/` is gitignored.

Rate limiting is per client and route group, and in memory; see [Rate limiting](docs/api.md#rate-limiting). Behind a reverse proxy, set `TRUST_PROXY`, or every visitor shares the proxy's budget. Every request emits one structured JSON log line with `method`, `path`, `status`, and `ms`.

Every response has `X-Content-Type-Options`, `Referrer-Policy`, `Cross-Origin-Resource-Policy` and a `Content-Security-Policy` that lets a browser load nothing from it. Account, payment and builder answers also have `Cache-Control: no-store`.

## Wallets

The Wallet tab offers Freighter, Albedo, xBull, LOBSTR, WalletConnect and Ledger. Each sits behind the signer adapter (`frontend/src/walletAdapter.js`), and every adapter except Freighter's is downloaded only when picked.

| Wallet | Sign transactions | Sign Soroban auth entries | Sign messages | Reports network | Reports account switches |
|---|---|---|---|---|---|
| Freighter | yes | yes | yes | yes | yes |
| Albedo | yes | no | yes | no | no |
| xBull | yes | no | yes | no | no |
| LOBSTR | yes | no | yes | no | no |
| WalletConnect | yes | no | no | yes (session chain) | no |
| Ledger | yes | yes | no | no | no |

The table describes the wallets. No screen in the Lab calls `signAuthEntry` or `signMessage` yet.

A wallet that does not report its network will not sign until you confirm the passphrase it is signing for. A returned signature that was made for another network is refused.

**Ledger** works over WebHID, so it needs Chrome, Edge or another Chromium browser, and the Stellar app 5.2.0 or later on the device. Choosing it lists the first five accounts on `44'/148'/i'` with their balances, or takes another index. While the device waits, the Lab shows the operations to compare with its screen. The Lab never asks the device to sign a bare hash, so a transaction too large for the device to display is refused.

WalletConnect needs `VITE_WALLETCONNECT_PROJECT_ID` at build time; without it the option is disabled.

The adapters call each wallet's own SDK and do not use `@creit.tech/stellar-wallets-kit`, which would bring its own UI and a second major version of `@stellar/stellar-sdk`.

## Content security policy

`npm run build -w frontend` adds a `Content-Security-Policy` meta tag to the page (`frontend/csp.js`), because the static host cannot send headers. Scripts, styles and fonts come only from the site itself. The dev server has no policy, since hot reload needs inline scripts.

`connect-src` lists the backend (`VITE_API_BASE`) and the preset Horizon, Soroban RPC and Friendbot URLs. It also allows any other `https:` host: custom networks, federation addresses and `stellar.toml` lookups use hosts that are not known at build time. Build with `VITE_CSP_PRESET_HOSTS_ONLY=true` to drop that allowance and those features. A custom network on plain `http:` is not supported either way. A build with a WalletConnect project id also allows the WalletConnect relay (`wss://relay.walletconnect.com` and `.org`).

A meta tag cannot set `frame-ancestors`. To stop other sites from framing the page, the host has to send that header.

The policy also allows `manifest-src 'self'` and `worker-src 'self'`; without them `default-src 'none'` would block the manifest and the service worker below.

## Install and offline use

A production build (`npm run build -w frontend`) is an installable web app: it ships `manifest.webmanifest` and a service worker (`frontend/pwa.js` writes `sw.js` after the bundle, from `frontend/pwa/sw.js`). The worker keeps the app shell, scripts, styles and fonts of one release in a cache of its own, so a reload offline shows the Lab instead of a blank page. It answers only those files and page navigations; Horizon, RPC and API requests never go through it and are never cached. The dev server registers no worker.

- A new release installs in the background and waits. The page asks, and only "Update now" applies it and reloads, so a half-completed flow is never interrupted.
- Offline, the header says so, the last balances saved for the current network (and the connected account) are shown read-only with their age, and every tab that builds, signs or submits is disabled with the reason. Decode and Muxed need no network and stay usable.
- Back online, the Lab refreshes once and reconciles pending submissions before it re-enables actions.
- The saved balances live in the browser store (`accountSnapshot`, the five most recent accounts, public data only). They appear under Browser storage, can be exported, and can be cleared there.

## Demo

The frontend is deployed at https://kitewell.vercel.app or https://kitewell.github.io/kitewell/

### Contracts

```bash
rustup target add wasm32v1-none
cargo test --manifest-path contracts/Cargo.toml --workspace --locked
npm run build:contracts
```

Deploy steps: [contracts/README.md](./contracts/README.md). After deploy, set `KITEWELL_CONTRACT_ID_TESTNET` (or `_FUTURENET`) for the backend. An invalid id stops the server at startup and names the variable.

When the backend has no id for the selected network, the **Lab** tab can also deploy the existing `contracts/kitewell` Wasm directly on Testnet: choose the locally built `kitewell.wasm`, sign upload → create (constructor admin = connected account), then copy the new id. The browser stores the id, the create transaction hash and its ledger for that network's passphrase, so it survives a reload and is never used on another network. Another deploy asks for confirmation and keeps earlier ids listed.

The Lab uses one id everywhere: the newest one deployed from this browser, or the backend's when there is none. It shows both and marks the active one. **Remove** forgets a stored id and returns to the backend's. A custom network has no backend id. Stored ids also work while the backend is offline. The panel never writes backend env vars.

### Tests (JS)

```bash
npm test
```

Vitest suite in `frontend/src/stellar.test.js` covers the stellar helpers (explorer URLs, asset/path parsing, Friendbot funding, balance/payment mapping, backend → Horizon fallback) with mocked Horizon SDK and API calls — CI-friendly, no Freighter wallet or network access required. `frontend/src/path-payment.test.js` covers amount normalization and path-payment operation building. `frontend/src/freighter.test.js` covers the Lab-tab Soroban registry reads and `register` invoke. `frontend/src/txInspector.test.js` covers decoding a payment envelope, a truncated XDR, the wrong-network passphrase error, and fee-bump inner transactions. `frontend/src/fee-setting.test.js` covers fee validation, persistence, and the per-operation fee used by payments, trustlines, and path payments; `frontend/src/fee-stats.test.js` covers the Horizon `/fee_stats` mapping.

### Dependency policy

GitHub Actions are pinned to reviewed commit SHAs. Rust uses the version in
[`rust-toolchain.toml`](./rust-toolchain.toml), and Dependabot groups weekly
updates for npm, Cargo, and workflow actions. The scheduled dependency-security
workflow runs npm and RustSec advisory checks and verifies npm/Cargo licenses.
The root npm lockfile is the workspace lock; its audit covers root, frontend,
and backend packages together.
Temporary advisory exceptions require a reason and expiry in
[`security/advisory-allowlist.json`](./security/advisory-allowlist.json);
expired or unused entries fail CI. A workflow download must verify its checksum
in the same step.

After reviewing an advisory, add its package, advisory id, reason, and expiry to
the allowlist, then run the policy fixtures:

```bash
node --test scripts/check-advisories.test.mjs
bash scripts/check-workflow-downloads.test.sh
```

Cargo licenses are configured in [`contracts/deny.toml`](./contracts/deny.toml);
npm's approved SPDX identifiers are listed in
[`security/license-policy.json`](./security/license-policy.json).

## Screenshots

The Testnet lab UI, using the existing assets in [`screenshots/`](./screenshots):

### Home screen (tab navigation, including the Lab)
![Home screen](./screenshots/01-home.png)

### Wallet connected via Freighter
![Wallet connected](./screenshots/01-wallet-connected.png)

### Send a payment (optional memo)
![Send payment form](./screenshots/04-send-form.png)

### Transaction history with explorer links
![Transaction history](./screenshots/05-transaction-history.png)

## Features

- Freighter connect / disconnect (`setAllowed`, `getAddress`, `signTransaction`)
- Friendbot funding (Testnet only)
- Source-funded account creation with live source-reserve and fee checks
- Testnet / Futurenet network toggle (persisted in `localStorage`)
- Balances + `changeTrust` (open a trustline or remove an empty one), with a
  minimum-balance calculator and pre-sign reserve check
- XLM + credit-asset payments (asset picked from balances) + history
- Path payments (`pathPaymentStrictSend` / `pathPaymentStrictReceive`)
- Network fee selector: reads Horizon fee stats (mode / p10 / p99), accepts a custom
  stroop fee, and applies the saved choice per operation to the next payment,
  trustline, or path payment
- Read-only XDR inspector: paste a base64 transaction envelope to review its source, fee,
  sequence, memo, time bounds, and operations before signing (fee-bump aware). Nothing is
  submitted.
- Backend-backed account/payment reads (Horizon fallback)
- Latest-ledger header with sequence, UTC close time, base fee, and base reserve
- Lab panel for API + contract status
- Lab tab Soroban registry: Freighter-signed `register(caller, name)` check-in + `lab_name` / `builder_count` / `get_builder` reads
- Lab tab deploy: install the built `kitewell.wasm`, run `init(connected account)`, and use the new id for the session
- Contract data tab: inspect instance storage and entered persistent/temporary keys, query contract events by ledger range and topic pattern, page with the RPC cursor, and export JSON
- Commit-reveal tab: locally hash UTF-8 salt/value bytes for `byte32_commit_reveal`, download a recovery backup, submit commit/reveal calls through Freighter, and inspect the connected account's slot status
- Portfolio tab: save, label, reorder, and remove up to 20 public account addresses per network; refresh balances in a batch and view combined per-asset totals. Watch lists are included in Browser storage JSON export/import.
- Full export tab: stream selected account operations over an inclusive UTC date range to CSV or JSON Lines, with progress, cancel/resume cursor, fees, and memo fields. Chunked file writing requires a browser with the File System Access API.

Send supports optional text memos up to 28 UTF-8 bytes, uint64 ID memos, and 32-byte hash memos.
The reserve calculator and transaction checks use the base reserve reported by the latest
Horizon ledger; if that ledger cannot be loaded, reserve-dependent signing is disabled.

### Path payments (Testnet)

The **Path** tab builds a path payment, signs it in Freighter, and submits it to Horizon Testnet.
Pick **strict send** (fix the amount sent, set a minimum received) or **strict receive** (fix the
amount received, set a maximum to send). The send asset and destination asset can each be native
XLM or a credit asset (code + issuer). An optional intermediate path lets you pin the hops
(`CODE:ISSUER, XLM`); leave it empty to route through the direct order book.

Testnet limitations:

- **Testnet only** — no Mainnet assets or real funds are involved.
- **Liquidity is thin.** Paths depend on Testnet order books, so submissions often fail with
  `op_too_few_offers`, `op_no_path`, or `op_under_dest_min`. Try a direct XLM ⇄ asset route or
  raise/lower your bound.
- **Trustlines required.** The sender must hold the send asset and the destination account must
  already trust the destination asset, otherwise Horizon returns `op_no_trust` / `op_no_issuer`.
- **Slippage is only as good as your bound.** Strict send guarantees `destMin`; strict receive
  guarantees `sendMax`. There is no automatic slippage protection beyond those values.
- **No path finding UI.** Kitewell does not call Horizon's `strictSendPaths` / `strictReceivePaths`
  yet; you supply the assets and any intermediate hops yourself.

Successful submissions show a hash plus a StellarExpert transaction link.

## Drips Wave application tip

In the maintainer apply flow, present Kitewell as a **full-stack Stellar lab**:

1. **Frontend** — wallet UX and Freighter integration  
2. **Backend** — Horizon aggregation API for the lab  
3. **Smart contract** — Soroban builder check-in registry  

Point reviewers at this README, `contracts/`, `backend/src/index.js`, and open issues labeled `stellar-wave`.

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) and [docs/wave-backlog.md](./docs/wave-backlog.md).

## License

MIT — [LICENSE](./LICENSE).

## Network

The header selector switches between **Testnet** (default) and **Futurenet**; the choice is
persisted in `localStorage`. The Horizon URL, network passphrase, explorer base and Friendbot URL
all live in `frontend/src/network.js`, so a switch updates transaction signing and submission in
one place.

- Friendbot is Testnet-only and is disabled on Futurenet.
- The Kitewell backend is configured for Testnet, so account/payment reads go straight to Horizon
  when another network is selected.
- Latest-ledger values come from the selected network's Horizon endpoint, refresh while the page
  is visible, and retain the last successful values with a warning when a refresh fails.
- No Mainnet funds are ever used.
