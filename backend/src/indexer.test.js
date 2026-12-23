import test from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";

import { createMemoryStore } from "./store/memoryStore.js";
import { migrate } from "./store/migrate.js";
import { createIndexer, listRegistryEvents } from "./indexer.js";

const CONTRACT_ID =
  "CCWLNS5HECRJ2GM3Q6JZZDV334ZXYO6EKZLFPLQRXO6SUDAKMS4U3E3X";
const ALICE = StellarSdk.Keypair.random().publicKey();
const BOB = StellarSdk.Keypair.random().publicKey();

function registerEvent(id, ledger, address, name, isNew = true) {
  return {
    id,
    ledger,
    txHash: `tx-${id}`,
    topic: ["register", address],
    value: [name, isNew],
  };
}

function scriptedRpc(pages) {
  const calls = [];
  let index = 0;
  return {
    calls,
    async getLatestLedger() {
      return { sequence: 500 };
    },
    async getEvents(request) {
      calls.push({ ...request });
      if (pages.failOnce) {
        pages.failOnce = false;
        throw new Error("rpc unavailable");
      }
      const page = pages[Math.min(index, pages.length - 1)] || {
        events: [],
        cursor: request.cursor || "cursor-end",
      };
      if (index < pages.length) index += 1;
      return page;
    },
  };
}

async function openMemory() {
  const store = createMemoryStore();
  await migrate(store);
  return store;
}

test("catch-up pages until the RPC is exhausted and stores the cursor", async () => {
  const store = await openMemory();
  const rpc = scriptedRpc([
    {
      events: [
        registerEvent("e1", 10, ALICE, "alice"),
        registerEvent("e2", 10, BOB, "bob"),
      ],
      cursor: "c1",
    },
    { events: [], cursor: "c1" },
  ]);
  const indexer = createIndexer({
    store,
    rpc,
    contractId: CONTRACT_ID,
    startLedger: 10,
    pageLimit: 2,
  });

  const result = await indexer.catchUp();
  assert.equal(result.caughtUp, true);
  assert.equal((await store.get("event:e1")).payload.name, "alice");
  assert.equal(await store.get("indexer:cursor"), "c1");
  assert.equal(rpc.calls[0].startLedger, 10);
  assert.equal(rpc.calls[1].cursor, "c1");
});

test("replaying a page inserts nothing twice", async () => {
  const store = await openMemory();
  const page = {
    events: [registerEvent("e1", 11, ALICE, "alice")],
    cursor: "c-replay",
  };
  const rpc = scriptedRpc([page, page, { events: [], cursor: "c-replay" }]);
  const indexer = createIndexer({
    store,
    rpc,
    contractId: CONTRACT_ID,
    startLedger: 11,
  });

  await indexer.ingestPage();
  await store.delete("indexer:cursor");
  await indexer.ingestPage();

  const listed = await listRegistryEvents(store, { limit: 10 });
  assert.equal(listed.records.length, 1);
  assert.equal(listed.records[0].id, "e1");
});

test("a crash between fetch and commit leaves the cursor unchanged", async () => {
  const store = await openMemory();
  const rpc = scriptedRpc([
    {
      events: [registerEvent("e9", 12, ALICE, "alice")],
      cursor: "c-crash",
    },
  ]);
  const indexer = createIndexer({
    store,
    rpc,
    contractId: CONTRACT_ID,
    startLedger: 12,
    beforeCommit: async () => {
      throw new Error("killed before commit");
    },
  });

  await assert.rejects(() => indexer.ingestPage(), /killed before commit/);
  assert.equal(await store.get("indexer:cursor"), undefined);
  assert.equal(await store.get("event:e9"), undefined);
});

test("RPC errors back off without advancing the cursor", async () => {
  const store = await openMemory();
  const sleeps = [];
  let release;
  const blocked = new Promise((resolve) => {
    release = resolve;
  });
  let failed = false;
  const rpc = {
    calls: [],
    async getLatestLedger() {
      return { sequence: 1 };
    },
    async getEvents(request) {
      this.calls.push(request);
      if (!failed) {
        failed = true;
        throw new Error("rpc unavailable");
      }
      return { events: [], cursor: request.cursor || "c-ok" };
    },
  };

  const indexer = createIndexer({
    store,
    rpc,
    contractId: CONTRACT_ID,
    startLedger: 1,
    intervalMs: 5,
    sleep: async (ms) => {
      sleeps.push(ms);
      await blocked;
    },
  });

  const running = indexer.start();
  const started = Date.now();
  while (sleeps.length === 0 && Date.now() - started < 1000) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(await store.get("indexer:cursor"), undefined);
  assert.ok(sleeps[0] >= 500);
  release();
  await indexer.stop();
  await running;
});

test("decode failures are stored as unknown rows", async () => {
  const store = await openMemory();
  const rpc = scriptedRpc([
    {
      events: [
        {
          id: "bad-1",
          ledger: 15,
          txHash: "tx-bad",
          topic: ["register", "not-an-address"],
          value: ["mallory", true],
        },
      ],
      cursor: "c-bad",
    },
  ]);
  const indexer = createIndexer({
    store,
    rpc,
    contractId: CONTRACT_ID,
    startLedger: 15,
  });

  await indexer.ingestPage();
  const row = await store.get("event:bad-1");
  assert.equal(row.kind, "unknown");
  assert.deepEqual(row.topics, ["register", "not-an-address"]);
});

test("a changed contract id drops the old cursor", async () => {
  const store = await openMemory();
  await store.put("indexer:contract", "COLDCONTRACT");
  await store.put("indexer:cursor", "old-cursor");
  await store.put("event:old", { id: "old", kind: "register", ledger: 1 });
  const rpc = scriptedRpc([{ events: [], cursor: "fresh" }]);
  const indexer = createIndexer({
    store,
    rpc,
    contractId: CONTRACT_ID,
    startLedger: 9,
  });

  await indexer.ingestPage();
  assert.equal(rpc.calls[0].startLedger, 9);
  assert.equal(rpc.calls[0].cursor, undefined);
  assert.equal(await store.get("event:old"), undefined);
  assert.equal(await store.get("indexer:contract"), CONTRACT_ID);
});

test("projection records address, name, ledger, and removed flag", async () => {
  const store = await openMemory();
  const rpc = scriptedRpc([
    {
      events: [
        registerEvent("e1", 20, ALICE, "alice", true),
        registerEvent("e2", 21, ALICE, "alice-2", false),
      ],
      cursor: "c-proj",
    },
  ]);
  const indexer = createIndexer({
    store,
    rpc,
    contractId: CONTRACT_ID,
    startLedger: 20,
  });

  await indexer.ingestPage();
  assert.deepEqual(await store.get(`registry:${ALICE}`), {
    address: ALICE,
    name: "alice-2",
    registeredLedger: 20,
    removed: false,
  });
});
