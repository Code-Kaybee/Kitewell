import test from "node:test";
import assert from "node:assert/strict";

import { createMemoryStore } from "./store/memoryStore.js";
import { migrate, readVersion, CURRENT_SCHEMA_VERSION } from "./store/migrate.js";
import { SCHEMA_VERSION_KEY } from "./store/migrations/001_metadata.js";
import { StoreVersionError } from "./store/errors.js";

test("migrations apply in version order on an empty store", async () => {
  const store = createMemoryStore();
  try {
    assert.equal(readVersion(store), 0);
    const result = await migrate(store);
    assert.equal(result.from, 0);
    assert.equal(result.to, CURRENT_SCHEMA_VERSION);
    assert.deepEqual(result.applied, [1, 2]);
    assert.equal(store.get(SCHEMA_VERSION_KEY), CURRENT_SCHEMA_VERSION);
    assert.deepEqual(store.get("meta:schema_applied_at"), { created: true });
  } finally {
    await store.close();
  }
});

test("migrations are idempotent on a store that already has the metadata table", async () => {
  const store = createMemoryStore();
  try {
    await migrate(store);
    const second = await migrate(store);
    assert.deepEqual(second.applied, []);
    assert.equal(second.from, CURRENT_SCHEMA_VERSION);
    assert.equal(second.to, CURRENT_SCHEMA_VERSION);
  } finally {
    await store.close();
  }
});

test("a failed migration leaves the previous version intact", async () => {
  const store = createMemoryStore();
  try {
    await migrate(store);
    const failing = [
      ...Array.from({ length: CURRENT_SCHEMA_VERSION }, (_, index) => ({
        version: index + 1,
        name: `existing-${index + 1}`,
        async up() {},
      })),
      {
        version: CURRENT_SCHEMA_VERSION + 1,
        name: "boom",
        async up(tx) {
          tx.put("feature:partial", true);
          throw new Error("migration exploded");
        },
      },
    ];

    await assert.rejects(() => migrate(store, { migrations: failing }), /exploded/);
    assert.equal(readVersion(store), CURRENT_SCHEMA_VERSION);
    assert.equal(store.get("feature:partial"), undefined);
  } finally {
    await store.close();
  }
});

test("starting against a newer schema version refuses to run", async () => {
  const store = createMemoryStore();
  try {
    store.put(SCHEMA_VERSION_KEY, CURRENT_SCHEMA_VERSION + 5);
    await assert.rejects(
      () => migrate(store),
      (err) => err instanceof StoreVersionError && /newer than this backend/.test(err.message),
    );
    assert.equal(readVersion(store), CURRENT_SCHEMA_VERSION + 5);
  } finally {
    await store.close();
  }
});

test("custom migrations still run in listed order", async () => {
  const store = createMemoryStore();
  const order = [];
  try {
    await migrate(store, {
      migrations: [
        {
          version: 1,
          name: "one",
          async up() {
            order.push(1);
          },
        },
        {
          version: 2,
          name: "two",
          async up() {
            order.push(2);
          },
        },
      ],
    });
    assert.deepEqual(order, [1, 2]);
    assert.equal(readVersion(store), 2);
  } finally {
    await store.close();
  }
});
