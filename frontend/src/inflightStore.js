/**
 * Persist signed submissions the Lab has not yet seen settle.
 *
 * A hash used to live only in a toast. This store writes the record before the
 * transaction is sent, reloads it after a refresh, and reconciles open records
 * through the transaction status watcher.
 */

import { watchTransactionStatus, TX_WATCH_WINDOW_MS } from "./txStatusWatch";
import { transactionFeeRate } from "./feeBumpPricing";

export const INFLIGHT_STORAGE_KEY = "kitewell.inflight.v1";
export const INFLIGHT_ENVELOPE_KEY = "kitewell.inflight.keep-envelopes";
export const INFLIGHT_MAX_RECORDS = 40;
export const INFLIGHT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const FINAL_STATES = new Set(["success", "failed", "expired"]);

function defaultStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function readJson(storage, key) {
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    try {
      storage.removeItem(key);
    } catch {
      /* storage can be unavailable */
    }
    return null;
  }
}

function writeJson(storage, key, value) {
  if (!storage) return false;
  try {
    storage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function normaliseRecord(input, nowMs) {
  if (!input || typeof input !== "object") return null;
  const hash = typeof input.hash === "string" ? input.hash.trim().toLowerCase() : "";
  if (!/^[0-9a-f]{64}$/.test(hash)) return null;
  const state = FINAL_STATES.has(input.state) || input.state === "pending" ? input.state : "pending";
  return {
    hash,
    networkPassphrase: String(input.networkPassphrase || ""),
    networkId: String(input.networkId || ""),
    sourceAccount: String(input.sourceAccount || ""),
    label: String(input.label || "submission"),
    operationKinds: Array.isArray(input.operationKinds)
      ? input.operationKinds.map((kind) => String(kind))
      : [],
    feePerOperation: /^\d+$/.test(String(input.feePerOperation ?? ""))
      ? String(input.feePerOperation)
      : null,
    feeBumpInnerHash: /^[0-9a-f]{64}$/i.test(String(input.feeBumpInnerHash ?? ""))
      ? String(input.feeBumpInnerHash).toLowerCase()
      : null,
    feeBumpFeePerOperation: /^\d+$/.test(String(input.feeBumpFeePerOperation ?? ""))
      ? String(input.feeBumpFeePerOperation)
      : null,
    linkedOuterHash: /^[0-9a-f]{64}$/i.test(String(input.linkedOuterHash ?? ""))
      ? String(input.linkedOuterHash).toLowerCase()
      : null,
    fingerprint: String(input.fingerprint || ""),
    deadlineMs: Number.isFinite(Number(input.deadlineMs)) ? Number(input.deadlineMs) : null,
    state,
    envelopeXdr: typeof input.envelopeXdr === "string" ? input.envelopeXdr : null,
    createdAt: Number.isFinite(Number(input.createdAt)) ? Number(input.createdAt) : nowMs,
    updatedAt: Number.isFinite(Number(input.updatedAt)) ? Number(input.updatedAt) : nowMs,
  };
}

function scopeKey(record) {
  return `${record.networkPassphrase}|${record.sourceAccount}`;
}

/**
 * Create an in-flight submission store.
 *
 * @param {object} [options]
 * @param {Storage|null} [options.storage]
 * @param {() => number} [options.now]
 * @param {number} [options.maxRecords]
 * @param {number} [options.maxAgeMs]
 * @param {(hash: string, record: object) => Promise<object>} [options.loadTransaction]
 * @param {typeof watchTransactionStatus} [options.watch]
 */
export function createInflightStore({
  storage = defaultStorage(),
  now = () => Date.now(),
  maxRecords = INFLIGHT_MAX_RECORDS,
  maxAgeMs = INFLIGHT_MAX_AGE_MS,
  loadTransaction,
  watch = watchTransactionStatus,
} = {}) {
  let records = [];
  let keepEnvelopes = false;

  function bound(list) {
    const cutoff = now() - maxAgeMs;
    const fresh = list.filter((record) => record.updatedAt >= cutoff);
    fresh.sort((a, b) => b.updatedAt - a.updatedAt);
    return fresh.slice(0, maxRecords);
  }

  function persist() {
    records = bound(records);
    writeJson(storage, INFLIGHT_STORAGE_KEY, { records });
    writeJson(storage, INFLIGHT_ENVELOPE_KEY, keepEnvelopes);
  }

  function load() {
    const stored = readJson(storage, INFLIGHT_STORAGE_KEY);
    const envelopeFlag = readJson(storage, INFLIGHT_ENVELOPE_KEY);
    keepEnvelopes = envelopeFlag === true;
    if (!stored) {
      records = [];
      return records;
    }
    const list = Array.isArray(stored) ? stored : stored.records;
    if (!Array.isArray(list)) {
      records = [];
      try {
        storage?.removeItem(INFLIGHT_STORAGE_KEY);
      } catch {
        /* ignore */
      }
      return records;
    }
    records = bound(list.map((item) => normaliseRecord(item, now())).filter(Boolean));
    return records;
  }

  load();

  function visible({ networkPassphrase, sourceAccount } = {}) {
    if (!sourceAccount) return [];
    return records
      .filter(
        (record) =>
          record.sourceAccount === sourceAccount &&
          (!networkPassphrase || record.networkPassphrase === networkPassphrase)
      )
      .map((record) => ({ ...record, operationKinds: [...record.operationKinds] }));
  }

  /**
   * Record a signed submission before it is sent.
   *
   * @param {object} entry
   */
  function recordBeforeSend(entry) {
    const record = normaliseRecord(
      {
        ...entry,
        state: "pending",
        envelopeXdr: keepEnvelopes ? entry.envelopeXdr || null : null,
        createdAt: now(),
        updatedAt: now(),
      },
      now()
    );
    if (!record) throw new Error("An in-flight record needs a transaction hash.");
    records = records.filter((existing) => existing.hash !== record.hash);
    records.push(record);
    persist();
    return { ...record };
  }

  function updateState(hash, state) {
    const normalised = String(hash || "").trim().toLowerCase();
    const record = records.find((item) => item.hash === normalised);
    if (!record) return null;
    record.state = state;
    record.updatedAt = now();
    if (FINAL_STATES.has(state)) record.envelopeXdr = keepEnvelopes ? record.envelopeXdr : null;
    persist();
    return { ...record };
  }

  function findMatch({ label, fingerprint, networkPassphrase, sourceAccount }) {
    return (
      visible({ networkPassphrase, sourceAccount }).find(
        (record) =>
          record.state === "pending" &&
          record.label === label &&
          (!fingerprint || record.fingerprint === fingerprint)
      ) || null
    );
  }

  function setKeepEnvelopes(value) {
    keepEnvelopes = Boolean(value);
    if (!keepEnvelopes) {
      for (const record of records) record.envelopeXdr = null;
    }
    persist();
    return keepEnvelopes;
  }

  function getPreviousFeeBumpRate(innerHash) {
    const target = String(innerHash ?? "").trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(target)) return null;
    const rates = records
      .filter((record) => record.feeBumpInnerHash === target)
      .map((record) => record.feeBumpFeePerOperation)
      .filter((rate) => rate !== null)
      .map(BigInt);
    return rates.length ? rates.reduce((highest, rate) => rate > highest ? rate : highest).toString() : null;
  }

  function linkFeeBump(innerHash, outerHash) {
    const inner = String(innerHash ?? "").trim().toLowerCase();
    const outer = String(outerHash ?? "").trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(inner) || !/^[0-9a-f]{64}$/.test(outer)) return null;
    const record = records.find((item) => item.hash === inner);
    if (!record) return null;
    record.linkedOuterHash = outer;
    record.updatedAt = now();
    persist();
    return { ...record };
  }

  function wantsEnvelopes() {
    return keepEnvelopes;
  }

  /**
   * Reconcile non-final records for one account through the status watcher.
   *
   * @param {{ networkPassphrase?: string, sourceAccount?: string }} scope
   */
  async function reconcile(scope = {}) {
    load();
    const open = records.filter(
      (record) =>
        record.state === "pending" &&
        (!scope.sourceAccount || record.sourceAccount === scope.sourceAccount) &&
        (!scope.networkPassphrase || record.networkPassphrase === scope.networkPassphrase)
    );

    for (const record of open) {
      const deadlineMs =
        record.deadlineMs ?? record.createdAt + TX_WATCH_WINDOW_MS;
      try {
        const snapshot = await watch({
          hash: record.linkedOuterHash || record.hash,
          deadlineMs,
          networkPassphrase: record.networkPassphrase,
          networkId: record.networkId,
          loadTransaction: loadTransaction
            ? (hash) => loadTransaction(hash, record)
            : undefined,
        });
        if (snapshot.status !== "pending") updateState(record.hash, snapshot.status);
      } catch {
        // A removed custom network or a transport failure leaves the record open.
      }
    }
    return visible(scope);
  }

  function reloadFromStorage() {
    return load();
  }

  return {
    recordBeforeSend,
    updateState,
    visible,
    findMatch,
    reconcile,
    reloadFromStorage,
    setKeepEnvelopes,
    wantsEnvelopes,
    getPreviousFeeBumpRate,
    linkFeeBump,
    listAll: () => records.map((record) => ({ ...record })),
    scopeKey,
  };
}

