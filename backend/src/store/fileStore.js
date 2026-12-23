import fs from "node:fs";
import path from "node:path";
import { assertKey, cloneValue, orderedKeys } from "./kv.js";
import { StoreIoError, StoreLockedError } from "./errors.js";

const LOCK_STALE_MS = 30_000;

/**
 * File-backed JSON store. Chosen over a networked database because the issue
 * rules out a database server, and JSON keeps the driver dependency-free while
 * remaining inspectable. Writes go to a temp file and rename, so a crash mid
 * commit leaves the previous snapshot intact.
 *
 * @param {{ path: string }} options
 */
export function createFileStore({ path: storePath }) {
  if (typeof storePath !== "string" || storePath.trim() === "") {
    throw new StoreIoError("STORE_PATH must be a non-empty file path.");
  }

  const resolved = path.resolve(storePath);
  const dir = path.dirname(resolved);
  const lockPath = `${resolved}.lock`;
  /** @type {Map<string, unknown>} */
  let committed = new Map();
  let closed = false;
  let lockFd = null;
  /** @type {Promise<void>} */
  let queue = Promise.resolve();

  ensureWritableDir(dir);
  acquireLock(lockPath);
  committed = loadFromDisk(resolved);

  function assertOpen() {
    if (closed) throw new Error("Store is closed.");
  }

  function persist(table) {
    const payload = { entries: [...table.entries()] };
    const tmp = `${resolved}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, `${JSON.stringify(payload)}\n`, { encoding: "utf8" });
      fs.renameSync(tmp, resolved);
    } catch (err) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // Temp cleanup is best-effort; the original error is what matters.
      }
      throw new StoreIoError(
        `Could not write store file ${resolved}: ${err.message}`,
        err,
      );
    }
  }

  function makeApi(overlayRef) {
    function table() {
      return overlayRef.current ?? committed;
    }

    function get(key) {
      assertOpen();
      assertKey(key);
      const current = table();
      return current.has(key) ? cloneValue(current.get(key)) : undefined;
    }

    function put(key, value) {
      assertOpen();
      assertKey(key);
      if (overlayRef.current) {
        overlayRef.current.set(key, cloneValue(value));
        return;
      }
      const next = new Map(committed);
      next.set(key, cloneValue(value));
      persist(next);
      committed = next;
    }

    function del(key) {
      assertOpen();
      assertKey(key);
      if (overlayRef.current) {
        overlayRef.current.delete(key);
        return;
      }
      const next = new Map(committed);
      next.delete(key);
      persist(next);
      committed = next;
    }

    function range(query = {}) {
      assertOpen();
      const current = table();
      return orderedKeys(current.keys(), query).map((key) => ({
        key,
        value: cloneValue(current.get(key)),
      }));
    }

    return { get, put, delete: del, range };
  }

  const root = makeApi({ current: null });

  async function transaction(fn) {
    assertOpen();
    if (typeof fn !== "function") {
      throw new TypeError("transaction() requires a function.");
    }

    let release;
    const previous = queue;
    queue = new Promise((resolve) => {
      release = resolve;
    });
    await previous;

    const overlay = { current: new Map(committed) };
    const tx = makeApi(overlay);
    try {
      const result = await fn({ ...api, ...tx });
      persist(overlay.current);
      committed = overlay.current;
      return result;
    } finally {
      release();
    }
  }

  async function close() {
    if (closed) return;
    closed = true;
    releaseLock();
  }

  function acquireLock(file) {
    try {
      lockFd = fs.openSync(file, "wx");
      fs.writeSync(lockFd, `${process.pid}\n`);
    } catch (err) {
      if (err && err.code === "EEXIST") {
        if (staleLock(file)) {
          try {
            fs.unlinkSync(file);
          } catch {
            throw new StoreLockedError(resolved);
          }
          return acquireLock(file);
        }
        throw new StoreLockedError(resolved);
      }
      throw new StoreIoError(
        `Could not lock store file ${resolved}: ${err.message}`,
        err,
      );
    }
  }

  function releaseLock() {
    if (lockFd !== null) {
      try {
        fs.closeSync(lockFd);
      } catch {
        // Closing an already-released lock is harmless.
      }
      lockFd = null;
    }
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // The lock file may already be gone after a crash cleanup.
    }
  }

  const api = {
    driver: "file",
    path: resolved,
    get: root.get,
    put: root.put,
    delete: root.delete,
    range: root.range,
    transaction,
    close,
  };
  return api;
}

function ensureWritableDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
  } catch (err) {
    throw new StoreIoError(
      `Store data directory is missing or not writable: ${dir}`,
      err,
    );
  }
}

function loadFromDisk(storePath) {
  const table = new Map();
  if (!fs.existsSync(storePath)) return table;

  let raw;
  try {
    raw = fs.readFileSync(storePath, "utf8");
  } catch (err) {
    throw new StoreIoError(
      `Could not read store file ${storePath}: ${err.message}`,
      err,
    );
  }
  if (raw.trim() === "") return table;

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new StoreIoError(`Store file is not valid JSON: ${storePath}`, err);
  }

  const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
  for (const row of entries) {
    if (!Array.isArray(row) || row.length !== 2) continue;
    table.set(assertKey(row[0]), cloneValue(row[1]));
  }
  return table;
}

function staleLock(lockPath) {
  try {
    const stat = fs.statSync(lockPath);
    const pid = Number(fs.readFileSync(lockPath, "utf8").trim());
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    }
    return Date.now() - stat.mtimeMs > LOCK_STALE_MS;
  } catch {
    return true;
  }
}
