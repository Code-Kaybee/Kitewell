# Kitewell Backend API

Base URL: `http://localhost:8787` (default).

## Parameter validation

Every route's path and query parameters are validated by one declarative layer
(`backend/src/routeValidation.js`, `ROUTE_SCHEMAS`). The route table is plain
data and can be read by a spec or documentation generator.

- Address, pagination, network and cursor rules reuse `addressValidate.js`,
  `paginationParams.js` and `networkConfig.js`.
- Invalid input returns `400` with the shared error shape:
  `{ "error": { "code": "invalid_limit", "message": "..." } }`.
- Unknown query parameters are **rejected** with `code: "unknown_query"` on
  every route. They are never ignored silently.
- `limit` must be a whole number inside the route's bounds; negative,
  fractional, non-numeric and oversized values are rejected.
- `cursor` is trimmed, limited to 256 characters and checked for allowed
  characters before it reaches Horizon.
- Validation failures never call Horizon or Soroban RPC.

`GET /api/payments/:address` accepts `limit` 1–50 (default 15) and a cursor
matching `[A-Za-z0-9._-]+`. `GET /api/registry/builders` accepts `start`
0–4294967295 (default 0) and `limit` 1–50 (default 10).
`GET /api/registry/events` accepts `limit` 1–200 (default 50), a cursor,
`kind` (1–64 characters) and an Ed25519 `address`. The stream route accepts
`types` as a comma-separated list of `payments` and/or `effects`, a numeric
Horizon `cursor` (`123` or `123-0`) and `network`.

## Fee-bump sponsorship

The optional sponsor is enabled only with `SPONSOR_SEED` and a valid `KITEWELL_CONTRACT_ID`. The server requires Node.js 22.13+ for its SQLite decision ledger. At startup it checks that Horizon reports the configured network passphrase and that its funded sponsor account can be read. The seed is never returned or logged. See `backend/.env.example` for policy ceilings and quota settings.

1. `GET /api/sponsor/challenge/:subject` returns `{ id, xdr }`. The connected wallet signs this short-lived, non-submittable challenge envelope with the selected network passphrase.
2. `POST /api/sponsor/session` with `{ "id": "…", "xdr": "signed challenge XDR" }` returns a 15-minute bearer token bound to that wallet address. A challenge is single-use.
3. `POST /api/sponsor/fee-bump` with header `Authorization: Bearer <token>` and JSON `{ "innerXdr": "fully signed inner envelope", "network": "TESTNET", "submit": true }` returns `{ "requestId": "…", "xdr": "signed fee-bump envelope", "hash": "…", "fee": "stroops", "submitted": true }`. Contract invokes are submitted through Soroban RPC and return `pending: true` until ledger confirmation; classic operations use Horizon submission. With `submit: false`, the client receives the signed outer envelope for its own submission.

Each refusal includes `{ "error": "plain-language reason", "rule": "policy rule", "requestId": "…" }`. The service checks the inner source and signature against the session, current account sequence and signer threshold, operation allowlist, sponsor isolation, fees, short time bounds, live balance and atomic per-account/global count and stroop quotas before signing. Default classic operations are `payment`, `changeTrust`, `manageData` and `bumpSequence`; a Soroban invoke is limited to `register` on `KITEWELL_CONTRACT_ID` with the caller equal to the session account. Account merge and reserve sponsorship are unavailable. Rejected or expired reservations are released; applied submissions count against quota. A request and its policy decision are recorded durably by id and inner hash. A signed-only envelope holds quota until expiry and Horizon reconciliation.

`GET /api/sponsor/readiness` reports the public sponsor address, native balance in stroops and low-balance threshold, or a `503` reason. Existing `/health` remains a liveness check. The sponsor routes also use the API's per-IP rate limit. Sessions are in memory and end on server restart; the quota/audit ledger is durable. A deployment with multiple instances must share one local SQLite volume and use sticky routing for sessions.

The Lab can request sponsorship for a signed inner envelope or for a prepared `register` invoke. A refusal leaves the self-pay route available. Sponsor signatures pay fees only; the user's wallet must still sign the inner transaction.

---

## Multisig proposal inbox

Multisig proposal routes require a short-lived bearer session authenticated by a
wallet-signed challenge. The account address in the challenge request is only a
claim; the session is issued only after the signature verifies for that
account, challenge hash, and selected network. Sessions last 15 minutes and are
kept in memory.

