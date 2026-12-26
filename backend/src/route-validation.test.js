import test from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { ROUTE_SCHEMAS } from "./routeValidation.js";

const ADDRESS = StellarSdk.Keypair.random().publicKey();
const CONTRACT = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 3));

test.beforeEach((t) => t.mock.method(console, "log", () => {}));

function makeApp(env = {}) {
  const { config, problems } = loadConfig({
    NETWORK: "TESTNET",
    HORIZON_URL: "https://horizon.test.invalid",
    KITEWELL_CONTRACT_ID: CONTRACT,
    ...env,
  });
  assert.deepEqual(problems, []);
  const calls = [];
  const horizon = {
    async loadAccount(address) {
      calls.push(["account", address]);
      return {
        id: address,
        sequenceNumber: () => "1",
        subentry_count: 0,
        thresholds: { low_threshold: 0, med_threshold: 0, high_threshold: 0 },
        balances: [{ asset_type: "native", balance: "1.0000000" }],
      };
    },
    payments() {
      const builder = {
        forAccount() { return builder; },
        limit(value) { calls.push(["limit", value]); return builder; },
        order() { return builder; },
        join() { return builder; },
        cursor(value) { calls.push(["cursor", value]); return builder; },
        async call() { return { records: [] }; },
      };
      return builder;
    },
  };
  const rpc = {
    async simulateRead() { return { value: 0, ledger: 1 }; },
    async getLatestLedger() { return { sequence: 1 }; },
  };
  return { app: createApp({ config, horizon, rpc }), calls };
}

async function request(t, app, path) {
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, () => resolve(listener));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`);
  return { status: response.status, body: await response.json() };
}

test("the route table is exposed as data", () => {
  assert.ok(Array.isArray(ROUTE_SCHEMAS));
  const paths = ROUTE_SCHEMAS.map((route) => `${route.method} ${route.path}`);
  for (const expected of [
    "GET /health",
    "GET /api/network",
    "GET /api/registry",
    "GET /api/registry/builders",
    "GET /api/registry/builders/:address",
    "GET /api/registry/events",
    "GET /api/account/:address",
    "GET /api/payments/:address",
    "GET /api/stream/account/:address",
  ]) {
    assert.ok(paths.includes(expected), `missing ${expected}`);
  }
  for (const route of ROUTE_SCHEMAS) {
    assert.equal(route.unknownQuery, "reject");
    assert.ok(route.id && route.method && route.path);
  }
});

test("payments rejects negative, fractional, oversized and non-numeric limits", async (t) => {
  for (const [query, code] of [
    ["limit=-3", "limit_out_of_range"],
    ["limit=1.5", "invalid_limit"],
    ["limit=abc", "invalid_limit"],
    ["limit=0", "limit_out_of_range"],
    ["limit=999", "limit_out_of_range"],
  ]) {
    const { app, calls } = makeApp();
    const { status, body } = await request(t, app, `/api/payments/${ADDRESS}?${query}`);
    assert.equal(status, 400, query);
    assert.equal(body.error.code, code, query);
    assert.equal(typeof body.error.message, "string");
    assert.equal(calls.length, 0, `${query} must not reach Horizon`);
  }
});

test("payments cursor is length-limited and character-checked", async (t) => {
  const { app, calls } = makeApp();
  const long = "a".repeat(300);
  const tooLong = await request(t, app, `/api/payments/${ADDRESS}?cursor=${long}`);
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.body.error.code, "invalid_cursor");

  const badChars = await request(t, app, `/api/payments/${ADDRESS}?cursor=${encodeURIComponent("token with spaces!")}`);
  assert.equal(badChars.status, 400);
  assert.equal(badChars.body.error.code, "invalid_cursor");
  assert.equal(calls.length, 0);
});

test("valid payments pagination still reaches Horizon with typed values", async (t) => {
  const { app, calls } = makeApp();
  const { status } = await request(t, app, `/api/payments/${ADDRESS}?limit=2&cursor=token-4`);
  assert.equal(status, 200);
  assert.deepEqual(calls, [["limit", 2], ["cursor", "token-4"]]);
});

test("invalid address is rejected with the shared error shape", async (t) => {
  const { app, calls } = makeApp();
  const bad = await request(t, app, "/api/account/not-an-address");
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, "invalid_address");
  assert.equal(bad.body.error.message, "Invalid Stellar public key");

  const contractAddress = await request(t, app, `/api/account/${CONTRACT}`);
  assert.equal(contractAddress.status, 400);
  assert.equal(contractAddress.body.error.code, "invalid_address");
  assert.equal(calls.length, 0);
});

test("unsupported network uses the shared error shape", async (t) => {
  const { app } = makeApp();
  const { status, body } = await request(t, app, `/api/account/${ADDRESS}?network=MAINNET`);
  assert.equal(status, 400);
  assert.equal(body.error.code, "unsupported_network");
  assert.match(body.error.message, /Unsupported network "MAINNET"/);
});

test("unknown query parameters are rejected on every route", async (t) => {
  for (const path of [
    "/health?foo=1",
    "/api/network?foo=1",
    `/api/account/${ADDRESS}?foo=1`,
    `/api/payments/${ADDRESS}?foo=1`,
    "/api/registry?foo=1",
    "/api/registry/builders?foo=1",
    `/api/registry/builders/${ADDRESS}?foo=1`,
    "/api/registry/events?foo=1",
    `/api/stream/account/${ADDRESS}?foo=1`,
  ]) {
    const { app, calls } = makeApp();
    const { status, body } = await request(t, app, path);
    assert.equal(status, 400, path);
    assert.equal(body.error.code, "unknown_query", path);
    assert.equal(calls.length, 0, path);
  }
});

test("registry builder pagination shares one bound rule", async (t) => {
  for (const query of ["start=-1", "start=1.5", "start=4294967296", "limit=0", "limit=51", "limit=abc"]) {
    const { app } = makeApp();
    const { status, body } = await request(t, app, `/api/registry/builders?${query}`);
    assert.equal(status, 400, query);
    assert.equal(body.error.code, "invalid_parameter", query);
  }
  const { app } = makeApp();
  const ok = await request(t, app, "/api/registry/builders?start=0&limit=1");
  assert.equal(ok.status, 200);
});

test("registry events and stream routes validate their own parameters", async (t) => {
  const { app } = makeApp();
  const badLimit = await request(t, app, "/api/registry/events?limit=500");
  assert.equal(badLimit.status, 400);
  assert.equal(badLimit.body.error.code, "limit_out_of_range");

  const badAddress = await request(t, app, "/api/registry/events?address=bad");
  assert.equal(badAddress.status, 400);
  assert.equal(badAddress.body.error.code, "invalid_address");

  const badTypes = await request(t, app, `/api/stream/account/${ADDRESS}?types=payments,bad`);
  assert.equal(badTypes.status, 400);
  assert.equal(badTypes.body.error.code, "invalid_parameter");

  const badCursor = await request(t, app, `/api/stream/account/${ADDRESS}?cursor=abc`);
  assert.equal(badCursor.status, 400);
  assert.equal(badCursor.body.error.code, "invalid_cursor");

  const badNetwork = await request(t, app, `/api/registry/builders?network=MAINNET`);
  assert.equal(badNetwork.status, 400);
  assert.equal(badNetwork.body.error.code, "unsupported_network");
});
