import { StrKey } from "@stellar/stellar-sdk";
import { normalizeContacts, SECRET_PATTERN } from "./contactValidation.js";

const DATABASE = "kitewell-browser";
const STORE = "collections";
const VERSION = 1;
const MAX_FILE_BYTES = 1_000_000;
const MAX_ROWS = 500;
const MAX_LOG_ROWS = 50;
const MAX_LOG_AGE_MS = 30 * 24 * 60 * 60_000;
const MAX_SNAPSHOTS = 5;
const MAX_SNAPSHOT_BALANCES = 100;
const NETWORK_IDS = new Set(["TESTNET", "FUTURENET", "CUSTOM"]);
const legacyKeys = {
  network: "kitewell.network",
  customNetwork: "kitewell.customNetwork",
  fee: "kitewell.fee",
  orderBook: "kitewell.orderBookPair",
  sendForm: "kitewell.lastSend",
  hideZeroAssets: "kitewell.hideZeroCreditAssets",
};

const keyed = new Set(["submitted", "failed", "accountSnapshot"]);
const known = new Set([...Object.keys(legacyKeys), ...keyed, "contracts", "watchlist", "wallet", "contacts", "passkey"]);
const sizeOf = (value) => new TextEncoder().encode(JSON.stringify(value)).length;
const asset = (value) => /^(XLM|[A-Za-z0-9]{1,12}:G[A-Z2-7]{55})$/.test(value);
const publicAddress = (value) => StrKey.isValidEd25519PublicKey(value) || StrKey.isValidMed25519PublicKey(value);
const secret = SECRET_PATTERN;

function validText(value, length) {
  return typeof value === "string" && value.length <= length && !secret.test(value);
}

function safeEndpoint(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password &&
      ![...url.searchParams.keys()].some((key) => /auth|key|secret|token|password/i.test(key)) &&
      !url.pathname.split("/").some((part) => /[A-Za-z0-9_-]{35,}/.test(part)) &&
      !secret.test(decodeURIComponent(url.href));
  } catch {
    return false;
  }
}

function validLog(input, collection, now) {
  if (!Array.isArray(input) || input.length > MAX_LOG_ROWS) throw new Error("Invalid transaction history.");
  return input.flatMap((row) => {
    const time = Date.parse(row?.time);
    if (!Number.isFinite(time) || time > now + 60_000 ||
      !validText(row.operationType, 60) || !NETWORK_IDS.has(row.network)) throw new Error("Invalid transaction history entry.");
    if (time < now - MAX_LOG_AGE_MS) return [];
    const entry = { time: new Date(time).toISOString(), network: row.network, operationType: row.operationType };
    if (collection === "submitted" && typeof row.hash === "string" && /^[a-f\d]{64}$/i.test(row.hash)) {
      return [{ ...entry, hash: row.hash.toLowerCase() }];
    }
    if (collection === "failed" && typeof row.result === "string" && /^[a-z_]+(?:: (?:op_|tx_)[a-z_, ]+)?$/.test(row.result) && row.result.length <= 180) {
      return [{ ...entry, result: row.result }];
    }
    throw new Error("Invalid transaction history entry.");
  });
}

/**
 * The last balances seen for one account on one network, kept so the Lab can
 * show them read-only while offline. Only public data: no sequence number,
 * signers or anything that could be replayed.
 */
function validSnapshot(value, now) {
  const savedAt = Date.parse(value?.savedAt);
  if (!Number.isFinite(savedAt) || savedAt > now + 60_000 || !Array.isArray(value?.balances) ||
    value.balances.length > MAX_SNAPSHOT_BALANCES) throw new Error("Invalid account snapshot.");
  const balances = value.balances.map((row) => {
    const issuer = row?.issuer ?? null;
    if (!/^[A-Za-z0-9]{1,12}$/.test(row?.code) || !/^\d{1,19}(\.\d{1,7})?$/.test(row?.balance) ||
      (issuer !== null && !StrKey.isValidEd25519PublicKey(issuer))) throw new Error("Invalid account snapshot balance.");
    return { code: row.code, issuer, balance: row.balance };
  });
  return { savedAt: new Date(savedAt).toISOString(), balances };
}

