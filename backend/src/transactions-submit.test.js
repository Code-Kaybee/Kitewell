import test from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { createApp } from "./app.js";
import { createMemoryStore } from "./store/memoryStore.js";
import { readAuditEntries } from "./auditLog.js";

const CONTRACT_ID = "CCWLNS5HECRJ2GM3Q6JZZDV334ZXYO6EKZLFPLQRXO6SUDAKMS4U3E3X";
const PASSPHRASE = StellarSdk.Networks.TESTNET;

test.beforeEach((t) => t.mock.method(console, "log", () => {}));

function classicEnvelope({
  source = StellarSdk.Keypair.random(),
  destination = StellarSdk.Keypair.random().publicKey(),
  timeout = 180,
  maxTime,
} = {}) {
  const builder = new StellarSdk.TransactionBuilder(
    new StellarSdk.Account(source.publicKey(), "1"),
    { fee: StellarSdk.BASE_FEE, networkPassphrase: PASSPHRASE },
  )
    .addOperation(
      StellarSdk.Operation.payment({
        destination,
        asset: StellarSdk.Asset.native(),
        amount: "1.0000000",
      }),
    );
  if (maxTime !== undefined) builder.setTimebounds(0, maxTime);
  else builder.setTimeout(timeout);
  const tx = builder.build();
  tx.sign(source);
  return { tx, xdr: tx.toXDR(), hash: tx.hash().toString("hex"), source };
}

function sorobanEnvelope() {
  const source = StellarSdk.Keypair.random();
  const tx = new StellarSdk.TransactionBuilder(
    new StellarSdk.Account(source.publicKey(), "1"),
    { fee: StellarSdk.BASE_FEE, networkPassphrase: PASSPHRASE },
  )
    .addOperation(new StellarSdk.Contract(CONTRACT_ID).call("lab_name"))
    .setTimeout(180)
    .build();
  tx.sign(source);
  return { tx, xdr: tx.toXDR(), hash: tx.hash().toString("hex"), source };
}

function notFound() {
  return Object.assign(new Error("Not Found"), { response: { status: 404 } });
}

function stubHorizon({ submit, transactionStatus } = {}) {
  const state = { submitted: [], statusCalls: 0 };
  const server = {
    async loadAccount() {
      throw notFound();
    },
    async submitTransaction(tx) {
      state.submitted.push(typeof tx === "string" ? tx : tx.toXDR());
      if (submit) return submit(tx, state);
      const hash = typeof tx === "string"
        ? tx
        : tx.hash().toString("hex");
      return {
        hash,
        ledger: 5,
        successful: true,
        result_codes: { transaction: "tx_success" },
      };
    },
    transactions() {
      return {
        transaction(hash) {
          return {
            async call() {
              state.statusCalls += 1;
              if (transactionStatus) return transactionStatus(hash, state);
              throw notFound();
            },
          };
        },
      };
    },
  };
  return { server, state };
}

function stubRpc({ send, getTransactionStatus } = {}) {
  const state = { sent: [], getCalls: 0 };
  const client = {
    simulateRead: async () => ({ value: null }),
    async sendTransaction(tx) {
      state.sent.push(tx);
      if (send) return send(tx, state);
      return {
        status: "PENDING",
        hash: tx.hash().toString("hex"),
      };
    },
    async getTransaction(hash) {
      state.getCalls += 1;
      if (getTransactionStatus) return getTransactionStatus(hash, state);
      return { status: "NOT_FOUND" };
    },
  };
  return { client, state };
}

