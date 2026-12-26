import test from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";

import { createApp } from "./app.js";

/**
 * Issue #492: account and payment reads follow the network selected in the
 * Lab header, not the backend process's single HORIZON_URL.
 *
 * Each network gets its own stubbed Horizon so a Testnet response can never
 * satisfy a Futurenet request.
 */

const VALID_ADDRESS = StellarSdk.Keypair.random().publicKey();

test.beforeEach((t) => {
  t.mock.method(console, "log", () => {});
});

function testEnv(overrides = {}) {
  return {
    NETWORK: "TESTNET",
    HORIZON_URL: "https://horizon.test.invalid",
    EXPLORER_BASE: "https://explorer.test.invalid",
    ...overrides,
  };
}

function stubHorizon({ id = "GTEST", fail } = {}) {
  const calls = { loadAccount: [] };

  return {
    calls,
    server: {
      async loadAccount(address) {
        calls.loadAccount.push(address);
        if (fail) throw fail;
        return {
          id,
          sequenceNumber: () => "1",
          subentry_count: 0,
          thresholds: { low_threshold: 0, med_threshold: 0, high_threshold: 0 },
          balances: [{ asset_type: "native", balance: "10.0000000" }],
        };
      },
      payments() {
        const builder = {
          _records: [],
          forAccount(address) {
            calls.paymentsFor = address;
            return builder;
          },
          limit() {
            return builder;
          },
          order() {
            return builder;
          },
          join() {
            return builder;
          },
          cursor() {
            return builder;
          },
          async call() {
            if (fail) throw fail;
            return {
              records: [
                {
                  id: "1",
                  type: "payment",
                  from: "GFROM",
                  to: "GTO",
                  amount: "1.0000000",
                  asset_type: "native",
                  transaction_hash: "abc",
                  created_at: "2026-01-01T00:00:00Z",
                },
              ],
            };
          },
        };
        return builder;
      },
    },
  };
}

async function startApp(app) {
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, () => resolve(listening));
  });
  const { port } = server.address();

  return {
    async get(path, headers = {}) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers });
      return { status: res.status, body: await res.json() };
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function boot(t, { horizon, env = testEnv() } = {}) {
  const app = createApp({ horizon, env });
  const client = await startApp(app);
  t.after(client.close);
  return client;
}

test("GET /api/account defaults to Testnet when the client sends no network", async (t) => {
  const testnet = stubHorizon();
  const futurenet = stubHorizon();
  const { get } = await boot(t, {
    horizon: { TESTNET: testnet.server, FUTURENET: futurenet.server },
  });

  const { status } = await get(`/api/account/${VALID_ADDRESS}`);

  assert.equal(status, 200);
  assert.deepEqual(testnet.calls.loadAccount, [VALID_ADDRESS]);
  assert.deepEqual(futurenet.calls.loadAccount, []);
});

test("GET /api/account serves Futurenet from Futurenet Horizon", async (t) => {
  const testnet = stubHorizon();
  const futurenet = stubHorizon();
  const { get } = await boot(t, {
    horizon: { TESTNET: testnet.server, FUTURENET: futurenet.server },
  });

  const { status, body } = await get(
    `/api/account/${VALID_ADDRESS}?network=FUTURENET`,
  );

  assert.equal(status, 200);
  assert.deepEqual(futurenet.calls.loadAccount, [VALID_ADDRESS]);
  assert.deepEqual(testnet.calls.loadAccount, []);
  assert.equal(
    body.explorerUrl,
    `https://stellar.expert/explorer/futurenet/account/${VALID_ADDRESS}`,
  );
});

test("the x-kitewell-network header selects the network", async (t) => {
  const testnet = stubHorizon();
  const futurenet = stubHorizon();
  const { get } = await boot(t, {
    horizon: { TESTNET: testnet.server, FUTURENET: futurenet.server },
  });

  const { status } = await get(`/api/account/${VALID_ADDRESS}`, {
    "x-kitewell-network": "futurenet",
  });

  assert.equal(status, 200);
  assert.deepEqual(futurenet.calls.loadAccount, [VALID_ADDRESS]);
  assert.deepEqual(testnet.calls.loadAccount, []);
});

test("GET /api/payments follows the selected network", async (t) => {
  const testnet = stubHorizon();
  const futurenet = stubHorizon();
  const { get } = await boot(t, {
    horizon: { TESTNET: testnet.server, FUTURENET: futurenet.server },
  });

  const { status, body } = await get(
    `/api/payments/${VALID_ADDRESS}?network=FUTURENET`,
  );

  assert.equal(status, 200);
  assert.equal(futurenet.calls.paymentsFor, VALID_ADDRESS);
  assert.equal(body.records[0].explorerUrl, "https://stellar.expert/explorer/futurenet/tx/abc");
});

test("an unsupported network is a 400 and never reaches Horizon", async (t) => {
  const testnet = stubHorizon();
  const futurenet = stubHorizon();
  const { get } = await boot(t, {
    horizon: { TESTNET: testnet.server, FUTURENET: futurenet.server },
  });

  const account = await get(`/api/account/${VALID_ADDRESS}?network=MAINNET`);
  const payments = await get(`/api/payments/${VALID_ADDRESS}?network=`);

  assert.equal(account.status, 400);
  assert.equal(account.body.error.code, "unsupported_network");
  assert.match(account.body.error.message, /Unsupported network "MAINNET"/);
  assert.equal(payments.status, 200); // blank means Testnet, not an error
  assert.deepEqual(testnet.calls.loadAccount, []);
  assert.equal(testnet.calls.paymentsFor, VALID_ADDRESS);
  assert.deepEqual(futurenet.calls.loadAccount, []);
});

