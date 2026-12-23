import { assertKey, cloneValue, orderedKeys } from "./kv.js";

/**
 * In-memory store driver. Used by tests and by local runs that do not need
 * durability across process restarts.
 *
 * Transactions take a snapshot at start and publish it only on success, so a
 * concurrent range scan never observes a half-written page.
 */
export function createMemoryStore() {
  /** @type {Map<string, unknown>} */
  let committed = new Map();
  let closed = false;
  /** @type {Promise<void>} */
  let queue = Promise.resolve();

  function assertOpen() {
    if (closed) throw new Error("Store is closed.");
  }

  function view(overlay) {
    return overlay ?? committed;
  }

  function makeApi(overlayRef) {
    function get(key) {
      assertOpen();
      assertKey(key);
      const table = view(overlayRef.current);
      return table.has(key) ? cloneValue(table.get(key)) : undefined;
    }

    function put(key, value) {
      assertOpen();
      assertKey(key);
      const table = overlayRef.current ?? committed;
      table.set(key, cloneValue(value));
      if (!overlayRef.current) committed = table;
    }

    function del(key) {
      assertOpen();
      assertKey(key);
      const table = overlayRef.current ?? committed;
      table.delete(key);
      if (!overlayRef.current) committed = table;
    }

    function range(query = {}) {
      assertOpen();
      const table = view(overlayRef.current);
      return orderedKeys(table.keys(), query).map((key) => ({
        key,
        value: cloneValue(table.get(key)),
      }));
    }

    return { get, put, delete: del, range };
  }

  const rootOverlay = { current: null };
  const root = makeApi(rootOverlay);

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
      committed = overlay.current;
      return result;
    } finally {
      release();
    }
  }

  async function close() {
    closed = true;
  }

  const api = {
    driver: "memory",
    get: root.get,
    put: root.put,
    delete: root.delete,
    range: root.range,
    transaction,
    close,
  };
  return api;
}
