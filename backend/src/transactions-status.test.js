import test from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { createApp } from "./app.js";
import { createMemoryStore } from "./store/memoryStore.js";
import { createTransactionService } from "./transactionService.js";

const PASSPHRASE = StellarSdk.Networks.TESTNET;
const HASH = "a".repeat(64);

test.beforeEach((t) => t.mock.method(console, "log", () => {}));

function notFound() {
  return Object.assign(new Error("Not Found"), { response: { status: 404 } });
}

function record(overrides = {}) {
  return {
    hash: HASH,
    ledger: 7,
    successful: true,
    created_at: "2026-12-01T00:00:00Z",
    fee_charged: "100",
    result_codes: { transaction: "tx_success" },
    ...overrides,
  };
}

async function boot(t, { horizonStatus, horizonSubmit, rpcStatus, store = createMemoryStore(), transactionOptions = {} } = {}) {
  const horizonState = { calls: 0, submitCalls: 0 };
  const rpcState = { calls: 0 };
  const horizon = {
    async loadAccount() {
      throw notFound();
    },
    async submitTransaction(tx) {
      horizonState.submitCalls += 1;
      if (horizonSubmit) return horizonSubmit(tx);
      return { hash: tx.hash().toString("hex"), ledger: 3, successful: true, result_codes: { transaction: "tx_success" } };
    },
    transactions() {
      return {
        transaction() {
          return {
            async call() {
              horizonState.calls += 1;
              if (horizonStatus) return horizonStatus(horizonState);
              throw notFound();
            },
          };
        },
      };
    },
  };
  const rpc = {
    simulateRead: async () => ({ value: null }),
    async sendTransaction(tx) {
      return { status: "PENDING", hash: tx.hash().toString("hex") };
    },
    async getTransaction() {
      rpcState.calls += 1;
      if (rpcStatus) return rpcStatus(rpcState);
      return { status: "NOT_FOUND" };
    },
  };
  const app = createApp({
    horizon,
    rpc,
    env: { NETWORK: "TESTNET", RATE_LIMIT_MAX: "1000" },
    store,
    transactions: { autoReconcile: false, pollIntervalMs: 10, ...transactionOptions },
  });
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, () => resolve(listener));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    app.locals.closeBackground?.();
    await new Promise((resolve) => server.close(resolve));
    if (!store.__keepOpen) await store.close();
  });
  const call = async (method, path, { body } = {}) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: response.status, body: parsed };
  };
  return { call, app, store, horizonState, rpcState };
}

function signedEnvelope() {
  const source = StellarSdk.Keypair.random();
  const tx = new StellarSdk.TransactionBuilder(
    new StellarSdk.Account(source.publicKey(), "1"),
    { fee: StellarSdk.BASE_FEE, networkPassphrase: PASSPHRASE },
  )
    .addOperation(
      StellarSdk.Operation.payment({
        destination: StellarSdk.Keypair.random().publicKey(),
        asset: StellarSdk.Asset.native(),
        amount: "1.0000000",
      }),
    )
    .setTimeout(180)
    .build();
  tx.sign(source);
  return { xdr: tx.toXDR(), hash: tx.hash().toString("hex") };
}

test("stored submission record is consulted first and final states are cached", async (t) => {
  const horizonStatus = () => record();
  const { call, horizonState, rpcState } = await boot(t, { horizonStatus });
  const { xdr, hash } = signedEnvelope();
  const submitted = await call("POST", "/api/transactions", {
    body: { envelopeXdr: xdr, network: "TESTNET" },
  });
  assert.equal(submitted.status, 200);

  const status = await call("GET", `/api/transactions/${hash}?network=TESTNET`);
  assert.equal(status.status, 200);
  assert.equal(status.body.status, "success");
  assert.deepEqual(status.body.sources, ["store"]);
  assert.equal(horizonState.calls, 0);
  assert.equal(rpcState.calls, 0);
  assert.equal(status.body.ledger, 3);
  assert.equal(status.body.resultCodes.transaction, "tx_success");
});

test("status merges sources: RPC NOT_FOUND does not override Horizon success", async (t) => {
  const { call } = await boot(t, {
    horizonStatus: () => record({ ledger: 55 }),
    rpcStatus: () => ({ status: "NOT_FOUND" }),
  });
  const status = await call("GET", `/api/transactions/${HASH}?network=TESTNET`);
  assert.equal(status.status, 200);
  assert.equal(status.body.status, "success");
  assert.equal(status.body.ledger, 55);
  assert.ok(status.body.sources.includes("horizon"));
  assert.equal(status.body.sources.includes("rpc"), false);
  assert.equal(status.body.feeCharged, "100");
  assert.equal(status.body.closeTime, "2026-12-01T00:00:00.000Z");
});

test("unknown hash reports unknown with no answering sources", async (t) => {
  const { call } = await boot(t, {});
  const status = await call("GET", `/api/transactions/${HASH}?network=TESTNET`);
  assert.equal(status.status, 200);
  assert.equal(status.body.status, "unknown");
  assert.deepEqual(status.body.sources, []);
  assert.deepEqual(status.body.resultCodes, { transaction: null, operations: [] });
});