let sharedStore = null;

/** Shared browser store used by submit paths and the Lab UI. */
export function getInflightStore() {
  if (!sharedStore) sharedStore = createInflightStore();
  return sharedStore;
}

/** Replace the shared store. Tests inject storage through this. */
export function setInflightStore(store) {
  sharedStore = store;
}

function hashFromSigned(signedTx) {
  try {
    if (typeof signedTx?.hash === "function") {
      return signedTx.hash().toString("hex");
    }
  } catch {
    return null;
  }
  return null;
}

function operationKinds(signedTx) {
  const inner = signedTx?.innerTransaction || signedTx;
  return (inner?.operations || []).map((operation) => operation.type || "unknown");
}

function deadlineMsOf(signedTx) {
  const bounds = signedTx?.timeBounds || signedTx?.innerTransaction?.timeBounds;
  const maxTime = Number(bounds?.maxTime);
  return Number.isFinite(maxTime) && maxTime > 0 ? maxTime * 1000 : null;
}

/**
 * Record a signed classic or Soroban transaction before submission.
 * Asks for confirmation when the same label and parameters are already in flight.
 *
 * @param {object} signedTx
 * @param {{ label?: string, fingerprint?: string, sourceAccount?: string, confirm?: (message: string) => boolean }} [meta]
 */