function validContracts(input) {
  if (!Array.isArray(input) || input.length > MAX_LOG_ROWS) throw new Error("Invalid deployed contracts.");
  return input.map((row) => {
    if (!validText(row?.passphrase, 120) || !row.passphrase.trim() || !StrKey.isValidContract(row.contractId) ||
      typeof row.hash !== "string" || !/^[a-f\d]{64}$/i.test(row.hash) ||
      (row.ledger !== null && !(Number.isSafeInteger(row.ledger) && row.ledger > 0))) {
      throw new Error("Invalid deployed contract entry.");
    }
    return { passphrase: row.passphrase, contractId: row.contractId, hash: row.hash.toLowerCase(), ledger: row.ledger };
  });
}

/** Validate and pick only documented fields before any persistent write. */
function normalize(collection, value, now) {
  const serialized = JSON.stringify(value) ?? "";
  if (secret.test(serialized) || /"(?:seed|secret|token|signedXdr|envelope|privateKey)"\s*:/i.test(serialized) ||
      /\bAAAAA[A-Za-z0-9+/]{70,}={0,2}/.test(serialized)) {
    throw new Error("Sensitive data cannot be stored.");
  }
  if (collection === "network" && NETWORK_IDS.has(value)) return value;
  if (collection === "wallet" && ["freighter", "albedo", "xbull", "lobstr", "walletconnect", "ledger"].includes(value)) return value;
  if (collection === "passkey" && StrKey.isValidContract(value?.account)) {
    const { account, credentialId } = value;
    return { account, credentialId: typeof credentialId === "string" && /^[A-Za-z0-9_-]{1,1400}$/.test(credentialId) ? credentialId : null };
  }
  if (collection === "hideZeroAssets" && typeof value === "boolean") return value;
  if (collection === "watchlist" && Array.isArray(value) && value.length <= 20) {
    const addresses = new Set();
    return value.map((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry) ||
          !publicAddress(entry.address) || !validText(entry.label, 80) ||
          Object.keys(entry).some((key) => key !== "address" && key !== "label") ||
          addresses.has(entry.address)) {
        throw new Error("Invalid watched account list.");
      }
      addresses.add(entry.address);
      return { address: entry.address, label: entry.label.trim() };
    });
  }
  if (collection === "fee" && ["mode", "p10", "p99", "custom"].includes(value?.source) &&
    typeof value?.stroops === "string" && /^[0-9]{1,19}$/.test(value.stroops) &&
    BigInt(value.stroops) > 0n && BigInt(value.stroops) <= (1n << 63n) - 1n) {
    const fee = { source: value.source, stroops: BigInt(value.stroops).toString() };
    const positiveStroops = (input) => {
      if (input === null) return null;
      const text = String(input);
      if (!/^[0-9]{1,19}$/.test(text) || BigInt(text) <= 0n || BigInt(text) > (1n << 63n) - 1n) {
        throw new Error("Invalid or sensitive browser settings.");
      }
      return BigInt(text).toString();
    };
    if (value.contractFee !== undefined) {
      const text = value.contractFee === null ? "" : String(value.contractFee);
      fee.contractFee = text === "" ? null : positiveStroops(value.contractFee);
    }
    for (const field of ["instructionMargin", "resourceMargin"]) {
      if (value[field] === undefined) continue;
      if (!Number.isInteger(value[field]) || value[field] < 0 || value[field] > 100) {
        throw new Error("Invalid or sensitive browser settings.");
      }
      fee[field] = value[field];
    }
    if (value.maxFee !== undefined) {
      const text = value.maxFee === null ? "" : String(value.maxFee);
      fee.maxFee = text === "" ? null : positiveStroops(value.maxFee);
    }
    return fee;
  }
  if (collection === "customNetwork" && validText(value?.label, 80) && value.label.trim() &&
    validText(value?.passphrase, 120) && value.passphrase.trim() &&
    safeEndpoint(value.horizonUrl) && safeEndpoint(value.rpcUrl)) {
    return { label: value.label, horizonUrl: value.horizonUrl, rpcUrl: value.rpcUrl, passphrase: value.passphrase };
  }
  if (collection === "orderBook" && [value?.selling, value?.buying].every(item => item === "" || asset(item))) {
    return { selling: value.selling, buying: value.buying };
  }
  if (collection === "sendForm" && validText(value?.destination, 200) &&
    (value.assetKey === undefined || value.assetKey === "native" || asset(value.assetKey))) {
    const destination = value.destination;
    if (destination && !publicAddress(destination) && !/^[A-Za-z0-9_.-]{1,70}\*[A-Za-z0-9.-]{1,128}$/.test(destination)) {
      throw new Error("Invalid remembered recipient.");
    }
    return { destination, ...(value.assetKey ? { assetKey: value.assetKey } : {}) };
  }
  if (collection === "contacts") return normalizeContacts(value, now);
  if (collection === "submitted" || collection === "failed") return validLog(value, collection, now);
  if (collection === "accountSnapshot") return validSnapshot(value, now);
  if (collection === "contracts") return validContracts(value);
  throw new Error("Invalid or sensitive browser settings.");
}