test("final states are cached, pending and unknown are not", async (t) => {
  let answer = null;
  const { call, horizonState } = await boot(t, {
    horizonStatus: () => {
      if (!answer) throw notFound();
      return answer;
    },
  });
  // Unknown is not cached.
  const first = await call("GET", `/api/transactions/${HASH}?network=TESTNET`);
  assert.equal(first.body.status, "unknown");
  answer = record();
  const second = await call("GET", `/api/transactions/${HASH}?network=TESTNET`);
  assert.equal(second.body.status, "success");
  const callsAfterSuccess = horizonState.calls;
  const third = await call("GET", `/api/transactions/${HASH}?network=TESTNET`);
  assert.equal(third.body.status, "success");
  assert.equal(horizonState.calls, callsAfterSuccess);
});

test("pending stored record resolves through GET and reports both sources", async (t) => {
  const store = createMemoryStore();
  store.__keepOpen = true;
  const { xdr, hash } = signedEnvelope();
  const firstBoot = await boot(t, {
    store,
    horizonSubmit() {
      throw Object.assign(new Error("503"), { response: { status: 503 } });
    },
  });
  const pending = await firstBoot.call("POST", "/api/transactions", {
    body: { envelopeXdr: xdr, network: "TESTNET" },
  });
  assert.equal(pending.status, 202);
  await firstBoot.app.locals.closeBackground?.();

  const { call } = await boot(t, { store, horizonStatus: () => record({ ledger: 88 }) });
  const status = await call("GET", `/api/transactions/${hash}?network=TESTNET`);
  assert.equal(status.body.status, "success");
  assert.equal(status.body.ledger, 88);
  assert.deepEqual(status.body.sources, ["store", "horizon"]);
  const stored = await call("GET", `/api/transactions/${hash}?network=TESTNET`);
  assert.deepEqual(stored.body.sources, ["store"]);
  await store.close();
});

test("long-poll waits for a final state and shares one upstream poller", async (t) => {
  let statusCalls = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const horizonStatus = async () => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    statusCalls += 1;
    try {
      if (statusCalls < 3) throw notFound();
      return record({ ledger: 99 });
    } finally {
      inFlight -= 1;
    }
  };
  const { call, horizonState } = await boot(t, { horizonStatus });
  const [first, second] = await Promise.all([
    call("GET", `/api/transactions/${HASH}?network=TESTNET&wait=2`),
    call("GET", `/api/transactions/${HASH}?network=TESTNET&wait=2`),
  ]);
  assert.equal(first.body.status, "success");
  assert.equal(second.body.status, "success");
  assert.equal(first.body.ledger, 99);
  assert.equal(maxInFlight, 1);
  // One poller serialises upstream reads for both waiters.
  assert.ok(horizonState.calls <= 4, `expected shared poller, got ${horizonState.calls} calls`);
});

test("long-poll resolves at its wait bound when the transaction never appears", async (t) => {
  const { call } = await boot(t, {});
  const started = Date.now();
  const result = await call("GET", `/api/transactions/${HASH}?network=TESTNET&wait=0.05`);
  const elapsed = Date.now() - started;
  assert.equal(result.body.status, "unknown");
  assert.ok(elapsed >= 30, `wait returned too early (${elapsed} ms)`);
  assert.ok(elapsed < 2000, `wait was not bounded (${elapsed} ms)`);
});

test("invalid hash, wait and network return the unified error shape", async (t) => {
  const { call } = await boot(t, {});
  const badHash = await call("GET", "/api/transactions/not-a-hash?network=TESTNET");
  assert.equal(badHash.status, 400);
  assert.equal(badHash.body.error.code, "INVALID_TRANSACTION_HASH");
  const badWait = await call("GET", `/api/transactions/${HASH}?network=TESTNET&wait=-1`);
  assert.equal(badWait.status, 400);
  assert.equal(badWait.body.error.code, "INVALID_WAIT");
  const badNetwork = await call("GET", `/api/transactions/${HASH}?network=PUBLIC`);
  assert.equal(badNetwork.status, 400);
  assert.equal(badNetwork.body.error.code, "UNSUPPORTED_NETWORK");
});

test("Soroban status comes from RPC with return value and diagnostic summary", async (t) => {
  const rpcStatus = () => ({
    status: "SUCCESS",
    ledger: 123,
    createdAt: 1_700_000_000,
    returnValue: null,
    diagnosticEventsXdr: ["eA=="],
  });
  const { app, store } = await boot(t, { rpcStatus });
  const service = app.locals.transactionService;
  assert.ok(service instanceof Object);
  const status = await service.getStatus({ hash: HASH, network: "TESTNET" });
  assert.equal(status.status, "success");
  assert.deepEqual(status.sources, ["rpc"]);
  assert.equal(status.soroban.diagnosticSummary, "1 diagnostic event");
  assert.equal(status.closeTime, new Date(1_700_000_000_000).toISOString());
  void store;
  void createTransactionService;
});