async function boot(t, { horizon = stubHorizon(), rpc = stubRpc(), store = createMemoryStore(), env = {} } = {}) {
  const app = createApp({
    horizon: horizon.server,
    rpc: rpc.client,
    env: {
      NETWORK: "TESTNET",
      HORIZON_URL: "https://horizon.test.invalid",
      RATE_LIMIT_MAX: "1000",
      ...env,
    },
    store,
    transactions: { autoReconcile: false, pollIntervalMs: 10 },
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
  const call = async (method, path, { body, headers: extraHeaders = {} } = {}) => {
    const headers = { ...extraHeaders };
    if (body !== undefined) headers["Content-Type"] = "application/json";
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
  return { call, app, store, horizon, rpc };
}

test("POST /api/transactions submits once, stores the record and audits it", async (t) => {
  const horizon = stubHorizon();
  const { call, store } = await boot(t, { horizon });
  const { xdr, hash } = classicEnvelope();

  const first = await call("POST", "/api/transactions", {
    body: { envelopeXdr: xdr, network: "TESTNET" },
  });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.hash, hash);
  assert.equal(first.body.state, "success");
  assert.equal(first.body.kind, "classic");
  assert.equal(first.body.ledger, 5);
  assert.equal(horizon.state.submitted.length, 1);

  // Same envelope again returns the stored record without resubmitting.
  const second = await call("POST", "/api/transactions", {
    body: { envelopeXdr: xdr, network: "TESTNET" },
  });
  assert.equal(second.status, 200);
  assert.equal(second.body.hash, hash);
  assert.equal(horizon.state.submitted.length, 1);

  const entries = await readAuditEntries(store, { limit: 50 });
  const submitEntries = entries.filter((entry) => entry.action === "transaction.submit");
  assert.equal(submitEntries.length, 1);
  assert.equal(submitEntries[0].outcome, "success");
  assert.equal(submitEntries[0].params.hash, hash);
  assert.equal(JSON.stringify(submitEntries[0].params).includes(xdr), false);
});

test("Idempotency-Key binds to one envelope and conflicts with another", async (t) => {
  const horizon = stubHorizon();
  const { call } = await boot(t, { horizon });
  const firstEnvelope = classicEnvelope();
  const secondEnvelope = classicEnvelope();

  const first = await call("POST", "/api/transactions", {
    body: { envelopeXdr: firstEnvelope.xdr, network: "TESTNET" },
    headers: { "Idempotency-Key": "order-123" },
  });
  assert.equal(first.status, 200);
  const replay = await call("POST", "/api/transactions", {
    body: { envelopeXdr: firstEnvelope.xdr, network: "TESTNET" },
    headers: { "Idempotency-Key": "order-123" },
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.hash, firstEnvelope.hash);

  const conflict = await call("POST", "/api/transactions", {
    body: { envelopeXdr: secondEnvelope.xdr, network: "TESTNET" },
    headers: { "Idempotency-Key": "order-123" },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, "IDEMPOTENCY_CONFLICT");
  assert.equal(horizon.state.submitted.length, 1);

  const badKey = await call("POST", "/api/transactions", {
    body: { envelopeXdr: secondEnvelope.xdr, network: "TESTNET" },
    headers: { "Idempotency-Key": "x".repeat(300) },
  });
  assert.equal(badKey.status, 400);
  assert.equal(badKey.body.error.code, "INVALID_IDEMPOTENCY_KEY");
});

test("envelope validation rejects oversize, unsigned, malformed, wrong-network and expired envelopes before upstream", async (t) => {
  const horizon = stubHorizon();
  const { call } = await boot(t, { horizon });

  const unsignedSource = StellarSdk.Keypair.random();
  const unsignedTx = new StellarSdk.TransactionBuilder(
    new StellarSdk.Account(unsignedSource.publicKey(), "1"),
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

  const cases = [
    [{ envelopeXdr: unsignedTx.toXDR(), network: "TESTNET" }, 400, "UNSIGNED_ENVELOPE"],
    [{ envelopeXdr: "not-xdr", network: "TESTNET" }, 400, "INVALID_XDR"],
    [{ envelopeXdr: Buffer.alloc(100_100).toString("base64"), network: "TESTNET" }, 413, "ENVELOPE_TOO_LARGE"],
    [{ envelopeXdr: classicEnvelope().xdr, network: "FUTURENET" }, 400, "NETWORK_MISMATCH"],
    [{ envelopeXdr: classicEnvelope().xdr, network: "PUBLIC" }, 400, "UNSUPPORTED_NETWORK"],
    [{
      envelopeXdr: classicEnvelope({ maxTime: Math.floor(Date.now() / 1000) - 60 }).xdr,
      network: "TESTNET",
    }, 400, "TRANSACTION_EXPIRED"],
    [{ network: "TESTNET" }, 400, "MISSING_XDR"],
  ];
  for (const [body, status, code] of cases) {
    const result = await call("POST", "/api/transactions", { body });
    assert.equal(result.status, status, JSON.stringify(result.body));
    assert.equal(result.body.error.code, code);
  }
  assert.equal(horizon.state.submitted.length, 0);
});

test("concurrent duplicate POSTs result in one upstream submission", async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const horizon = stubHorizon({
    async submit(tx) {
      calls += 1;
      await gate;
      return {
        hash: tx.hash().toString("hex"),
        ledger: 9,
        successful: true,
        result_codes: { transaction: "tx_success" },
      };
    },
  });
  const { call } = await boot(t, { horizon });
  const { xdr, hash } = classicEnvelope();
  const posts = Array.from({ length: 4 }, () =>
    call("POST", "/api/transactions", { body: { envelopeXdr: xdr, network: "TESTNET" } }),
  );
  await new Promise((resolve) => setTimeout(resolve, 30));
  release();
  const results = await Promise.all(posts);
  assert.equal(calls, 1);
  assert.equal(horizon.state.submitted.length, 1);
  for (const result of results) {
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.hash, hash);
  }
});

test("ambiguous outcomes stay pending and the reconciler resolves them after restart", async (t) => {
  const store = createMemoryStore();
  store.__keepOpen = true;
  const ambiguousHorizon = stubHorizon({
    async submit() {
      throw Object.assign(new Error("Gateway Timeout"), { response: { status: 504 } });
    },
  });
  const firstApp = await boot(t, { horizon: ambiguousHorizon, store });
  const { xdr, hash } = classicEnvelope();
  const accepted = await firstApp.call("POST", "/api/transactions", {
    body: { envelopeXdr: xdr, network: "TESTNET" },
  });
  assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
  assert.equal(accepted.body.state, "pending");

  // Simulate a restart: a new app/service on the same store.
  const resolvingHorizon = stubHorizon({
    transactionStatus() {
      return {
        hash,
        ledger: 12,
        successful: true,
        created_at: "2026-12-01T00:00:00Z",
        fee_charged: "100",
        result_codes: { transaction: "tx_success" },
      };
    },
  });
  const restarted = await boot(t, { horizon: resolvingHorizon, store });
  const reconciled = await restarted.app.locals.transactionService.reconcilePending();
  assert.equal(reconciled.length, 1);
  assert.equal(reconciled[0].state, "success");
  assert.equal(reconciled[0].ledger, 12);

  const status = await restarted.call("GET", `/api/transactions/${hash}?network=TESTNET`);
  assert.equal(status.status, 200);
  assert.equal(status.body.status, "success");
  assert.equal(status.body.sources[0], "store");

  const entries = await readAuditEntries(store, { limit: 50 });
  assert.ok(entries.some((entry) => entry.action === "transaction.reconcile" && entry.outcome === "success"));
  await store.close();
});

test("tx_bad_seq on a resubmission that already landed resolves to success", async (t) => {
  const { xdr, hash } = classicEnvelope();
  const horizon = stubHorizon({
    async submit() {
      throw Object.assign(new Error("Transaction Failed"), {
        response: {
          status: 400,
          data: {
            title: "Transaction Failed",
            result_codes: { transaction: "tx_bad_seq" },
          },
        },
      });
    },
    transactionStatus() {
      return { hash, ledger: 21, successful: true, result_codes: { transaction: "tx_success" } };
    },
  });
  const { call } = await boot(t, { horizon });
  const result = await call("POST", "/api/transactions", {
    body: { envelopeXdr: xdr, network: "TESTNET" },
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.state, "success");
  assert.equal(result.body.ledger, 21);
});

test("definitive Horizon rejection returns the unified error with result codes preserved", async (t) => {
  const horizon = stubHorizon({
    async submit() {
      throw Object.assign(new Error("Transaction failed"), {
        response: {
          status: 400,
          data: {
            title: "Transaction Failed",
            detail: "op_underfunded",
            result_codes: { transaction: "tx_failed", operations: ["op_underfunded"] },
          },
        },
      });
    },
  });
  const { call } = await boot(t, { horizon });
  const { xdr } = classicEnvelope();
  const result = await call("POST", "/api/transactions", {
    body: { envelopeXdr: xdr, network: "TESTNET" },
  });
  assert.equal(result.status, 400);
  assert.equal(result.body.error.code, "TRANSACTION_REJECTED");
  assert.deepEqual(result.body.error.resultCodes, {
    transaction: "tx_failed",
    operations: ["op_underfunded"],
  });
  assert.equal(result.body.transaction.state, "failed");
});

test("Soroban envelopes go to RPC, classify correctly and reconcile TRY_AGAIN_LATER", async (t) => {
  let attempts = 0;
  const rpc = stubRpc({
    async send(tx) {
      attempts += 1;
      if (attempts === 1) {
        return { status: "TRY_AGAIN_LATER", hash: tx.hash().toString("hex") };
      }
      return { status: "SUCCESS", hash: tx.hash().toString("hex"), ledger: 33 };
    },
    async getTransactionStatus(hash) {
      return { status: "SUCCESS", ledger: 44, createdAt: 1_700_000_000, returnValue: null, diagnosticEventsXdr: ["eA=="] };
    },
  });
  const horizon = stubHorizon();
  const { call, app } = await boot(t, { horizon, rpc });
  const { xdr, hash } = sorobanEnvelope();

  const pending = await call("POST", "/api/transactions", {
    body: { envelopeXdr: xdr, network: "TESTNET" },
  });
  assert.equal(pending.status, 202, JSON.stringify(pending.body));
  assert.equal(pending.body.kind, "soroban");
  assert.equal(pending.body.state, "pending");
  assert.equal(horizon.state.submitted.length, 0);
  assert.equal(rpc.state.sent.length, 1);

  const reconciled = await app.locals.transactionService.reconcilePending();
  assert.equal(reconciled.length, 1);
  assert.equal(reconciled[0].state, "success");
  assert.equal(reconciled[0].ledger, 44);
  assert.equal(reconciled[0].soroban.diagnosticSummary, "1 diagnostic event");

  const second = sorobanEnvelope();
  const success = await call("POST", "/api/transactions", {
    body: { envelopeXdr: second.xdr, network: "TESTNET" },
  });
  assert.equal(success.status, 200, JSON.stringify(success.body));
  assert.equal(success.body.state, "success");
  assert.equal(success.body.ledger, 33);
  assert.notEqual(second.hash, hash);
});
