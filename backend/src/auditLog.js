import { createHash } from "node:crypto";
import { redactFields } from "./logRedact.js";

/**
 * Tamper-evident audit log stored in the backend key/value store.
 *
 * Entries are append-only and numbered from 1. Each entry stores the hash of
 * the previous entry and its own hash, which covers the canonical JSON form of
 * the entry fields plus the previous hash:
 *
 *   hash = sha256(canonicalJson(fields) + "\n" + prevHash)
 *
 * The first entry in an unpruned chain chains from GENESIS_HASH. Pruning keeps
 * a checkpoint carrying the last removed entry's sequence and hash, so the
 * first remaining entry still verifies against it.
 */

export const AUDIT_GENESIS_HASH = "0".repeat(64);
export const AUDIT_ENTRY_PREFIX = "audit:entry:";
export const AUDIT_META_KEY = "audit:meta";
export const AUDIT_CHECKPOINT_KEY = "audit:checkpoint";
export const AUDIT_KEY_PATTERN = /^[0-9a-f]{64}$/;

const HASHED_FIELD = /(xdr|envelope|signed|transaction)/i;
const HASHED_FIELDS = new Set([
  "xdr",
  "envelopeXdr",
  "signedXdr",
  "innerXdr",
  "signedEnvelope",
  "transaction",
  "authToken",
]);

/** Sequence numbers are zero-padded so store range order equals sequence order. */
export function auditEntryKey(seq) {
  return `${AUDIT_ENTRY_PREFIX}${String(seq).padStart(12, "0")}`;
}

/**
 * Deterministic JSON with sorted object keys, used in the hash preimage so a
 * different key order in storage cannot change the computed hash.
 */
export function canonicalJson(value) {
  if (value === undefined) return "null";
  if (value === null) return "null";
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const parts = [];
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    }
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}

/** The fields covered by an entry's own hash (everything except `hash`). */
export function auditHashPreimage(entry) {
  const fields = {
    seq: entry.seq,
    ts: entry.ts,
    requestId: entry.requestId ?? null,
    subject: entry.subject ?? "anonymous",
    network: entry.network ?? null,
    action: entry.action,
    params: entry.params ?? {},
    outcome: entry.outcome ?? "ok",
  };
  return `${canonicalJson(fields)}\n${entry.prevHash}`;
}

