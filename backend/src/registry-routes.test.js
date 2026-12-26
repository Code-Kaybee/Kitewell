import test from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { createApp } from "./app.js";
import { createSorobanRpcClient } from "./sorobanRpc.js";

const contractId = "CCWLNS5HECRJ2GM3Q6JZZDV334ZXYO6EKZLFPLQRXO6SUDAKMS4U3E3X";
const address = StellarSdk.Keypair.random().publicKey();
const other = StellarSdk.Keypair.random().publicKey();

test.beforeEach((t) => t.mock.method(console, "log", () => {}));

async function boot(t, rpc, configured = true) {
  const app = createApp({ rpc, env: {
    NETWORK: "TESTNET",
    KITEWELL_CONTRACT_ID_TESTNET: configured ? contractId : "",
    KITEWELL_CONTRACT_ID_FUTURENET: configured ? contractId : "",
  } });
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, () => resolve(listener));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return async (path, headers = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers });
    return { status: response.status, body: await response.json() };
  };
}

function stub(overrides = {}) {
  const calls = [];
  return {
    calls,
    async simulateRead(id, method, args = []) {
      calls.push([id, method, args]);
      const values = {
        lab_name: "Kitewell", builder_count: 2, paused: false,
        get_admin: address, get_pending_admin: null,
        list_builders: [address, other].slice(args[0], args[0] + args[1]),
        get_builder: args[0] === address ? "Alice" : null,
      };
      return { value: values[method], ledger: 123 };
    },
    async getLedgerEntries() { return { entries: [{}] }; },
    async getLatestLedger() { return { sequence: 123 }; },
    ...overrides,
  };
}

test("registry summary includes state and ledger", async (t) => {
  const get = await boot(t, stub());
  const { status, body } = await get("/api/registry");
  assert.equal(status, 200);
  assert.deepEqual(body, {
    contractId, labName: "Kitewell", builderCount: 2, paused: false,
    admin: address, pendingAdmin: null, ledger: 123,
  });
});

test("builder pages and single lookups return names, cursor, and stable 404", async (t) => {
  const get = await boot(t, stub());
  assert.deepEqual(await get("/api/registry/builders?start=0&limit=1"), {
    status: 200,
    body: { start: 0, limit: 1, rows: [{ address, name: "Alice" }], nextStart: 1 },
  });
  assert.deepEqual(await get(`/api/registry/builders/${address}`), {
    status: 200, body: { address, name: "Alice" },
  });
  assert.deepEqual(await get(`/api/registry/builders/${other}`), {
    status: 404, body: { error: "Builder not found" },
  });
  // A contract account (C-address) is a valid builder address on this route.
  assert.deepEqual(await get(`/api/registry/builders/${contractId}`), {
    status: 404, body: { error: "Builder not found" },
  });
  assert.equal((await get(`/api/account/${contractId}`)).status, 400);
});

test("bad pagination and address parameters are rejected", async (t) => {
  const client = stub();
  const get = await boot(t, client);
  for (const query of ["limit=0", "limit=-1", "limit=abc", "limit=51", "start=-1", "start=1.5"]) {
    assert.equal((await get(`/api/registry/builders?${query}`)).status, 400);
  }
  assert.equal((await get("/api/registry/builders/bad")).status, 400);
  assert.equal(client.calls.length, 0);
});

test("missing contract is 503; RPC failure is 502", async (t) => {
  const noContract = await boot(t, stub(), false);
  assert.deepEqual(await noContract("/api/registry"), {
    status: 503, body: { error: "Kitewell contract is not configured" },
  });
  const failing = await boot(t, stub({ async simulateRead() { throw new Error("timeout"); } }));
  assert.deepEqual(await failing("/api/registry"), {
    status: 502, body: { error: "Soroban RPC request failed" },
  });
});

test("a contract absent on the selected network is 404", async (t) => {
  const missing = stub({ async simulateRead() {
    throw Object.assign(new Error("contract not found"), { simulation: true });
  } });
  const get = await boot(t, { TESTNET: stub(), FUTURENET: missing });
  assert.deepEqual(await get("/api/registry?network=FUTURENET"), {
    status: 404, body: { error: "Contract not found on selected network" },
  });
});

test("an archived builder entry is distinct from an archived instance", async (t) => {
  const client = stub({
    async simulateRead(id, method) {
      if (method === "get_builder") throw Object.assign(
        new Error("archived entry requires restore"), { simulation: true },
      );
      return { value: 1, ledger: 123 };
    },
  });
  const get = await boot(t, client);
  assert.equal((await get("/api/network")).body.contract.status, "configured");
  assert.deepEqual(await get(`/api/registry/builders/${address}`), {
    status: 502, body: { error: "Contract or registry entry is archived" },
  });
});

test("network query and header select their own RPC client", async (t) => {
  const testnet = stub();
  const futurenet = stub({ async simulateRead(id, method) {
    assert.equal(id, contractId);
    if (method === "get_builder") return { value: null, ledger: 200 };
    return { value: method === "lab_name" ? "Future" : null, ledger: 200 };
  } });
  const get = await boot(t, { TESTNET: testnet, FUTURENET: futurenet });
  assert.equal((await get("/api/registry?network=FUTURENET")).body.labName, "Future");
  assert.equal((await get("/api/registry", { "x-kitewell-network": "FUTURENET" })).body.labName, "Future");
  assert.equal((await get("/api/registry?network=MAINNET")).status, 400);
  assert.equal(testnet.calls.length, 0);
});

test("network status probes instance and survives RPC outage", async (t) => {
  const get = await boot(t, stub());
  assert.equal((await get("/api/network")).body.contract.status, "configured");
  const absent = await boot(t, stub({
    async getLedgerEntries() { return { entries: [] }; },
    async simulateRead() { throw Object.assign(new Error("contract not found"), { simulation: true }); },
  }));
  assert.equal((await absent("/api/network")).body.contract.status, "not_found");
  const archived = await boot(t, stub({
    async getLedgerEntries() { return { entries: [] }; },
    async simulateRead() { throw Object.assign(new Error("archived; restore required"), { simulation: true }); },
  }));
  assert.equal((await archived("/api/network")).body.contract.status, "archived");
  const down = await boot(t, stub({ async getLedgerEntries() { throw new Error("timeout"); } }));
  assert.equal((await down("/api/network")).body.contract.status, "configured");
});

test("read-only transport decodes simulation and forwards RPC methods", async () => {
  const calls = [];
  const client = createSorobanRpcClient({ passphrase: StellarSdk.Networks.TESTNET, server: {
    async simulateTransaction(tx) {
      calls.push(tx.operations[0].func.value().functionName());
      return { result: { retval: StellarSdk.nativeToScVal(2, { type: "u32" }) }, latestLedger: 55 };
    },
    async getLedgerEntries() { return { entries: [] }; },
    async getLatestLedger() { return { sequence: 55 }; },
    async getEvents() { return { events: [] }; },
  } });
  assert.deepEqual(await client.simulateRead(contractId, "builder_count"), { value: 2, ledger: 55 });
  assert.deepEqual(await client.getLedgerEntries(), { entries: [] });
  assert.deepEqual(await client.getLatestLedger(), { sequence: 55 });
  assert.deepEqual(await client.getEvents({ startLedger: 1 }), { events: [] });
  assert.deepEqual(calls, ["builder_count"]);
});
