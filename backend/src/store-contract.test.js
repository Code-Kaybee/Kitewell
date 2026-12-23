import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createMemoryStore } from "./store/memoryStore.js";
import { createFileStore } from "./store/fileStore.js";

function tempStorePath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kitewell-store-"));
  return { dir, file: path.join(dir, "store.json") };
}

async function withDrivers(run) {
  const memory = createMemoryStore();
  const { dir, file } = tempStorePath();
  const disk = createFileStore({ path: file });
  try {
    await run("memory", memory);
    await run("file", disk);
  } finally {
    await memory.close();
    await disk.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("store contract: put, get, delete and missing keys", async () => {
  await withDrivers(async (_name, store) => {
    assert.equal(store.get("cursor"), undefined);
    store.put("cursor", { ledger: 12 });
    assert.deepEqual(store.get("cursor"), { ledger: 12 });
    store.delete("cursor");
    assert.equal(store.get("cursor"), undefined);
  });
});

test("store contract: ordered range scans honour prefix, start, end and limit", async () => {
  await withDrivers(async (_name, store) => {
    store.put("event:003", { n: 3 });
    store.put("event:001", { n: 1 });
    store.put("event:002", { n: 2 });
    store.put("meta:schema_version", 1);

    const page = store.range({ prefix: "event:", start: "event:001", limit: 2 });
    assert.deepEqual(
      page.map((row) => row.key),
      ["event:001", "event:002"],
    );

    const rest = store.range({ prefix: "event:", start: "event:002", end: "event:003" });
    assert.deepEqual(
      rest.map((row) => row.key),
      ["event:002"],
    );
  });
});

test("store contract: a failed transaction rolls back writes", async () => {
  await withDrivers(async (_name, store) => {
    store.put("keep", 1);
    await assert.rejects(
      () =>
        store.transaction(async (tx) => {
          tx.put("keep", 2);
          tx.put("new", 3);
          throw new Error("boom");
        }),
      /boom/,
    );
    assert.equal(store.get("keep"), 1);
    assert.equal(store.get("new"), undefined);
  });
});

test("store contract: a successful transaction commits every write", async () => {
  await withDrivers(async (_name, store) => {
    await store.transaction(async (tx) => {
      tx.put("a", 1);
      tx.put("b", 2);
    });
    assert.equal(store.get("a"), 1);
    assert.equal(store.get("b"), 2);
  });
});

test("store contract: range scan during another transaction sees committed keys only", async () => {
  await withDrivers(async (_name, store) => {
    store.put("event:001", { n: 1 });

    let release;
    const held = new Promise((resolve) => {
      release = resolve;
    });

    const pending = store.transaction(async (tx) => {
      tx.put("event:002", { n: 2 });
      await held;
    });

    // Give the transaction a turn to write its overlay before scanning.
    await new Promise((resolve) => setImmediate(resolve));
    const visible = store.range({ prefix: "event:" }).map((row) => row.key);
    assert.deepEqual(visible, ["event:001"]);

    release();
    await pending;
    assert.deepEqual(
      store.range({ prefix: "event:" }).map((row) => row.key),
      ["event:001", "event:002"],
    );
  });
});

test("file store: two processes cannot open the same file", async () => {
  const { dir, file } = tempStorePath();
  const first = createFileStore({ path: file });
  try {
    assert.throws(() => createFileStore({ path: file }), /already open/);
  } finally {
    await first.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("file store: values survive close and reopen", async () => {
  const { dir, file } = tempStorePath();
  const first = createFileStore({ path: file });
  first.put("cursor", "abc");
  await first.close();

  const second = createFileStore({ path: file });
  try {
    assert.equal(second.get("cursor"), "abc");
  } finally {
    await second.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("file store: a missing or read-only data directory is refused", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kitewell-ro-"));
  const nested = path.join(dir, "nested");
  fs.mkdirSync(nested);
  fs.chmodSync(nested, 0o555);
  try {
    assert.throws(
      () => createFileStore({ path: path.join(nested, "store.json") }),
      /missing or not writable/,
    );
  } finally {
    fs.chmodSync(nested, 0o755);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