export function rememberSignedSubmission(signedTx, meta = {}) {
  const hash = hashFromSigned(signedTx);
  if (!hash) return null;
  const store = getInflightStore();
  const networkPassphrase = String(meta.networkPassphrase || "");
  const networkId = String(meta.networkId || "");
  if (!networkPassphrase) return null;
  const label = meta.label || operationKinds(signedTx).join("+") || "submission";
  const fingerprint = meta.fingerprint || `${label}:${operationKinds(signedTx).join(",")}`;
  const sourceAccount =
    meta.sourceAccount || signedTx?.source || signedTx?.innerTransaction?.source || "";
  const match = store.findMatch({
    label,
    fingerprint,
    networkPassphrase,
    sourceAccount,
  });
  if (match) {
    const confirm =
      meta.confirm ||
      ((message) =>
        typeof globalThis.confirm === "function" ? globalThis.confirm(message) : true);
    const allowed = confirm(
      `A ${label} submission is already in flight (${match.hash.slice(0, 8)}…). Submit again?`
    );
    if (!allowed) {
      const error = new Error("Submission cancelled because an identical transaction is still in flight.");
      error.code = "INFLIGHT_CANCELLED";
      throw error;
    }
  }

  let envelopeXdr;
  try {
    envelopeXdr = typeof signedTx.toXDR === "function" ? signedTx.toXDR() : null;
  } catch {
    envelopeXdr = null;
  }

  const feePerOperation = transactionFeeRate(signedTx);

  return store.recordBeforeSend({
    hash,
    networkPassphrase,
    networkId,
    sourceAccount,
    label,
    operationKinds: operationKinds(signedTx),
    feePerOperation,
    fingerprint,
    feeBumpInnerHash: meta.feeBumpInnerHash,
    feeBumpFeePerOperation: meta.feeBumpFeePerOperation,
    deadlineMs: deadlineMsOf(signedTx),
    envelopeXdr,
  });
}
