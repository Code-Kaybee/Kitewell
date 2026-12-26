import test from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { createApp } from "./app.js";
import { createMemoryStore } from "./store/memoryStore.js";
import { readAuditEntries } from "./auditLog.js";

const TOKEN_SECRET = "test-token-secret-that-is-long-enough-123456";
const HOME_DOMAIN = "kitewell.test";
const SERVER_SEED = StellarSdk.Keypair.random().secret();

test.beforeEach((t) => t.mock.method(console, "log", () => {}));

function authEnv(extra = {}) {
  return {
    NETWORK: "TESTNET",
    HORIZON_URL: "https://horizon.test.invalid",
    AUTH_SERVER_SEED: SERVER_SEED,
    AUTH_TOKEN_SECRET: TOKEN_SECRET,
    AUTH_HOME_DOMAIN: HOME_DOMAIN,
    RATE_LIMIT_MAX: "1000",
    ...extra,
  };
}

async function boot(t, { horizon, env = authEnv(), store = createMemoryStore(), auth } = {}) {
  const app = createApp({
    horizon,
    env,
    store,
    auth,
    transactions: { autoReconcile: false },
  });
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, () => resolve(listener));
  });
  t.after(async () => {
    app.locals.closeBackground?.();
    await new Promise((resolve) => server.close(resolve));
    await store.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, { body, token } = {}) => {
    const headers = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: response.status, body: parsed };
  };
  return { call, app, store };
}

function signChallenge(challengeXdr, keypairs) {
  const tx = StellarSdk.TransactionBuilder.fromXDR(
    challengeXdr,
    StellarSdk.Networks.TESTNET,
  );
  for (const keypair of keypairs) tx.sign(keypair);
  return tx.toXDR();
}

test("SEP-10 happy path issues a signed token and rejects replay", async (t) => {
  const client = StellarSdk.Keypair.random();
  const horizon = { async loadAccount() { throw Object.assign(new Error("not found"), { response: { status: 404 } }); } };
  const { call } = await boot(t, { horizon });

  const challenge = await call("GET", `/api/auth?account=${client.publicKey()}`);
  assert.equal(challenge.status, 200);
  assert.equal(challenge.body.serverAccount, StellarSdk.Keypair.fromSecret(SERVER_SEED).publicKey());
  assert.equal(challenge.body.network, "TESTNET");

  const tx = StellarSdk.TransactionBuilder.fromXDR(
    challenge.body.challenge,
    StellarSdk.Networks.TESTNET,
  );
  assert.equal(tx.sequence, "0");
  assert.equal(tx.operations[0].type, "manageData");
  assert.equal(tx.operations[0].name, `${HOME_DOMAIN} auth`);
  assert.equal(tx.operations[0].source, client.publicKey());
  assert.ok(tx.operations.some((op) => op.name === "web_auth_domain"));

  const signed = signChallenge(challenge.body.challenge, [client]);
  const verified = await call("POST", "/api/auth", {
    body: { transaction: signed, network: "TESTNET" },
  });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  assert.equal(verified.body.subject, client.publicKey());
  assert.equal(typeof verified.body.token, "string");
  const payload = JSON.parse(
    Buffer.from(verified.body.token.split(".")[1], "base64url").toString("utf8"),
  );
  assert.equal(payload.sub, client.publicKey());
  assert.equal(payload.network, "TESTNET");
  assert.ok(payload.exp > payload.iat);
  assert.equal(typeof payload.jti, "string");

  // Replay of the same signed challenge is refused.
  const replay = await call("POST", "/api/auth", {
    body: { transaction: signed, network: "TESTNET" },
  });
  assert.equal(replay.status, 401);
  assert.equal(replay.body.error.code, "AUTH_CHALLENGE_UNKNOWN");
});