function identity(collection, key = "") {
  if (!known.has(collection)) throw new Error("Unknown storage collection.");
  if (keyed.has(collection)) {
    const [network, address, ...extra] = key.split(":");
    if (!NETWORK_IDS.has(network) || !StrKey.isValidEd25519PublicKey(address) || extra.length) {
      throw new Error("Invalid history account or network.");
    }
  } else if (collection === "watchlist") {
    if (!NETWORK_IDS.has(key) && !(typeof key === "string" && key.startsWith("CUSTOM:") && key.length <= 2048)) {
      throw new Error("Invalid watch list network.");
    }
  } else if (collection === "contacts") {
    if (!NETWORK_IDS.has(key) && !(typeof key === "string" && key.startsWith("CUSTOM:") && key.length <= 2048)) {
      throw new Error("Invalid contacts network.");
    }
  } else if (key) throw new Error("Settings do not belong to a wallet.");
  return `${collection}:${key}`;
}

function checkCapacity(rows) {
  if (rows.length > MAX_ROWS || sizeOf({ format: "kitewell-browser", version: VERSION, rows }) > MAX_FILE_BYTES) {
    throw new Error("Browser storage limit reached. Clear a collection first.");
  }
}

function parseRow(row, now) {
  // Version zero was the raw settings representation before export was introduced.
  if (row.version !== 0 && row.version !== VERSION) throw new Error("This browser storage version is unsupported.");
  const id = identity(row.collection, row.key);
  const value = normalize(row.collection, row.value, now);
  if ((row.collection === "submitted" || row.collection === "failed") &&
      Array.isArray(value) && value.some(item => item.network !== row.key.split(":")[0])) {
    throw new Error("History belongs to a different network.");
  }
  return { id, version: VERSION, collection: row.collection, key: row.key ?? "", value };
}

function pendingRequest(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactional(db, mode, work) {
  const transaction = db.transaction(STORE, mode);
  const completed = new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error ?? new Error("Storage transaction cancelled."));
  });
  // Observe both promises even when validation aborts a transaction first.
  const result = Promise.resolve().then(() => work(transaction.objectStore(STORE))).catch(error => {
    try { transaction.abort(); } catch { /* the transaction already failed */ }
    throw error;
  });
  return Promise.all([result, completed]).then(([value]) => value);
}

