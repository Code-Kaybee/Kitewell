import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";

import { createMemoryStore } from "./store/memoryStore.js";
import { migrate, CURRENT_SCHEMA_VERSION } from "./store/migrate.js";
import {
  AUDIT_META_KEY,
  appendAuditEntry,
  auditEntryKey,
  canonicalJson,
  exportAuditLog,
  pruneAuditLog,
  readAuditEntries,
  verifyAuditEntries,
  verifyAuditExportText,
  verifyStoredAuditChain,
} from "./auditLog.js";

test("migration creates audit metadata", async () => {
  const store = createMemoryStore();
  try {
    const result = await migrate(store);
    assert.equal(result.to, CURRENT_SCHEMA_VERSION);
    const meta = store.get(AUDIT_META_KEY);
    assert.equal(meta.seq, 0);
    assert.equal(meta.hash, "0".repeat(64));
  } finally {
    await store.close();
  }
});

test("chain construction, linking and verification", async () => {
  const store = createMemoryStore();
  try {
    const now = () => 1_700_000_000_000;
    const first = await appendAuditEntry(store, {
      requestId: "req-1",
      subject: "GABC",
      network: "TESTNET",
      action: "transaction.submit",
      params: { hash: "a".repeat(64), envelopeXdr: "AAAA..." },
      outcome: "success",
    }, { now });
    assert.equal(first.seq, 1);
    assert.equal(first.prevHash, "0".repeat(64));
    // Signed envelopes are recorded by hash, never in full.
    assert.equal(JSON.stringify(first.params).includes("AAAA..."), false);
    assert.deepEqual(Object.keys(first.params.envelopeXdr).sort(), ["length", "sha256"]);

    const second = await appendAuditEntry(store, {
      requestId: "req-2",
      action: "auth.verify",
      params: { token: "super-secret-token", password: "pw" },
      outcome: "token_issued",
    }, { now });
    assert.equal(second.seq, 2);
    assert.equal(second.prevHash, first.hash);
    assert.equal(second.params.token, "[redacted]");
    assert.equal(second.params.password, "[redacted]");

    const result = await verifyStoredAuditChain(store);
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.checked, 2);
  } finally {
    await store.close();
  }
});

test("tamper detection reports the first broken link and field", async () => {
  const store = createMemoryStore();
  try {
    await appendAuditEntry(store, { action: "one", params: {}, outcome: "ok" });
    await appendAuditEntry(store, { action: "two", params: {}, outcome: "ok" });
    await appendAuditEntry(store, { action: "three", params: {}, outcome: "ok" });
    assert.equal((await verifyStoredAuditChain(store)).ok, true);

    const original = store.get(auditEntryKey(2));
    const variants = [
      { ...original, action: "tampered" },
      { ...original, outcome: "failed" },
      { ...original, ts: new Date(0).toISOString() },
      { ...original, params: { added: true } },
      { ...original, subject: "someone-else" },
      { ...original, prevHash: "f".repeat(64) },
    ];
    for (const variant of variants) {
      store.put(auditEntryKey(2), variant);
      const result = await verifyStoredAuditChain(store);
      assert.equal(result.ok, false);
      assert.equal(result.brokenAt, 2);
    }
    // Restore and break link 3 by editing entry 2's hash.
    store.put(auditEntryKey(2), original);
    const third = store.get(auditEntryKey(3));
    store.put(auditEntryKey(3), { ...third, prevHash: "0".repeat(64) });
    const broken = await verifyStoredAuditChain(store);
    assert.equal(broken.ok, false);
    assert.equal(broken.brokenAt, 3);
  } finally {
    await store.close();
  }
});

test("concurrent appends cannot fork the chain", async () => {
  const store = createMemoryStore();
  try {
    await Promise.all(
      Array.from({ length: 25 }, (_, index) =>
        appendAuditEntry(store, {
          requestId: `req-${index}`,
          action: "concurrent",
          params: { index },
          outcome: "ok",
        }),
      ),
    );
    const entries = await readAuditEntries(store);
    assert.equal(entries.length, 25);
    assert.deepEqual(entries.map((entry) => entry.seq), Array.from({ length: 25 }, (_, i) => i + 1));
    const result = await verifyStoredAuditChain(store);
    assert.equal(result.ok, true, result.reason);
  } finally {
    await store.close();
  }
});

test("canonical JSON is stable across key order", () => {
  assert.equal(
    canonicalJson({ b: 1, a: { d: 2, c: 3 } }),
    canonicalJson({ a: { c: 3, d: 2 }, b: 1 }),
  );
});

test("pruning keeps a checkpoint so the remaining chain verifies", async () => {
  const store = createMemoryStore();
  try {
    for (let i = 0; i < 6; i += 1) {
      await appendAuditEntry(store, { action: `action-${i}`, params: { i }, outcome: "ok" });
    }
    const pruned = await pruneAuditLog(store, { retain: 2 });
    assert.equal(pruned.removed, 4);
    assert.equal(pruned.kept, 2);
    assert.equal(pruned.checkpoint.seq, 4);
    const entries = await readAuditEntries(store);
    assert.deepEqual(entries.map((entry) => entry.seq), [5, 6]);
    const result = await verifyStoredAuditChain(store);
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.checked, 2);
    const exported = await exportAuditLog(store);
    assert.equal(JSON.parse(exported.lines[0]).type, "checkpoint");
    assert.equal(verifyAuditExportText(exported.lines.join("\n")).ok, true);
  } finally {
    await store.close();
  }
});

test("export and offline verification round trip, tamper detection and script", async () => {
  const store = createMemoryStore();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kitewell-audit-"));
  try {
    await appendAuditEntry(store, {
      requestId: "req-a",
      subject: "GSUB",
      network: "TESTNET",
      action: "transaction.submit",
      params: { envelopeXdr: "signed-envelope" },
      outcome: "success",
    });
    await appendAuditEntry(store, {
      requestId: "req-b",
      subject: "GSUB",
      network: "TESTNET",
      action: "transaction.submit",
      params: { envelopeXdr: "another-envelope" },
      outcome: "pending",
    });
    const { lines } = await exportAuditLog(store);
    const text = `${lines.join("\n")}\n`;
    const verified = verifyAuditExportText(text);
    assert.equal(verified.ok, true, verified.reason);
    assert.equal(verified.checked, 2);
    assert.equal(JSON.parse(lines[lines.length - 1]).type, "chain_head");

    // Tampering with any line is detected offline.
    const tampered = lines.map((line) => line.replace('"success"', '"failed"')).join("\n");
    const tamperResult = verifyAuditExportText(tampered);
    assert.equal(tamperResult.ok, false);
    assert.equal(tamperResult.brokenAt, 1);

    const file = path.join(dir, "audit.ndjson");
    fs.writeFileSync(file, text, "utf8");
    const script = path.resolve(
      path.dirname(new URL(import.meta.url).pathname),
      "../../scripts/verify-audit-export.mjs",
    );
    const output = execFileSync(process.execPath, [script, file], { encoding: "utf8" });
    assert.match(output, /Audit chain verified: 2 entries/);

    fs.writeFileSync(file, `${tampered}\n`, "utf8");
    assert.throws(() => execFileSync(process.execPath, [script, file], { encoding: "utf8" }));
  } finally {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