test("SEP-10 rejects wrong network, missing client signature, expiry and unsigned input", async (t) => {
  const client = StellarSdk.Keypair.random();
  const horizon = { async loadAccount() { throw Object.assign(new Error("not found"), { response: { status: 404 } }); } };
  let clock = 1_700_000_000_000;
  const { call } = await boot(t, {
    horizon,
    auth: { now: () => clock },
  });

  // Wrong network in POST.
  const challenge = await call("GET", `/api/auth?account=${client.publicKey()}&network=TESTNET`);
  const signed = signChallenge(challenge.body.challenge, [client]);
  const wrongNetwork = await call("POST", "/api/auth", {
    body: { transaction: signed, network: "FUTURENET" },
  });
  assert.equal(wrongNetwork.status, 401);

  // Missing client signature.
  const challenge2 = await call("GET", `/api/auth?account=${client.publicKey()}`);
  const serverSigned = StellarSdk.TransactionBuilder.fromXDR(
    challenge2.body.challenge,
    StellarSdk.Networks.TESTNET,
  ).toXDR();
  const unsigned = await call("POST", "/api/auth", {
    body: { transaction: serverSigned, network: "TESTNET" },
  });
  assert.equal(unsigned.status, 401);
  assert.equal(unsigned.body.error.code, "AUTH_THRESHOLD_NOT_MET");

  // Expired challenge.
  const challenge3 = await call("GET", `/api/auth?account=${client.publicKey()}`);
  const signed3 = signChallenge(challenge3.body.challenge, [client]);
  clock += 3600_000;
  const expired = await call("POST", "/api/auth", {
    body: { transaction: signed3, network: "TESTNET" },
  });
  assert.equal(expired.status, 401);
  assert.equal(expired.body.error.code, "AUTH_CHALLENGE_EXPIRED");

  // Invalid account and missing body field.
  assert.equal((await call("GET", "/api/auth?account=not-a-key")).status, 400);
  assert.equal((await call("POST", "/api/auth", { body: {} })).status, 400);
});