1. `POST /api/multisig/auth/challenge` with
   `{ "account": "G…", "network": "TESTNET" }` returns `{ "id", "network",
   "xdr" }`. Sign the challenge XDR with the account's wallet.
2. `POST /api/multisig/auth/session` with `{ "id": "…", "xdr": "signed
   challenge XDR" }` returns `{ "token", "account", "network", "expiresAt" }`.
3. Send `Authorization: Bearer <token>` to the proposal routes. The token
   determines the caller and network; caller identity is never accepted from
   proposal request fields.

| Method and route | Description |
|-----------------|-------------|
| `POST /api/multisig/proposals` | Create a proposal from `{ "xdr": "transaction envelope XDR", "description": "…" }`. The authenticated account must be a current signer on the transaction source or an operation source. |
| `GET /api/multisig/proposals` | List proposals on the authenticated network where the current signer set includes the caller. |
| `GET /api/multisig/proposals/:id` | Read a proposal when the caller remains a signer. |
| `DELETE /api/multisig/proposals/:id` | Delete a proposal created by the authenticated caller. |
| `POST /api/multisig/proposals/:id/signatures` | Merge signatures from `{ "xdr": "signed envelope" }` or `{ "signature": { "hint": "8 hex characters", "signature": "base64" } }`. Signatures are checked against the proposal hash and current signer set. |
| `POST /api/multisig/proposals/:id/submit` | Submit a ready proposal. Repeated requests return its existing state rather than submitting a second time. |

Proposal responses include the unsigned/current envelope XDR, deadline,
collected and required signer weight, threshold level, signatures, and state:
`collecting`, `ready`, `submitted`, `applied`, `failed`, or `expired`.
Signer sets and thresholds are loaded from Horizon for every listing and before
submission. Proposals expire at their inner transaction time bound (or after
seven days when no bound is present). Expired rows are pruned on a schedule;
the store is capped at 1,000 total proposals and 50 per source account, with
deterministic oldest-first eviction and seven-day terminal-state retention.

When the backend is unavailable, the frontend's paste-XDR co-signing flow
remains available.

---

## GET /api/registry/events

Indexed Kitewell contract events in ledger order.

Query: `cursor`, `limit`, `kind`, `address`.

**Success — 200**

```json
{
  "records": [],
  "nextCursor": null
}
```

---

## Rate limiting

Every `/api` route is limited per client by a token bucket: it holds the group's
budget and refills evenly over `RATE_LIMIT_WINDOW_MS`. `/health` is not limited.

| Group | Routes | Default per minute |
|-------|--------|--------------------|
| `upstream` | `/api/network`, `/api/registry`, `/api/account`, `/api/payments` | 60 |
| `streams` | `/api/stream` | 20 |
| `writes` | anything that is not `GET`, `HEAD` or `OPTIONS` | 20 |
| `cheap` | everything else | 120 |

- `RateLimit-Limit`: the group's budget.
- `RateLimit-Remaining`: requests that can be made right now.
- `RateLimit-Reset`: seconds until the bucket is full again.
- `Retry-After`: seconds until the next request is allowed, on a `429` only.

A `429` body is `{ "error": "Too many requests", "retryAfterMs": 1000 }`. A group
with a budget of `0` answers `403` with `{ "error": "This route is disabled" }`.

Clients are told apart by address. IPv6 clients are grouped by prefix.
`X-Forwarded-For` counts only when `TRUST_PROXY` names the proxy that sent it.

---

## GET /health

Liveness check.

**Success — 200**

```json
{
  "ok": true,
  "service": "kitewell-backend",
  "network": "TESTNET",
  "horizon": "https://horizon-testnet.stellar.org"
}
```

---

## GET /api/network

Returns network configuration and contract status.

`?network=TESTNET|FUTURENET` or the `x-kitewell-network` header selects the
network. Without either, the response describes the server's own `NETWORK`. An
unsupported value is a 400.

**Success — 200**

```json
{
  "network": "TESTNET",
  "horizonUrl": "https://horizon-testnet.stellar.org",
  "friendbotUrl": "https://friendbot.stellar.org",
  "explorerBase": "https://stellar.expert/explorer/testnet",
  "sorobanRpcUrl": "https://soroban-testnet.stellar.org",
  "passphrase": "Test SDF Network ; September 2015",
  "contract": {
    "kitewell": null,
    "status": "not_deployed",
    "wasmHash": null
  }
}
```

