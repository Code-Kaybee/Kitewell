import test from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";

import { createApp } from "./app.js";
import { createMemoryStore } from "./store/memoryStore.js";
import { migrate } from "./store/migrate.js";
import { eventIndexKey } from "./indexerDecode.js";

const ALICE = StellarSdk.Keypair.random().publicKey();
const BOB = StellarSdk.Keypair.random().publicKey();

test.beforeEach((t) => {
  t.mock.method(console, "log", () => {});
});

async function seedStore() {
  const store = createMemoryStore();
  await migrate(store);
  const rows = [
    {
      id: "e1",
      kind: "register",
      ledger: 10,
      address: ALICE,
      payload: { name: "alice", isNew: true },
    },
    {
      id: "e2",
      kind: "paused",
      ledger: 11,
      address: null,
      payload: { paused: true },
    },
    {
      id: "e3",
      kind: "register",
      ledger: 12,
      address: BOB,
      payload: { name: "bob", isNew: true },
    },
  ];
  for (const row of rows) {
    await store.put(`event:${row.id}`, row);
    await store.put(eventIndexKey(row.ledger, row.id), row.id);
  }
  return store;
}

async function withServer(store, fn) {
  const app = createApp({
    store,
    env: {
      NETWORK: "TESTNET",
      HORIZON_URL: "https://horizon.test.invalid",
      FRIENDBOT_URL: "https://friendbot.test.invalid",
      EXPLORER_BASE: "https://explorer.test.invalid",
      SOROBAN_RPC_URL: "https://soroban.test.invalid",
    },
    horizon: {
      loadAccount: async () => {
        throw new Error("unused");
      },
    },
  });
  const server = app.listen(0);
  const { port } = server.address();
  try {
    await fn(port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("GET /api/registry/events filters and pages in ledger order", async () => {
  const store = await seedStore();
  await withServer(store, async (port) => {
    const all = await fetch(`http://127.0.0.1:${port}/api/registry/events?limit=2`);
    const first = await all.json();
    assert.equal(all.status, 200);
    assert.deepEqual(
      first.records.map((row) => row.id),
      ["e1", "e2"],
    );
    assert.ok(first.nextCursor);

    const page2 = await fetch(
      `http://127.0.0.1:${port}/api/registry/events?limit=2&cursor=${encodeURIComponent(first.nextCursor)}`,
    );
    const second = await page2.json();
    assert.deepEqual(
      second.records.map((row) => row.id),
      ["e3"],
    );

    const filtered = await fetch(
      `http://127.0.0.1:${port}/api/registry/events?kind=register&address=${ALICE}`,
    );
    const body = await filtered.json();
    assert.deepEqual(
      body.records.map((row) => row.id),
      ["e1"],
    );
  });
});