test("a Futurenet 404 keeps Horizon's not-found status", async (t) => {
  const error = Object.assign(new Error("Resource Missing"), {
    response: { status: 404 },
  });
  const testnet = stubHorizon();
  const futurenet = stubHorizon({ fail: error });
  const { get } = await boot(t, {
    horizon: { TESTNET: testnet.server, FUTURENET: futurenet.server },
  });

  const { status, body } = await get(
    `/api/account/${VALID_ADDRESS}?network=FUTURENET`,
  );

  assert.equal(status, 404);
  assert.equal(
    body.error,
    "Account not found on Futurenet. Fund with Friendbot first.",
  );
});

const TESTNET_ID = "CCWLNS5HECRJ2GM3Q6JZZDV334ZXYO6EKZLFPLQRXO6SUDAKMS4U3E3X";
const FUTURENET_ID = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

/** Read `/api/network` from an app whose contracts all run `wasmHash`. */
async function networkInfo(t, env, path = "/api/network", headers = {}) {
  const wasmHash = Buffer.alloc(32, 0xab);
  const { xdr } = StellarSdk;
  const val = xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
    ext: new xdr.ExtensionPoint(0),
    contract: StellarSdk.Address.fromString(TESTNET_ID).toScAddress(),
    key: xdr.ScVal.scvLedgerKeyContractInstance(),
    durability: xdr.ContractDataDurability.persistent(),
    val: xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({
      executable: xdr.ContractExecutable.contractExecutableWasm(wasmHash),
      storage: null,
    })),
  }));
  const app = createApp({ env, rpc: {
    async getLedgerEntries() { return { entries: [{ val }] }; },
    async simulateRead() { throw new Error("not used"); },
  } });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers });
  return { status: response.status, body: await response.json() };
}

test("GET /api/network describes the selected network and its own contract", async (t) => {
  const env = testEnv({
    KITEWELL_CONTRACT_ID_TESTNET: TESTNET_ID,
    KITEWELL_CONTRACT_ID_FUTURENET: FUTURENET_ID,
  });
  const byDefault = await networkInfo(t, env);
  assert.equal(byDefault.body.network, "TESTNET");
  assert.equal(byDefault.body.horizonUrl, "https://horizon.test.invalid");
  assert.deepEqual(byDefault.body.contract, {
    kitewell: TESTNET_ID, status: "configured", wasmHash: "ab".repeat(32),
  });

  for (const [path, headers] of [
    ["/api/network?network=FUTURENET", {}],
    ["/api/network", { "x-kitewell-network": "FUTURENET" }],
  ]) {
    const { body } = await networkInfo(t, env, path, headers);
    assert.equal(body.network, "FUTURENET");
    assert.equal(body.horizonUrl, "https://horizon-futurenet.stellar.org");
    assert.equal(body.passphrase, StellarSdk.Networks.FUTURENET);
    assert.equal(body.contract.kitewell, FUTURENET_ID);
  }
  assert.equal((await networkInfo(t, env, "/api/network?network=MAINNET")).status, 400);
});

test("KITEWELL_CONTRACT_ID belongs to the server's default network only", async (t) => {
  const env = testEnv({ NETWORK: "FUTURENET", KITEWELL_CONTRACT_ID: FUTURENET_ID });
  assert.equal((await networkInfo(t, env)).body.contract.kitewell, FUTURENET_ID);
  const testnet = await networkInfo(t, env, "/api/network?network=TESTNET");
  assert.deepEqual(testnet.body.contract, { kitewell: null, status: "not_deployed", wasmHash: null });
});

test("the variable that names the network wins, with a warning", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const env = testEnv({ KITEWELL_CONTRACT_ID: FUTURENET_ID, KITEWELL_CONTRACT_ID_TESTNET: TESTNET_ID });
  assert.equal((await networkInfo(t, env)).body.contract.kitewell, TESTNET_ID);
  assert.match(warn.mock.calls[0].arguments[0], /KITEWELL_CONTRACT_ID_TESTNET/);
});

test("two networks may use the same contract id", async (t) => {
  const env = testEnv({ KITEWELL_CONTRACT_ID_TESTNET: TESTNET_ID, KITEWELL_CONTRACT_ID_FUTURENET: TESTNET_ID });
  assert.equal((await networkInfo(t, env, "/api/network?network=FUTURENET")).body.contract.kitewell, TESTNET_ID);
});

for (const name of ["KITEWELL_CONTRACT_ID", "KITEWELL_CONTRACT_ID_TESTNET", "KITEWELL_CONTRACT_ID_FUTURENET"]) {
  test(`an invalid ${name} stops startup and is named`, () => {
    assert.throws(() => createApp({ env: testEnv({ [name]: VALID_ADDRESS }) }), new RegExp(`Invalid ${name} `));
  });
}