export function createPersistentStore({ indexedDB, legacy, channel, now = Date.now } = {}) {
  const cache = new Map();
  const listeners = new Set();
  let db;
  let opening;
  let writeQueue = Promise.resolve();
  let message = "";
  let fallback = false;
  const changed = () => listeners.forEach(listener => listener());
  const warn = (reason) => {
    if (!message) { message = reason; changed(); }
  };
  const legacyValue = (collection) => {
    try {
      const text = legacy()?.getItem(legacyKeys[collection]);
      if (text == null) return undefined;
      let value = collection === "network" ? text : JSON.parse(text);
      if (collection === "orderBook") value = {
        selling: asset(value?.selling) ? value.selling : "",
        buying: asset(value?.buying) ? value.buying : "",
      };
      return normalize(collection, value, now());
    } catch {
      return undefined;
    }
  };

  const refresh = async () => {
    if (!db) return;
    const rows = await transactional(db, "readonly", bucket => pendingRequest(bucket.getAll()));
    const next = rows.map(row => parseRow(row, now()));
    cache.clear();
    for (const row of next) cache.set(row.id, row);
    changed();
  };

  function queue(work) {
    const result = writeQueue.then(work);
    writeQueue = result.catch(() => {});
    return result;
  }

  const open = () => opening ??= (async () => {
    let opened;
    try {
      if (!indexedDB) throw new Error("IndexedDB unavailable");
      const request = indexedDB.open(DATABASE, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: "id" });
      opened = await new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
        request.onblocked = () => {
          request.onsuccess = () => request.result.close();
          reject(new Error("Browser storage is open in another version of Kitewell."));
        };
      });
      opened.onversionchange = () => {
        opened.close();
        db = undefined;
        warn("Browser storage changed in another tab. Reload to save changes.");
      };
      const rows = await transactional(opened, "readwrite", async (bucket) => {
        const raw = await pendingRequest(bucket.getAll());
        const migrated = raw.map(row => parseRow(row, now()));
        for (let i = 0; i < migrated.length; i += 1) {
          if (raw[i].version !== VERSION) bucket.put(migrated[i]);
        }
        for (const collection of Object.keys(legacyKeys)) {
          if (migrated.some(row => row.collection === collection)) continue;
          const value = legacyValue(collection);
          if (value !== undefined) {
            const row = parseRow({ collection, version: 0, value }, now());
            bucket.put(row);
            migrated.push(row);
          }
        }
        return migrated;
      });
      db = opened;
      for (const row of rows) if (!cache.has(row.id)) cache.set(row.id, row);
      for (const key of Object.values(legacyKeys)) {
        try { legacy()?.removeItem(key); } catch { /* browsers can deny storage access */ }
      }
      changed();
    } catch {
      fallback = true;
      opened?.close();
      for (const collection of Object.keys(legacyKeys)) {
        const value = legacyValue(collection);
        if (value !== undefined && !cache.has(identity(collection))) {
          const row = parseRow({ collection, value, version: 0 }, now());
          cache.set(row.id, row);
        }
      }
      warn("Browser storage is unavailable. Changes may be lost when this tab closes.");
    }
  })();

  if (channel) channel.onmessage = () => { void queue(refresh).catch(() => warn("Could not refresh browser storage.")); };

  function snapshot(collection, key = "") {
    return structuredClone(cache.get(identity(collection, key))?.value ??
      (!opening && !key ? legacyValue(collection) : undefined));
  }

  async function update(collection, key, transform) {
    const id = identity(collection, key);
    await open();
    return queue(async () => {
      const build = raw => {
        const value = transform(raw ? structuredClone(parseRow(raw, now()).value) : undefined);
        return value === undefined ? undefined : parseRow({ collection, key, value, version: VERSION }, now());
      };
      let row;
      if (db) {
        try {
          row = await transactional(db, "readwrite", async (bucket) => {
            const raw = await pendingRequest(bucket.get(id));
            const next = build(raw);
            if (next) {
              const rows = await pendingRequest(bucket.getAll());
              checkCapacity([...rows.filter(item => item.id !== id), next]);
              bucket.put(next);
            } else bucket.delete(id);
            return next;
          });
        } catch (error) {
          if (error?.name !== "QuotaExceededError" && error?.name !== "InvalidStateError") throw error;
          warn("Browser storage could not save a change. It will remain in this tab.");
          row = build(cache.get(id));
        }
      } else {
        row = build(cache.get(id));
        if (row) checkCapacity([...cache.values()].filter(item => item.id !== id).concat(row));
      }
      if (row) cache.set(id, row);
      else cache.delete(id);
      changed();
      channel?.postMessage({ changed: id });
      return row?.value;
    });
  }

  function writeSetting(collection, value) {
    const id = identity(collection);
    try {
      const row = value === undefined ? undefined : parseRow({ collection, value, version: VERSION }, now());
      if (row) cache.set(id, row);
      else cache.delete(id);
      changed();
      void update(collection, "", () => value).catch(() => warn("A browser setting could not be saved."));
    } catch {
      warn("A browser setting contained unsupported data and was not saved.");
    }
  }

  /** Keys (`NETWORK:ADDRESS`) stored for a keyed collection. */
  function keys(collection) {
    return [...cache.values()].filter(row => row.collection === collection).map(row => row.key);
  }

  /** Saves the latest snapshot of one account and drops all but the newest few. */
  async function saveSnapshot(key, value) {
    await update("accountSnapshot", key, () => value);
    const rows = [...cache.values()].filter(row => row.collection === "accountSnapshot")
      .sort((a, b) => Date.parse(b.value.savedAt) - Date.parse(a.value.savedAt));
    for (const row of rows.slice(MAX_SNAPSHOTS)) await update("accountSnapshot", row.key, () => undefined);
  }

  async function append(collection, key, entry) {
    return update(collection, key, (raw) => {
      const entries = raw ?? [];
      if (collection === "submitted" && entries.some(row => row.hash === entry.hash.toLowerCase())) return entries;
      return [...entries.slice(-(MAX_LOG_ROWS - 1)), entry];
    });
  }

  const summary = () => [...cache.values()].map(row => ({
    id: row.id, collection: row.collection, key: row.key, bytes: sizeOf(row.value),
  }));

  function previewImport(text) {
    if (new TextEncoder().encode(text).length > MAX_FILE_BYTES) throw new Error("Browser storage file is too large.");
    const document = JSON.parse(text);
    if (document.format !== "kitewell-browser" || ![0, VERSION].includes(document.version) ||
        !Array.isArray(document.rows) || document.rows.length > MAX_ROWS) throw new Error("Unsupported browser storage file.");
    const rows = document.rows.map(row => parseRow(row, now()));
    if (new Set(rows.map(row => row.id)).size !== rows.length) throw new Error("The file contains duplicate collections.");
    return { rows, overlapping: rows.filter(row => cache.has(row.id)).map(row => row.id) };
  }

  async function importFile(text) {
    const { rows } = previewImport(text);
    await open();
    return queue(async () => {
      if (db) await transactional(db, "readwrite", async (bucket) => {
        const existing = await pendingRequest(bucket.getAll());
        const merged = new Map([...existing, ...rows].map(row => [row.id, row]));
        checkCapacity([...merged.values()]);
        rows.forEach(row => bucket.put(row));
      });
      else checkCapacity([...new Map([...cache.values(), ...rows].map(row => [row.id, row])).values()]);
      for (const row of rows) cache.set(row.id, row);
      changed();
      channel?.postMessage({ changed: "import" });
    });
  }

  async function clear(collection) {
    await open();
    return queue(async () => {
      if (db) await transactional(db, "readwrite", async (bucket) => {
        if (!collection) bucket.clear();
        else for (const row of await pendingRequest(bucket.getAll())) if (row.collection === collection) bucket.delete(row.id);
      });
      for (const [id, row] of cache) if (!collection || row.collection === collection) cache.delete(id);
      changed();
      channel?.postMessage({ changed: "clear" });
    });
  }

  function writeWatchlist(network, entries) {
    return update("watchlist", network, () => entries);
  }

  function writeContacts(network, entries) {
    return update("contacts", network, () => entries);
  }

  return {
    open, snapshot, writeSetting, append, keys, saveSnapshot, summary, previewImport, importFile, clear,
    writeWatchlist, writeContacts,
    read: async (...args) => { await open(); return snapshot(...args); },
    exportFile: () => JSON.stringify({ format: "kitewell-browser", version: VERSION, rows: [...cache.values()] }, null, 2),
    message: () => message,
    /** True when IndexedDB failed and this tab uses the in-memory fallback. */
    isFallback: () => fallback,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    close() { db?.close(); channel?.close(); },
  };
}

function browserChannel() {
  try {
    return typeof window !== "undefined" && typeof window.BroadcastChannel === "function"
      ? new window.BroadcastChannel("kitewell-browser-storage") : undefined;
  } catch {
    return undefined;
  }
}

function browserDatabase() {
  try { return globalThis.indexedDB; } catch { return undefined; }
}
export const persistentStore = createPersistentStore({
  indexedDB: browserDatabase(),
  legacy: () => globalThis.localStorage,
  channel: browserChannel(),
});
