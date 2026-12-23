import { describe, expect, it } from "vitest";
import { createInflightStore } from "./inflightStore";

const ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const OTHER = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_C = "c".repeat(64);
const PASSPHRASE = "Test SDF Network ; September 2015";

function memoryStorage(seed = {}) {
  const data = { ...seed };
  return {
    getItem(key) {
      return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null;
    },
    setItem(key, value) {
      data[key] = String(value);
    },
    removeItem(key) {
      delete data[key];
    },
    data,
  };
}

function entry(hash, extra = {}) {
  return {
    hash,
    networkPassphrase: PASSPHRASE,
    networkId: "testnet",
    sourceAccount: ACCOUNT,
    label: "payment",
    operationKinds: ["payment"],
    fingerprint: "payment:1",
    deadlineMs: 5_000,
    ...extra,
  };
}

describe("createInflightStore", () => {
  it("records a submission before it is sent", async () => {
    const storage = memoryStorage();
    const store = createInflightStore({ storage, now: () => 1_000 });
    const order = [];

    store.recordBeforeSend(entry(HASH_A));
    order.push(store.visible({ sourceAccount: ACCOUNT, networkPassphrase: PASSPHRASE })[0].hash);
    order.push("send");

    expect(order).toEqual([HASH_A, "send"]);
    expect(JSON.parse(storage.getItem("kitewell.inflight.v1")).records[0].state).toBe("pending");
  });

  it("reconciles a reloaded record through the status loader", async () => {
    const storage = memoryStorage();
    const first = createInflightStore({ storage, now: () => 1_000 });
    first.recordBeforeSend(entry(HASH_A));

    const reloaded = createInflightStore({
      storage,
      now: () => 2_000,
      loadTransaction: async (hash) => {
        expect(hash).toBe(HASH_A);
        return { successful: true, result_codes: { transaction: "tx_success", operations: [] } };
      },
    });

    const rows = await reloaded.reconcile({
      sourceAccount: ACCOUNT,
      networkPassphrase: PASSPHRASE,
    });
    expect(rows[0].state).toBe("success");
  });

  it("expires a record whose deadline passed with no ledger result", async () => {
    const store = createInflightStore({
      storage: memoryStorage(),
      now: () => 9_000,
      loadTransaction: async () => {
        const error = new Error("missing");
        error.response = { status: 404 };
        throw error;
      },
    });
    store.recordBeforeSend(entry(HASH_A, { deadlineMs: 1_000 }));

    const rows = await store.reconcile({ sourceAccount: ACCOUNT });
    expect(rows[0].state).toBe("expired");
  });

  it("bounds stored records by count and age", () => {
    let now = 10_000;
    const store = createInflightStore({
      storage: memoryStorage(),
      now: () => now,
      maxRecords: 2,
      maxAgeMs: 5_000,
    });
    store.recordBeforeSend(entry(HASH_A));
    now = 11_000;
    store.recordBeforeSend(entry(HASH_B));
    now = 12_000;
    store.recordBeforeSend(entry(HASH_C));
    expect(store.listAll().map((record) => record.hash)).toEqual([HASH_C, HASH_B]);

    now = 20_000;
    store.recordBeforeSend(entry(HASH_A));
    expect(store.listAll().map((record) => record.hash)).toEqual([HASH_A]);
  });

  it("discards corrupt stored data without throwing", () => {
    const storage = memoryStorage({ "kitewell.inflight.v1": "{not json" });
    const store = createInflightStore({ storage, now: () => 1_000 });
    expect(store.listAll()).toEqual([]);
    expect(storage.getItem("kitewell.inflight.v1")).toBeNull();
  });

  it("hides another account's records and keeps them after disconnect", () => {
    const store = createInflightStore({ storage: memoryStorage(), now: () => 1_000 });
    store.recordBeforeSend(entry(HASH_A));
    store.recordBeforeSend(entry(HASH_B, { sourceAccount: OTHER }));

    expect(store.visible({ sourceAccount: ACCOUNT }).map((record) => record.hash)).toEqual([HASH_A]);
    expect(store.visible({ sourceAccount: null })).toEqual([]);
    expect(store.listAll()).toHaveLength(2);
  });

  it("keeps a record when the status loader reports a fee-bump wrapper", async () => {
    const store = createInflightStore({
      storage: memoryStorage(),
      now: () => 1_000,
      loadTransaction: async () => ({
        successful: true,
        fee_bump_transaction: { hash: "d".repeat(64) },
        result_codes: { transaction: "tx_success", operations: [] },
      }),
    });
    store.recordBeforeSend(entry(HASH_A));
    const rows = await store.reconcile({ sourceAccount: ACCOUNT });
    expect(rows[0].state).toBe("success");
  });

  it("stores an envelope only after the user opts in", () => {
    const store = createInflightStore({ storage: memoryStorage(), now: () => 1_000 });
    store.recordBeforeSend(entry(HASH_A, { envelopeXdr: "AAAA" }));
    expect(store.listAll()[0].envelopeXdr).toBeNull();

    store.setKeepEnvelopes(true);
    store.recordBeforeSend(entry(HASH_B, { envelopeXdr: "BBBB" }));
    expect(store.listAll().find((record) => record.hash === HASH_B).envelopeXdr).toBe("BBBB");
  });
});