export function hashAuditEntry(entry) {
  return sha256Hex(auditHashPreimage(entry));
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Prepare audit parameters: sensitive fields are redacted by `redactFields`,
 * and signed envelopes or raw XDR are replaced by their SHA-256 hash so the
 * full payload never lands in the log.
 */
export function sanitizeAuditParams(params) {
  if (params === undefined || params === null) return {};
  if (!isPlainObject(params)) return { value: String(params) };

  const redacted = redactFields(params);
  const base = redacted.ok ? redacted.value : {};
  const output = {};
  for (const [key, value] of Object.entries(base)) {
    if (typeof value === "string" && (HASHED_FIELDS.has(key) || HASHED_FIELD.test(key))) {
      output[key] = { sha256: sha256Hex(value), length: value.length };
    } else {
      output[key] = value;
    }
  }
  return output;
}

function normalizeInput(input = {}) {
  return {
    requestId: input.requestId ?? null,
    subject: input.subject ?? "anonymous",
    network: input.network ?? null,
    action: String(input.action ?? "unknown"),
    params: sanitizeAuditParams(input.params),
    outcome: input.outcome ?? "ok",
    ts: input.ts,
  };
}

/**
 * Append one audit entry inside an existing store transaction.
 *
 * Callers that also change state in the store pass their transaction handle
 * (`tx`) so the state change and the audit append commit together.
 */
export function writeAuditEntryInTransaction(tx, input, { now = () => Date.now() } = {}) {
  const normalized = normalizeInput(input);
  const meta = tx.get(AUDIT_META_KEY) || {
    seq: 0,
    hash: AUDIT_GENESIS_HASH,
    retainedFrom: 1,
  };
  const seq = meta.seq + 1;
  const entry = {
    seq,
    ts:
      typeof normalized.ts === "string" && normalized.ts
        ? normalized.ts
        : new Date(now()).toISOString(),
    requestId: normalized.requestId,
    subject: normalized.subject,
    network: normalized.network,
    action: normalized.action,
    params: normalized.params,
    outcome: normalized.outcome,
    prevHash: meta.hash,
  };
  entry.hash = hashAuditEntry(entry);
  tx.put(auditEntryKey(seq), entry);
  tx.put(AUDIT_META_KEY, {
    seq,
    hash: entry.hash,
    retainedFrom: meta.retainedFrom ?? 1,
  });
  return entry;
}

/** Append one audit entry in its own store transaction. */
export async function appendAuditEntry(store, input, options = {}) {
  return store.transaction((tx) => writeAuditEntryInTransaction(tx, input, options));
}

function entriesFromRange(rows) {
  return rows
    .map((row) => row.value)
    .filter((entry) => entry && Number.isInteger(entry.seq));
}

/** Read entries in sequence order, optionally after a sequence or in a range. */
export async function readAuditEntries(
  store,
  { after = 0, limit, fromSeq, toSeq } = {},
) {
  const rows = store.range({ prefix: AUDIT_ENTRY_PREFIX });
  let entries = entriesFromRange(rows);
  if (fromSeq !== undefined && fromSeq !== null) {
    entries = entries.filter((entry) => entry.seq >= fromSeq);
  }
  if (after !== undefined && after !== null) {
    entries = entries.filter((entry) => entry.seq > after);
  }
  if (toSeq !== undefined && toSeq !== null) {
    entries = entries.filter((entry) => entry.seq <= toSeq);
  }
  if (limit !== undefined && limit !== null) {
    entries = entries.slice(0, Math.max(0, limit));
  }
  return entries;
}

/** Consistent read of checkpoint, entries and meta for one export. */
export async function snapshotAuditLog(store) {
  return store.transaction(async (tx) => {
    const checkpoint = tx.get(AUDIT_CHECKPOINT_KEY) ?? null;
    const meta = tx.get(AUDIT_META_KEY) ?? {
      seq: 0,
      hash: AUDIT_GENESIS_HASH,
      retainedFrom: 1,
    };
    const entries = entriesFromRange(tx.range({ prefix: AUDIT_ENTRY_PREFIX }));
    return { checkpoint, meta, entries };
  });
}

/**
 * Verify a list of entries. Reports the first broken link with its sequence.
 *
 * @param {object[]} entries Entries in sequence order.
 * @param {object} [options]
 * @param {object|null} [options.checkpoint] Pruning checkpoint, if any.
 * @param {{seq:number, hash:string}|null} [options.chainHead] Expected head.
 * @param {boolean} [options.allowPartialStart] Skip the predecessor check for
 *   the first entry (used for bounded recent-entry verification).
 */
export function verifyAuditEntries(
  entries,
  { checkpoint = null, chainHead = null, allowPartialStart = false } = {},
) {
  const list = Array.isArray(entries) ? entries : [];
  const fail = (brokenAt, reason, checked) => ({
    ok: false,
    checked,
    brokenAt,
    reason,
    head: checked > 0 ? { seq: list[checked - 1].seq, hash: list[checked - 1].hash } : null,
  });

  if (list.length === 0) {
    if (chainHead) {
      if (
        checkpoint &&
        chainHead.seq === checkpoint.seq &&
        chainHead.hash === checkpoint.hash
      ) {
        return { ok: true, checked: 0, brokenAt: null, reason: null, head: { ...chainHead } };
      }
      if (chainHead.seq === 0 && chainHead.hash === AUDIT_GENESIS_HASH) {
        return { ok: true, checked: 0, brokenAt: null, reason: null, head: { ...chainHead } };
      }
      return fail(chainHead.seq, "Exported chain head does not match any entry.", 0);
    }
    return { ok: true, checked: 0, brokenAt: null, reason: null, head: null };
  }

  let checked = 0;
  let expectedPrev = null;
  const first = list[0];
  if (!Number.isInteger(first?.seq) || first.seq < 1) {
    return fail(first?.seq ?? null, "Entry sequence number is invalid.", 0);
  }
  if (checkpoint && first.seq === checkpoint.seq + 1) {
    expectedPrev = checkpoint.hash;
  } else if (first.seq === 1) {
    expectedPrev = AUDIT_GENESIS_HASH;
  } else if (allowPartialStart) {
    expectedPrev = first.prevHash;
  } else {
    return fail(
      first.seq,
      "Chain start does not link to the genesis hash or the pruning checkpoint.",
      0,
    );
  }

  for (let index = 0; index < list.length; index += 1) {
    const entry = list[index];
    const where = entry?.seq ?? null;
    if (!Number.isInteger(entry?.seq) || entry.seq < 1) {
      return fail(where, "Entry sequence number is invalid.", checked);
    }
    if (index > 0 && entry.seq !== list[index - 1].seq + 1) {
      return fail(entry.seq, "Entry sequence has a gap.", checked);
    }
    if (typeof entry.prevHash !== "string" || !AUDIT_KEY_PATTERN.test(entry.prevHash)) {
      return fail(where, "Previous-entry hash is missing or malformed.", checked);
    }
    if (entry.prevHash !== expectedPrev) {
      return fail(where, "Previous-entry hash does not match the preceding entry.", checked);
    }
    if (typeof entry.hash !== "string" || !AUDIT_KEY_PATTERN.test(entry.hash)) {
      return fail(where, "Entry hash is missing or malformed.", checked);
    }
    if (typeof entry.action !== "string" || typeof entry.ts !== "string") {
      return fail(where, "Entry is missing required fields.", checked);
    }
    const computed = hashAuditEntry(entry);
    if (computed !== entry.hash) {
      return fail(where, "Entry hash does not match its contents.", checked);
    }
    expectedPrev = entry.hash;
    checked += 1;
  }

  const last = list[list.length - 1];
  if (chainHead) {
    if (chainHead.seq !== last.seq || chainHead.hash !== last.hash) {
      return fail(
        last.seq,
        "Exported chain head does not match the last entry.",
        checked,
      );
    }
  }
  return {
    ok: true,
    checked,
    brokenAt: null,
    reason: null,
    head: { seq: last.seq, hash: last.hash },
  };
}

/**
 * Verify stored entries, optionally bounded to the most recent `recent`
 * entries (used at startup so a huge history does not slow boot).
 */
export async function verifyStoredAuditChain(
  store,
  { recent = null, fromSeq = null, limit = null } = {},
) {
  const snapshot = await store.transaction(async (tx) => ({
    checkpoint: tx.get(AUDIT_CHECKPOINT_KEY) ?? null,
    meta: tx.get(AUDIT_META_KEY) ?? {
      seq: 0,
      hash: AUDIT_GENESIS_HASH,
      retainedFrom: 1,
    },
    entries: entriesFromRange(tx.range({ prefix: AUDIT_ENTRY_PREFIX })),
  }));
  let entries = snapshot.entries;
  if (fromSeq !== null && fromSeq !== undefined) {
    entries = entries.filter((entry) => entry.seq >= fromSeq);
  }
  let partial = false;
  if (recent !== null && recent !== undefined && entries.length > recent) {
    entries = entries.slice(entries.length - recent);
    partial = true;
  }
  if (limit !== null && limit !== undefined) {
    entries = entries.slice(0, limit);
  }
  const result = verifyAuditEntries(entries, {
    checkpoint: snapshot.checkpoint,
    allowPartialStart: partial,
  });
  return {
    ...result,
    head: snapshot.meta,
    total: snapshot.entries.length,
  };
}

/**
 * Prune old entries, keeping the newest `retain` entries. A checkpoint entry
 * records the last removed entry so the remaining chain still verifies.
 */
export async function pruneAuditLog(
  store,
  { retain = 1000, now = () => Date.now() } = {},
) {
  if (!Number.isInteger(retain) || retain < 0) {
    throw new TypeError("Audit retention must be a non-negative integer.");
  }
  return store.transaction(async (tx) => {
    const entries = entriesFromRange(tx.range({ prefix: AUDIT_ENTRY_PREFIX }));
    if (entries.length <= retain) {
      return { removed: 0, kept: entries.length, checkpoint: tx.get(AUDIT_CHECKPOINT_KEY) ?? null };
    }
    const removeCount = entries.length - retain;
    const removed = entries.slice(0, removeCount);
    for (const entry of removed) tx.delete(auditEntryKey(entry.seq));
    const lastRemoved = removed[removed.length - 1];
    const meta = tx.get(AUDIT_META_KEY) || {
      seq: 0,
      hash: AUDIT_GENESIS_HASH,
      retainedFrom: 1,
    };
    const checkpoint = {
      seq: lastRemoved.seq,
      hash: lastRemoved.hash,
      retainedFrom: lastRemoved.seq + 1,
      ts: new Date(now()).toISOString(),
    };
    tx.put(AUDIT_CHECKPOINT_KEY, checkpoint);
    tx.put(AUDIT_META_KEY, { ...meta, retainedFrom: checkpoint.retainedFrom });
    return { removed: removed.length, kept: entries.length - removed.length, checkpoint };
  });
}

/** Serialise a snapshot as NDJSON: checkpoint, entries, then chain head. */
export function auditSnapshotToNdjson(snapshot) {
  const lines = [];
  if (snapshot.checkpoint) {
    lines.push(JSON.stringify({ type: "checkpoint", ...snapshot.checkpoint }));
  }
  for (const entry of snapshot.entries) {
    lines.push(JSON.stringify(entry));
  }
  const last = snapshot.entries[snapshot.entries.length - 1];
  const head = last
    ? { seq: last.seq, hash: last.hash }
    : snapshot.checkpoint
      ? { seq: snapshot.checkpoint.seq, hash: snapshot.checkpoint.hash }
      : { seq: 0, hash: AUDIT_GENESIS_HASH };
  lines.push(JSON.stringify({ type: "chain_head", ...head }));
  return { lines, head };
}

/** Read, serialise and verify one stored chain in a single transaction. */
export async function exportAuditLog(store) {
  const snapshot = await snapshotAuditLog(store);
  return auditSnapshotToNdjson(snapshot);
}

/**
 * Verify an NDJSON export produced by `exportAuditLog` (used by the offline
 * script and tests).
 */
export function verifyAuditExportText(text) {
  if (typeof text !== "string") {
    return { ok: false, checked: 0, brokenAt: null, reason: "Export text must be a string.", head: null };
  }
  let checkpoint = null;
  let chainHead = null;
  const entries = [];
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "");
  for (const line of lines) {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      return { ok: false, checked: entries.length, brokenAt: null, reason: "Export contains a line that is not valid JSON.", head: null };
    }
    if (parsed?.type === "checkpoint") {
      checkpoint = {
        seq: parsed.seq,
        hash: parsed.hash,
        retainedFrom: parsed.retainedFrom ?? parsed.seq + 1,
        ts: parsed.ts ?? null,
      };
      continue;
    }
    if (parsed?.type === "chain_head") {
      if (chainHead) {
        return { ok: false, checked: entries.length, brokenAt: parsed.seq ?? null, reason: "Export contains more than one chain head.", head: null };
      }
      chainHead = { seq: parsed.seq, hash: parsed.hash };
      continue;
    }
    entries.push(parsed);
  }
  if (!chainHead) {
    return { ok: false, checked: entries.length, brokenAt: null, reason: "Export is missing its chain head line.", head: null };
  }
  return verifyAuditEntries(entries, { checkpoint, chainHead });
}