`contract.kitewell` comes from `KITEWELL_CONTRACT_ID_TESTNET` or
`KITEWELL_CONTRACT_ID_FUTURENET`. `KITEWELL_CONTRACT_ID` sets it for the
server's `NETWORK` only, and the variable that names the network wins when both
are set. `contract.wasmHash` is the hex hash of the installed Wasm, or `null`
when it could not be read.

When an id is set, the backend checks its instance ledger key
on that network. `contract.status` is `"configured"` for a live
instance, `"not_found"` if that contract is absent, or `"archived"` if a
simulation reports that the instance must be restored. It is `"not_deployed"`
when the id is unset. An RPC outage leaves the status at `"configured"` and
does not fail the network configuration response.

Every other field is derived from `NETWORK` — see [Network configuration](#network-configuration). The same endpoint with `NETWORK=FUTURENET`:

```json
{
  "network": "FUTURENET",
  "horizonUrl": "https://horizon-futurenet.stellar.org",
  "friendbotUrl": null,
  "explorerBase": "https://stellar.expert/explorer/futurenet",
  "sorobanRpcUrl": "https://rpc-futurenet.stellar.org",
  "passphrase": "Test SDF Future Network ; October 2022",
  "contract": {
    "kitewell": null,
    "status": "not_deployed"
  }
}
```

`friendbotUrl` is `null` on Futurenet, which has no Friendbot. Set `FRIENDBOT_URL` on that network to expose one.

---

## Network configuration

`NETWORK` selects a preset; the passphrase and every URL follow it, so `/health` and `/api/network` can never report a passphrase that belongs to a different network than the URLs they return.

| `NETWORK` | `passphrase` | `horizonUrl` | `friendbotUrl` | `explorerBase` | `sorobanRpcUrl` |
|-----------|--------------|--------------|----------------|----------------|-----------------|
| `TESTNET` (default) | Test SDF Network ; September 2015 | `https://horizon-testnet.stellar.org` | `https://friendbot.stellar.org` | `https://stellar.expert/explorer/testnet` | `https://soroban-testnet.stellar.org` |
| `FUTURENET` | Test SDF Future Network ; October 2022 | `https://horizon-futurenet.stellar.org` | `null` | `https://stellar.expert/explorer/futurenet` | `https://rpc-futurenet.stellar.org` |

- `NETWORK` is case-insensitive, and blank or unset means `TESTNET`.
- An unsupported value aborts startup rather than silently serving Testnet:

  ```text
  Kitewell backend cannot start: Unsupported NETWORK "MAINNET". Supported networks: TESTNET, FUTURENET.
  ```

- `HORIZON_URL`, `FRIENDBOT_URL`, `EXPLORER_BASE`, and `SOROBAN_RPC_URL` each override the selected network's default. Blank values are ignored, so an empty variable cannot blank out a URL.
- Resolution lives in `backend/src/networkConfig.js` (`resolveNetwork(env)`); see `backend/.env.example` for the variables.

---

## Selecting a network

Account, payment, and registry routes read from the network the caller selects,
so the frontend can follow the
Testnet / Futurenet switch without a second backend process.

Send either the `network` query parameter or the `x-kitewell-network` header:

```
GET /api/account/GABC…?network=FUTURENET
GET /api/payments/GABC…
X-Kitewell-Network: FUTURENET
```

| Value | Horizon used |
|-------|--------------|
| `TESTNET` | Testnet Horizon (`https://horizon-testnet.stellar.org` by default) |
| `FUTURENET` | Futurenet Horizon (`https://horizon-futurenet.stellar.org` by default) |
| omitted / blank | `TESTNET` (the default) |
| anything else | `400` with `{ "error": "Unsupported network \"…\"…" }` |

The value is case-insensitive and trimmed. The query parameter wins when both
are sent. Explorer URLs in the response follow the selected network.

`HORIZON_URL` / `EXPLORER_BASE` overrides apply to the server's own `NETWORK`;
`SOROBAN_RPC_URL` follows the same rule for registry reads. Every other network
uses its preset URLs. Friendbot stays Testnet-only. The configured contract id
is checked on the requested network; an id deployed only on Testnet will not
serve Futurenet registry data.

---

## GET /api/registry

Reads the configured contract's `lab_name`, `builder_count`, `paused`,
`get_admin`, and `get_pending_admin` methods through Soroban RPC. `ledger` is
the highest ledger reported by those independent simulations (or the latest
ledger when a transport does not include ledger numbers). Values are not an
atomic snapshot.

```json
{
  "contractId": "C…",
  "labName": "Kitewell",
  "builderCount": 2,
  "paused": false,
  "admin": "G…",
  "pendingAdmin": null,
  "ledger": 123456
}
```

## GET /api/registry/builders?start=&limit=

Pages through `list_builders`, then reads each address's nickname using
`get_builder`. `start` defaults to `0`; `limit` defaults to `10` and must be
between `1` and the contract cap of `50`. `nextStart` is `null` after the last
page. Both query values must be nonnegative whole numbers, and `start` must fit
the contract's u32 range.

```json
{
  "start": 0,
  "limit": 10,
  "rows": [{ "address": "G…", "name": "Alice" }],
  "nextStart": null
}
```

## GET /api/registry/builders/:address

Returns `{ "address": "G…", "name": "Alice" }` for a registered builder.
A valid, unregistered address gets `404` with
`{ "error": "Builder not found" }`. An invalid Ed25519 address gets `400`.

All three registry routes accept `?network=TESTNET|FUTURENET` or the
`x-kitewell-network` header; the query value wins. They return `503` with
`{ "error": "Kitewell contract is not configured" }` when the id is unset,
and `502` with `{ "error": "Soroban RPC request failed" }` for an RPC
failure. A simulation that reports archived storage returns `502` with
`{ "error": "Contract or registry entry is archived" }`. These responses
can be retried after RPC recovery or contract restoration. A contract id that
is absent on the selected network returns `404` with
`{ "error": "Contract not found on selected network" }`.

---

## GET /api/account/:address

Loads an account from the selected network's Horizon and returns balances.

**Path params**

| Param | Description |
|-------|-------------|
| `address` | Stellar public key (Ed25519) |

**Query params**

| Param | Default | Description |
|-------|---------|-------------|
| `network` | `TESTNET` | `TESTNET` or `FUTURENET` (see [Selecting a network](#selecting-a-network)) |

**Success — 200**

```json
{
  "id": "GABC…",
  "sequence": "123456789",
  "subentryCount": 0,
  "thresholds": { "low": 0, "med": 0, "high": 0 },
  "balances": [
    {
      "key": "native",
      "code": "XLM",
      "issuer": null,
      "balance": "100.0000000",
      "limit": null,
      "isNative": true
    }
  ],
  "explorerUrl": "https://stellar.expert/explorer/testnet/account/GABC…"
}
```

**Errors**

| Status | Body | When |
|--------|------|------|
| 400 | `{ "error": { "code": "invalid_address", "message": "Invalid Stellar public key" } }` | Bad address format |
| 400 | `{ "error": { "code": "unsupported_network", "message": "Unsupported network \"…\". Supported networks: TESTNET, FUTURENET." } }` | Unknown `network` |
| 404 | `{ "error": "Account not found on Testnet. Fund with Friendbot first." }` | Account doesn't exist on the selected network |
| 502 | `{ "error": "Horizon request failed", "detail": "…" }` | Horizon unreachable |

---

## GET /api/account/:address/balance-history

Reconstructs one asset's balance over a time window by walking the account's
effects backwards from the current balance. Transaction fees paid by the
account are folded into the native (XLM) series. Amounts use exact decimal
(BigInt stroop) arithmetic; no floating point is used for changes.

**Path params**

| Param | Description |
|-------|-------------|
| `address` | Stellar public key (Ed25519) |

**Query params**

| Param | Default | Description |
|-------|---------|-------------|
| `asset` | `native` | `native`, `XLM`, `CODE:ISSUER`, or `pool:<liquidity_pool_id>` |
| `from` | `to - 7 days` (`to - 24 hours` for `hour`) | ISO 8601 time or epoch milliseconds |
| `to` | now | ISO 8601 time or epoch milliseconds |
| `interval` | `day` | `day` or `hour` |
| `events` | `false` | `true`, `1`, `yes` or `on` adds exact change events in the window (`includeEvents` and `include_events` are also accepted) |
| `network` | `TESTNET` | `TESTNET` or `FUTURENET` (see [Selecting a network](#selecting-a-network)) |

**Success — 200**

```json
{
  "address": "GABC…",
  "asset": "USDC:GISSUER",
  "assetCode": "USDC",
  "assetIssuer": "GISSUER",
  "isNative": false,
  "isPoolShare": false,
  "poolId": null,
  "interval": "day",
  "from": "2026-01-01T00:00:00Z",
  "to": "2026-01-08T00:00:00Z",
  "currentBalance": "15.0000000",
  "currentLedger": 123456,
  "points": [
    { "ledger": 123450, "closedAt": "2026-01-01T00:00:00Z", "balance": "10.0000000" },
    { "ledger": 123456, "closedAt": "2026-01-08T00:00:00Z", "balance": "15.0000000" }
  ],
  "series": [ /* same array as points */ ],
  "earliestTrustworthy": { "ledger": 123450, "closedAt": "2026-01-01T00:00:00Z", "balance": "10.0000000" },
  "gap": null,
  "truncated": false,
  "capped": false,
  "pagesWalked": 1,
  "transactionPagesWalked": 1,
  "maxPages": 10,
  "maxTransactionPages": 10,
  "warning": null,
  "events": [
    {
      "id": "123…",
      "type": "account_credited",
      "ledger": 123451,
      "closedAt": "2026-01-02T00:00:00Z",
      "asset": "USDC:GISSUER",
      "delta": "5.0000000",
      "balanceBefore": "10.0000000",
      "balanceAfter": "15.0000000"
    }
  ]
}
```

`events` is present only when requested. Fee changes use type `transaction_fee`.
A point whose `balance` is `null` and `break` is `true` is a real break, not a
zero: examples are a removed trustline before it is re-added, or the shaded
gap before `earliestTrustworthy`. Pool share balances are keyed by
`pool:<liquidity_pool_id>`, not by an asset code.

**Caching, paging and history gaps**

Responses are cached in memory for 60 seconds per network, account, asset,
window, interval and `events` flag. Effects and transactions are paged
backwards and reading stops once the window start is passed. A request walks
at most 10 effect pages (200 records each) and 10 transaction pages; when the
limit is reached, `truncated` and `capped` are `true`, `warning` explains the
cap, and `gap.reason` is `page_cap`. When Horizon history ends after `from`,
the earliest trustworthy point is reported and `gap` gives `{ "from", "to",
"reason" }` so the chart can shade it.

**Errors**

| Status | Body | When |
|--------|------|------|
| 400 | `{ "error": "Invalid Stellar public key" }` | Bad address format |
| 400 | `{ "error": "Invalid asset. Use native, CODE:ISSUER, or pool:<liquidity_pool_id>." }` | Bad `asset` |
| 400 | `{ "error": "Invalid interval. Use day or hour." }` | Bad `interval` |
| 400 | `{ "error": "Invalid date range. from must be before or equal to to." }` | Bad range |
| 400 | `{ "error": "Unsupported network \"…\". Supported networks: TESTNET, FUTURENET." }` | Unknown `network` |
| 404 | `{ "error": "Account not found on Testnet. Fund with Friendbot first." }` | Account doesn't exist |
| 502 | `{ "error": "Could not load balance history", "detail": "…" }` | Horizon failed |

---

## GET /api/payments/:address

Returns recent payments for an account on the selected network, newest first.

**Path params**

| Param | Description |
|-------|-------------|
| `address` | Stellar public key (Ed25519) |

**Query params**

| Param | Default | Max | Description |
|-------|---------|-----|-------------|
| `limit` | 15 | 50 | Number of payments to return |
| `cursor` | _(none)_ | — | Paging token to continue from; pass the previous response's `nextCursor` |
| `network` | `TESTNET` | — | `TESTNET` or `FUTURENET` (see [Selecting a network](#selecting-a-network)) |

**Success — 200**

```json
{
  "records": [
    {
      "id": "123…",
      "from": "GABC…",
      "to": "GDEF…",
      "amount": "10.0000000",
      "asset_type": "native",
      "asset_code": "XLM",
      "transaction_hash": "abc123…",
      "created_at": "2025-01-15T12:00:00Z",
      "explorerUrl": "https://stellar.expert/explorer/testnet/tx/abc123…"
    }
  ],
  "nextCursor": "9876543210-0"
}
```

Only records with `type === "payment"` are returned.

**Pagination**

`nextCursor` is the Horizon `paging_token` of the last **raw** record Horizon returned for this page (before non-payment records are filtered out), so nothing is skipped between pages. It is `null` when fewer than `limit` raw records came back, which means this was the last page. Request older payments by passing it straight back:

```
GET /api/payments/GABC…?limit=15&cursor=9876543210-0
```

**Errors**

| Status | Body | When |
|--------|------|------|
| 400 | `{ "error": { "code": "invalid_address", "message": "Invalid Stellar public key" } }` | Bad address format |
| 400 | `{ "error": { "code": "unsupported_network", "message": "Unsupported network \"…\". Supported networks: TESTNET, FUTURENET." } }` | Unknown `network` |
| 400 | `{ "error": { "code": "limit_out_of_range", "message": "limit must be between 1 and 50" } }` | `limit` outside 1–50 or not a whole number |
| 400 | `{ "error": { "code": "invalid_cursor", "message": "Invalid cursor" } }` | Cursor too long or has unsupported characters |
| 400 | `{ "error": "Invalid cursor" }` | Horizon rejected the `cursor` (HTTP 400) |
| 502 | `{ "error": "Could not load payments", "detail": "…" }` | Horizon unreachable |

---

## GET /api/stream/account/:address

An SSE stream of account payments and effects. `address` must be a valid Stellar
public key. `network` selects Testnet or Futurenet as on the read routes.
`types` is a comma-separated list of `payments` and/or `effects` (both by
default). A `cursor` query parameter can start a new payments stream after a
Horizon paging token. On reconnection, `Last-Event-ID` takes precedence.

Each frame has a named event:

| Event | Data |
|-------|------|
| `ready` | `{ "types": ["payments", "effects"] }` |
| `payment` | The same mapped fields as `/api/payments/:address`, including fee and memo fields |
| `effect` | The Horizon effect record |
| `reconnecting` | `{ "type": "payments" }` or `{ "type": "effects" }` while an upstream reconnects |
| `replay-error` | Resume could not be completed; the connection closes |
| `slow-consumer` | The client's send or replay queue is full; the connection closes |
| `shutdown` | The server is stopping; the connection closes |

Record frames carry an `id` containing a base64url-encoded JSON object with
the last delivered Horizon paging token for each selected type, for example
`{"payments":"123","effects":"456"}` before encoding. Pass that exact ID
as `Last-Event-ID` to resume. EventSource does this automatically. The gateway
replays from its 128-record buffer when possible and otherwise pages Horizon
from the token. It queues live records during replay to avoid gaps. A comment
heartbeat is sent every 15 seconds. Responses disable proxy buffering.

The in-process limits are 4 connections per socket peer address, 100 connections
total, 100 upstream account/type streams, and 64 KiB of queued output per
client. Forwarded IP headers do not change the peer address used for limits.
After the last subscriber leaves, an upstream closes after 5 seconds. An
upstream error triggers reconnects with backoff and a `reconnecting` message.

---

## Authentication (SEP-10)

Authentication is optional and controlled by environment variables (see
`backend/.env.example`). When it is not configured, the `/api/auth` routes
answer `503` with `{ "error": { "code": "AUTH_NOT_CONFIGURED", "message": "..." } }`.
`AUTH_SERVER_SEED`, `AUTH_TOKEN_SECRET`, `AUTH_HOME_DOMAIN`,
`AUTH_CHALLENGE_TTL_SEC` (default 300) and `AUTH_TOKEN_TTL_SEC` (default 900)
configure the service. Secrets are covered by the log redaction list.

### `GET /api/auth?account=G…&network=TESTNET`

Returns a SEP-10 challenge transaction for the requested network
(`TESTNET|FUTURENET`, default `TESTNET`).

```json
{
  "challenge": "AAAAAgAAA…",
  "network": "TESTNET",
  "passphrase": "Test SDF Network ; September 2015",
  "serverAccount": "GSERVER…",
  "homeDomain": "kitewell.local",
  "expiresAt": "2026-12-25T12:30:00.000Z"
}
```

The transaction has sequence `0`, is sourced by the server signing account,
carries a bounded time window, a random nonce in a `manageData` operation named
`<homeDomain> auth` with the client account as its source, and a second
`manageData` operation named `web_auth_domain`. The server signs the challenge
and stores the nonce hash in the persistence layer until expiry.

### `POST /api/auth`

Body: `{ "transaction": "signed challenge XDR", "network": "TESTNET" }`.

The server checks that the transaction is unchanged (same hash as the stored
challenge), the server signature is present, the time bounds are current, and
client signatures satisfy the account's signers and medium threshold. A new
account that Horizon answers `404` for is verified against its master key
(weight 1, threshold 1). A used challenge is consumed atomically and cannot be
redeemed twice.

Success returns a compact HMAC-SHA256 token (claims: `sub`, `network`, `iat`,
`exp`, `jti`):

```json
{
  "token": "eyJ…",
  "subject": "GCLIENT…",
  "network": "TESTNET",
  "issuedAt": "2026-12-25T12:25:00.000Z",
  "expiresAt": "2026-12-25T12:40:00.000Z",
  "tokenId": "…",
  "serverAccount": "GSERVER…",
  "homeDomain": "kitewell.local"
}
```

Send the token as `Authorization: Bearer <token>` on routes that require it.
The middleware attaches `req.subject` and `req.auth`; tokens can be revoked
until they expire.

### `POST /api/auth/revoke`

Requires `Authorization: Bearer <token>`. Revokes the presented token id until
its expiry and returns `{ "tokenId": "…", "revoked": true, "expiresAt": "…" }`.
Later requests with the revoked token answer `401` with code `TOKEN_REVOKED`.

Auth errors use the unified shape, for example:
`AUTH_CHALLENGE_UNKNOWN`, `AUTH_CHALLENGE_EXPIRED`, `AUTH_THRESHOLD_NOT_MET`,
`TOKEN_EXPIRED`, `TOKEN_REVOKED`, `UNAUTHORIZED`.

The Lab's "Sign in to the backend" action runs this flow with the existing
`sep10WebAuth.js` helpers, keeps the token in memory only, attaches it to
backend requests, and clears it on disconnect, account change and network
change.

---

## Transactions

### `POST /api/transactions`

Submit a signed envelope. Body: `{ "envelopeXdr": "base64 XDR", "network": "TESTNET" }`.
An optional `Idempotency-Key` header (max 256 characters) is bound to the
transaction hash.

Validation happens before any upstream call:

- envelope base64 size at most `100000` bytes (`413 ENVELOPE_TOO_LARGE`);
- envelope parses under the named network's passphrase (`400 INVALID_XDR`);
- unsigned envelopes are rejected (`400 UNSIGNED_ENVELOPE`);
- signatures that verify only under another network return
  `400 NETWORK_MISMATCH`;
- envelopes whose time bounds have already passed return
  `400 TRANSACTION_EXPIRED`.

The transaction hash is the idempotency identity. A second POST of the same
envelope returns the stored record without a second upstream submission. An
`Idempotency-Key` reused with a different envelope returns `409
IDEMPOTENCY_CONFLICT`. Concurrent POSTs of the same hash share one upstream
submission.

The record (hash, innerHash, network, kind `classic|soroban`, state,
resultCodes, ledger, closeTime, feeCharged, soroban details, maxTime, createdAt,
updatedAt, attempts, errorCode, errorMessage) is written before the upstream
call and updated after it. Classic envelopes go to Horizon; Soroban envelopes
(operations `invokeHostFunction`, `extendFootprintTtl`, `restoreFootprint`) go
to Soroban RPC.

Responses:

| Status | When |
|--------|------|
| `200` | Known final state (`success`, `failed`, `expired`) |
| `202` | `pending`: upstream outcome was ambiguous (timeout, 5xx, RPC `PENDING` / `DUPLICATE` / `TRY_AGAIN_LATER`) |
| `400` | Rejected with the unified error shape; Horizon result codes are preserved in `error.resultCodes` |
| `409` | Idempotency-Key conflict |

Ambiguous outcomes leave the record `pending`; a background reconciler resolves
them by hash lookup until the transaction is applied, fails, or its time bounds
pass. Pending records survive a server restart and are reconciled by the next
process. A `tx_bad_seq` rejection is checked by hash first so a transaction
that actually succeeded earlier resolves as `success`.

The Lab has a "Transaction submission" setting (direct by default; backend
opt-in). When enabled, it submits through this route and falls back to direct
submission only when the backend is unreachable before the request was
accepted. Any HTTP rejection from the backend does not fall back.

### `GET /api/transactions/:hash?network=TESTNET&wait=<seconds>`

Returns one normalised status:

```json
{
  "hash": "0123…",
  "network": "TESTNET",
  "kind": "classic",
  "status": "success",
  "ledger": 123456,
  "closeTime": "2026-12-25T12:25:01.000Z",
  "feeCharged": "100",
  "resultCodes": { "transaction": "tx_success", "operations": [] },
  "soroban": null,
  "sources": ["store", "horizon"]
}
```

Status values: `pending`, `success`, `failed`, `expired`, `unknown`. For
Soroban transactions, `soroban` carries `returnValue` and a
`diagnosticSummary`. `sources` names which answerers contributed (`store`,
`rpc`, `horizon`).

Source precedence: the stored submission record is consulted first; a stored
final state wins. Then the route consults RPC and Horizon as appropriate and
merges them with this precedence: RPC final wins for Soroban envelopes, Horizon
final wins for classic envelopes, and `NOT_FOUND` from one source never
overrides a final state from the other. An open-ended or still unknown
transaction without a stored record reports `unknown`; a stored pending record
reports `pending` until upstream resolves it or its max time passes
(`expired`).

`?wait=<seconds>` long-polls until the status leaves `pending` (or `unknown`)
or the wait elapses, bounded to 30 seconds. Simultaneous waits for one hash
share a single upstream poller. Final states are cached; `pending` and
`unknown` are not.

Validation errors use the unified shape: `INVALID_TRANSACTION_HASH`,
`INVALID_WAIT`, `UNSUPPORTED_NETWORK`.

`frontend/src/txStatusWatch.js` uses this loader (long-polling) with a fallback
to its direct Horizon loader when the backend is unreachable. The transaction
hash lookup panel uses the route and shows which sources answered.

---

## Audit log

Every route that changes state or issues credentials appends an audit entry
through `writeAuditEntryInTransaction`: `auth.challenge`, `auth.verify`,
`auth.revoke`, `transaction.submit`, `transaction.reconcile`,
`sponsor.session`, `sponsor.fee_bump`. When the route also changes store state,
the audit append runs inside the same store transaction.

Each entry stores sequence number, timestamp, request id, authenticated subject
(or `anonymous`), network, action, redacted parameters, outcome, the previous
entry's hash and its own hash. Parameters pass through `redactFields`, and
signed envelopes / raw XDR are recorded by SHA-256 hash only. The canonical
serialisation sorts object keys so key order cannot change a hash.

The own hash is:

```
sha256(canonicalJson(fields) + "\n" + prevHash)
```

The first entry chains from the documented genesis value `0` repeated 64
times. Writes are serialised by the store transaction queue, so concurrent
requests cannot fork the chain. Migration `002_audit_log` initialises the chain
metadata. `AUDIT_RETENTION` (default 10000) prunes old entries at startup; a
checkpoint records the last removed entry so the remaining chain still
verifies. Startup verifies the most recent 100 entries and logs the result.

### `GET /api/audit?after=&limit=`

Requires a valid bearer token whose subject is listed in `AUDIT_OPERATORS`.
Unknown or signed-out callers get `401`; other signed-in accounts get `403`.
`after` is the last sequence seen (default 0); `limit` is 1–200 (default 50).
Returns:

```json
{
  "entries": [
    {
      "seq": 1,
      "ts": "2026-12-25T12:25:00.000Z",
      "requestId": "…",
      "subject": "GABC…",
      "network": "TESTNET",
      "action": "transaction.submit",
      "params": { "hash": "0123…", "envelopeXdr": { "sha256": "…", "length": 512 } },
      "outcome": "success",
      "prevHash": "0000…",
      "hash": "…"
    }
  ],
  "after": 0,
  "limit": 50,
  "nextAfter": 1
}
```

### `GET /api/audit/export`

Requires an operator token. Streams newline-delimited JSON: an optional
`{"type":"checkpoint",...}` line first, then each entry, ending with
`{"type":"chain_head","seq":…,"hash":"…"}`.

Offline verification:

```
node scripts/verify-audit-export.mjs export.ndjson
cat export.ndjson | node scripts/verify-audit-export.mjs
```

The script verifies the checkpoint (if any), every link and the chain head, and
exits non-zero naming the first broken sequence.
