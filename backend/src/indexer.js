import { resolveContractIds } from "./contractIds.js";
import { decodeRegistryEvent, eventIndexKey } from "./indexerDecode.js";

const CURSOR_KEY = "indexer:cursor";
const CONTRACT_KEY = "indexer:contract";
const DEFAULT_INTERVAL_MS = 5_000;
const DEFAULT_PAGE_LIMIT = 100;
const MAX_BACKOFF_MS = 30_000;

/**
 * Ingest Kitewell contract events into the persistence store.
 *
 * The RPC cursor is committed in the same transaction as the page of events,
 * so a crash between fetch and commit replays the page without duplicating
 * rows keyed by RPC event id.
 */
export function createIndexer({
  store,
  rpc,
  contractId,
  startLedger = null,
  intervalMs = DEFAULT_INTERVAL_MS,
  pageLimit = DEFAULT_PAGE_LIMIT,
  sleep = defaultSleep,
  beforeCommit = null,
} = {}) {
  if (!store) throw new Error("Indexer requires a store.");
  if (!rpc) throw new Error("Indexer requires an RPC client.");
  if (!contractId) throw new Error("Indexer requires a contract id.");

  let stopped = false;
  let running = null;
  let backoffMs = 0;

  async function readCursorState() {
    const storedContract = await store.get(CONTRACT_KEY);
    if (storedContract && storedContract !== contractId) {
      await resetForContractChange();
      return { cursor: null, startLedger: await resolveStartLedger() };
    }
    const cursor = await store.get(CURSOR_KEY);
    if (cursor) return { cursor, startLedger: null };
    return { cursor: null, startLedger: await resolveStartLedger() };
  }

  async function resolveStartLedger() {
    if (startLedger != null && startLedger !== "") {
      return Number(startLedger);
    }
    const latest = await rpc.getLatestLedger();
    return Number(latest.sequence ?? latest.sequenceNumber ?? latest) || 1;
  }

  async function resetForContractChange() {
    await store.transaction(async (tx) => {
      const events = await tx.range({ prefix: "event:" });
      const index = await tx.range({ prefix: "idx:evt:" });
      const registry = await tx.range({ prefix: "registry:" });
      for (const row of [...events, ...index, ...registry]) {
        await tx.delete(row.key);
      }
      await tx.delete(CURSOR_KEY);
      await tx.put(CONTRACT_KEY, contractId);
    });
  }

  async function commitPage(rows, nextCursor) {
    if (typeof beforeCommit === "function") {
      await beforeCommit(rows, nextCursor);
    }
    await store.transaction(async (tx) => {
      for (const row of rows) {
        const existing = await tx.get(`event:${row.id}`);
        if (!existing) {
          await tx.put(`event:${row.id}`, row);
          await tx.put(eventIndexKey(row.ledger, row.id), row.id);
          await applyProjection(tx, row);
        }
      }
      if (nextCursor) await tx.put(CURSOR_KEY, nextCursor);
      await tx.put(CONTRACT_KEY, contractId);
    });
  }

  async function applyProjection(tx, row) {
    if (row.kind !== "register" || !row.address) return;
    const key = `registry:${row.address}`;
    const current = await tx.get(key);
    const registeredLedger =
      current && current.removed === false ? current.registeredLedger : row.ledger;
    await tx.put(key, {
      address: row.address,
      name: row.payload?.name ?? current?.name ?? null,
      registeredLedger,
      removed: false,
    });
  }

  async function ingestPage() {
    const state = await readCursorState();
    const request = {
      filters: [{ type: "contract", contractIds: [contractId] }],
      limit: pageLimit,
    };
    if (state.cursor) request.cursor = state.cursor;
    else request.startLedger = state.startLedger;

    const page = await rpc.getEvents(request);
    const events = page.events || [];
    const nextCursor = page.cursor ?? state.cursor ?? null;

    if (events.length === 0 && nextCursor === state.cursor) {
      return { ingested: 0, caughtUp: true };
    }

    const rows = events.map((event) => decodeRegistryEvent(event, contractId));
    await commitPage(rows, nextCursor);
    backoffMs = 0;
    return {
      ingested: rows.length,
      caughtUp: events.length < pageLimit,
    };
  }

  async function catchUp() {
    let guard = 0;
    while (!stopped && guard < 10_000) {
      guard += 1;
      const result = await ingestPage();
      if (result.caughtUp) return result;
    }
    return { ingested: 0, caughtUp: true };
  }

  async function loop() {
    while (!stopped) {
      try {
        await catchUp();
        backoffMs = 0;
        await sleep(intervalMs);
      } catch (err) {
        console.error("indexer:", err?.message);
        backoffMs = backoffMs === 0 ? 500 : Math.min(backoffMs * 2, MAX_BACKOFF_MS);
        await sleep(backoffMs);
      }
    }
  }

  return {
    ingestPage,
    catchUp,
    start() {
      if (!running) running = loop();
      return running;
    },
    async stop() {
      stopped = true;
      if (running) await running.catch(() => {});
    },
  };
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Page indexed events in ledger order.
 */
export async function listRegistryEvents(store, query = {}) {
  const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 200);
  const kind = query.kind ? String(query.kind) : null;
  const address = query.address ? String(query.address) : null;
  const start = query.cursor ? String(query.cursor) : "idx:evt:";
  const rows = await store.range({
    prefix: "idx:evt:",
    start: query.cursor ? nextKey(start) : "idx:evt:",
    limit: 10_000,
  });

  const records = [];
  let nextCursor = null;
  for (const entry of rows) {
    const event = await store.get(`event:${entry.value}`);
    if (!event) continue;
    if (kind && event.kind !== kind) continue;
    if (address && event.address !== address) continue;
    records.push(event);
    if (records.length === limit) {
      nextCursor = entry.key;
      break;
    }
  }
  return { records, nextCursor };
}

function nextKey(key) {
  return `${key}\0`;
}

/**
 * Start the indexer unless disabled or no contract is configured.
 */
export function startIndexerFromEnv({ store, env = process.env, rpc, network }) {
  const disabled = ["1", "true", "yes"].includes(
    String(env.INDEXER_DISABLED || "").trim().toLowerCase(),
  );
  // Index the contract configured for the server's own network.
  const contractId = network
    ? resolveContractIds(env, network)[network]
    : env.KITEWELL_CONTRACT_ID;
  if (disabled || !contractId) return null;

  const indexer = createIndexer({
    store,
    rpc,
    contractId,
    startLedger: env.INDEXER_START_LEDGER || null,
    intervalMs: Number(env.INDEXER_INTERVAL_MS) || DEFAULT_INTERVAL_MS,
    pageLimit: Number(env.INDEXER_PAGE_LIMIT) || DEFAULT_PAGE_LIMIT,
  });
  indexer.start();
  return indexer;
}