test("SEP-10 enforces multisig thresholds and accepts the master key for new accounts", async (t) => {
  const client = StellarSdk.Keypair.random();
  const cosigner = StellarSdk.Keypair.random();
  const horizon = {
    async loadAccount() {
      return {
        id: client.publicKey(),
        signers: [
          { key: client.publicKey(), weight: 1, type: "ed25519_public_key" },
          { key: cosigner.publicKey(), weight: 1, type: "ed25519_public_key" },
        ],
        thresholds: { low_threshold: 0, med_threshold: 2, high_threshold: 2 },
      };
    },
  };
  const { call } = await boot(t, { horizon });

  const challenge = await call("GET", `/api/auth?account=${client.publicKey()}`);
  const oneSigner = signChallenge(challenge.body.challenge, [client]);
  const below = await call("POST", "/api/auth", {
    body: { transaction: oneSigner, network: "TESTNET" },
  });
  assert.equal(below.status, 401);
  assert.equal(below.body.error.code, "AUTH_THRESHOLD_NOT_MET");

  const challenge2 = await call("GET", `/api/auth?account=${client.publicKey()}`);
  const both = signChallenge(challenge2.body.challenge, [client, cosigner]);
  const ok = await call("POST", "/api/auth", {
    body: { transaction: both, network: "TESTNET" },
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
});

test("bearer tokens gate the audit routes and can be revoked", async (t) => {
  const operator = StellarSdk.Keypair.random();
  const other = StellarSdk.Keypair.random();
  const horizon = { async loadAccount() { throw Object.assign(new Error("not found"), { response: { status: 404 } }); } };
  const { call, store } = await boot(t, {
    horizon,
    env: authEnv({ AUDIT_OPERATORS: operator.publicKey() }),
  });

  const issue = async (client) => {
    const challenge = await call("GET", `/api/auth?account=${client.publicKey()}`);
    const signed = signChallenge(challenge.body.challenge, [client]);
    const response = await call("POST", "/api/auth", {
      body: { transaction: signed, network: "TESTNET" },
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body.token;
  };

  assert.equal((await call("GET", "/api/audit")).status, 401);
  const otherToken = await issue(other);
  const forbidden = await call("GET", "/api/audit", { token: otherToken });
  assert.equal(forbidden.status, 403);

  const operatorToken = await issue(operator);
  const list = await call("GET", "/api/audit?limit=10", { token: operatorToken });
  assert.equal(list.status, 200);
  assert.ok(list.body.entries.length >= 2);
  assert.ok(list.body.entries.every((entry, index) =>
    index === 0 || entry.seq === list.body.entries[index - 1].seq + 1));

  const exported = await call("GET", "/api/audit/export", { token: operatorToken });
  assert.equal(exported.status, 200);
  const lines = String(exported.body).trim().split("\n");
  assert.equal(JSON.parse(lines[lines.length - 1]).type, "chain_head");

  const revoked = await call("POST", "/api/auth/revoke", { token: operatorToken });
  assert.equal(revoked.status, 200);
  const afterRevoke = await call("GET", "/api/audit", { token: operatorToken });
  assert.equal(afterRevoke.status, 401);
  assert.equal(afterRevoke.body.error.code, "TOKEN_REVOKED");

  // Audit log recorded the credential issuance and revocation, never the token.
  const entries = await readAuditEntries(store, { limit: 100 });
  assert.ok(entries.some((entry) => entry.action === "auth.verify"));
  assert.ok(entries.some((entry) => entry.action === "auth.revoke"));
  assert.equal(JSON.stringify(entries).includes(operatorToken), false);
});

test("auth routes return 503 when authentication is not configured", async (t) => {
  const { call } = await boot(t, {
    horizon: {},
    env: { NETWORK: "TESTNET", RATE_LIMIT_MAX: "1000" },
  });
  const res = await call("GET", `/api/auth?account=${StellarSdk.Keypair.random().publicKey()}`);
  assert.equal(res.status, 503);
  assert.equal(res.body.error.code, "AUTH_NOT_CONFIGURED");
  const audit = await call("GET", "/api/audit");
  assert.equal(audit.status, 503);
});

test("resolveAuthConfig validates secrets at startup", async () => {
  const { resolveAuthConfig } = await import("./auth.js");
  assert.deepEqual(resolveAuthConfig({}), { enabled: false });
  assert.throws(
    () => resolveAuthConfig({ AUTH_ENABLED: "true" }),
    /AUTH_SERVER_SEED, AUTH_TOKEN_SECRET/,
  );
  assert.throws(
    () => resolveAuthConfig({ AUTH_SERVER_SEED: "bad", AUTH_TOKEN_SECRET: TOKEN_SECRET }),
    /Invalid AUTH_SERVER_SEED/,
  );
  assert.throws(
    () => resolveAuthConfig({ AUTH_SERVER_SEED: SERVER_SEED, AUTH_TOKEN_SECRET: "short" }),
    /Invalid AUTH_TOKEN_SECRET/,
  );
});

test("SEP-10 ignores signers whose weight is zero", async (t) => {
  const client = StellarSdk.Keypair.random();
  const removed = StellarSdk.Keypair.random();
  const horizon = {
    async loadAccount() {
      return {
        id: client.publicKey(),
        signers: [
          { key: client.publicKey(), weight: 1, type: "ed25519_public_key" },
          { key: removed.publicKey(), weight: 0, type: "ed25519_public_key" },
        ],
        thresholds: { low_threshold: 0, med_threshold: 1, high_threshold: 1 },
      };
    },
  };
  const { call } = await boot(t, { horizon });

  const challenge = await call("GET", `/api/auth?account=${client.publicKey()}`);
  const signed = signChallenge(challenge.body.challenge, [removed]);
  const refused = await call("POST", "/api/auth", {
    body: { transaction: signed, network: "TESTNET" },
  });
  assert.equal(refused.status, 401);
  assert.equal(refused.body.error.code, "AUTH_THRESHOLD_NOT_MET");
});

test("SEP-10 never authenticates with the server signing key", async (t) => {
  const server = StellarSdk.Keypair.fromSecret(SERVER_SEED);
  const client = StellarSdk.Keypair.random();
  const horizon = {
    async loadAccount() {
      return {
        id: client.publicKey(),
        signers: [
          { key: client.publicKey(), weight: 1, type: "ed25519_public_key" },
          { key: server.publicKey(), weight: 1, type: "ed25519_public_key" },
        ],
        thresholds: { low_threshold: 0, med_threshold: 1, high_threshold: 1 },
      };
    },
  };
  const { call } = await boot(t, { horizon });

  const own = await call("GET", `/api/auth?account=${server.publicKey()}`);
  assert.equal(own.status, 400);
  assert.equal(own.body.error.code, "INVALID_ACCOUNT");

  // The challenge already carries the server signature; with the server key
  // listed as a signer it must still not satisfy the client threshold.
  const challenge = await call("GET", `/api/auth?account=${client.publicKey()}`);
  const unsigned = await call("POST", "/api/auth", {
    body: { transaction: challenge.body.challenge, network: "TESTNET" },
  });
  assert.equal(unsigned.status, 401);
  assert.equal(unsigned.body.error.code, "AUTH_THRESHOLD_NOT_MET");
});

test("audit routes refuse an operator token issued for another network", async (t) => {
  const operator = StellarSdk.Keypair.random();
  const horizon = { async loadAccount() { throw Object.assign(new Error("not found"), { response: { status: 404 } }); } };
  const { call } = await boot(t, {
    horizon,
    env: authEnv({ AUDIT_OPERATORS: operator.publicKey() }),
  });

  const challenge = await call("GET", `/api/auth?account=${operator.publicKey()}&network=FUTURENET`);
  assert.equal(challenge.status, 200, JSON.stringify(challenge.body));
  const tx = StellarSdk.TransactionBuilder.fromXDR(
    challenge.body.challenge,
    StellarSdk.Networks.FUTURENET,
  );
  tx.sign(operator);
  const issued = await call("POST", "/api/auth", {
    body: { transaction: tx.toXDR(), network: "FUTURENET" },
  });
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  assert.equal(issued.body.network, "FUTURENET");

  const refused = await call("GET", "/api/audit", { token: issued.body.token });
  assert.equal(refused.status, 403);
  assert.equal((await call("GET", "/api/audit/export", { token: issued.body.token })).status, 403);
});
