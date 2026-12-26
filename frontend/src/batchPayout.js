import * as StellarSdk from "@stellar/stellar-sdk";
import { rowsToCsv } from "./csvExport";
import { splitMuxedAddress } from "./addressFormat";

/**
 * Batch payouts from CSV (#778), self-contained against the existing
 * composer/Freighter submit path while #756/#757 are unmerged.
 *
 * Safety invariant: a row is only ever retried after its transaction
 * is *known* not to have been applied. Unknown outcomes stop the run
 * and are resolved on resume by checking the transaction hash.
 */

export const MAX_OPS_PER_TX = 100;
export const BATCH_POLICIES = ["skip", "create-account", "claimable"];

// --- CSV parsing ------------------------------------------------------------

export const MEMO_TYPES = ["text", "id", "hash"];
const MAX_U64 = 18446744073709551615n;

/**
 * Why a memo cannot be sent as given, or "" when it can. Memos are never
 * shortened: an exchange deposit with a cut memo can be lost.
 */
export function memoProblem(memo, memoType = "text") {
  if (!memo) return "";
  if (!MEMO_TYPES.includes(memoType)) return `Memo type must be one of: ${MEMO_TYPES.join(", ")}.`;
  if (memoType === "text" && new TextEncoder().encode(memo).length > 28) {
    return "Text memos must be 28 UTF-8 bytes or fewer.";
  }
  if (memoType === "id" && (!/^\d{1,20}$/.test(memo) || BigInt(memo) > MAX_U64)) {
    return "ID memos must be unsigned 64-bit integers.";
  }
  if (memoType === "hash" && !/^[0-9a-fA-F]{64}$/.test(memo)) {
    return "Hash memos must be exactly 64 hexadecimal characters.";
  }
  return "";
}

const HEADER_ALIASES = {
  destination: ["destination", "address", "recipient", "account", "to"],
  amount: ["amount", "value"],
  asset: ["asset", "currency", "token"],
  memo: ["memo", "note", "reference"],
  memoType: ["memo_type", "memotype"],
  policy: ["policy", "on_failure", "fallback"],
};

/** Split CSV text into records of fields (quoted fields, CRLF/LF, BOM). */
export function splitCsvRecords(text) {
  const source = String(text ?? "").replace(/^\uFEFF/, "");
  const records = [];
  let field = "";
  let record = [];
  let inQuotes = false;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (inQuotes) {
      if (char === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === ",") {
      record.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && source[i + 1] === "\n") i += 1;
      record.push(field);
      field = "";
      records.push(record);
      record = [];
    } else {
      field += char;
    }
  }
  if (field !== "" || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  return records;
}

/**
 * Parse a payout CSV. Header row required (case-insensitive):
 * destination, amount, optional asset (default XLM), memo, policy.
 * Valid rows are kept; problems are reported by row and column.
 */
export function parsePayoutCsv(text) {
  const records = splitCsvRecords(text).filter(
    (record) => record.some((field) => field.trim() !== "")
  );
  const errors = [];
  if (records.length === 0) {
    return { rows: [], errors: [{ row: 1, column: null, message: "CSV is empty." }] };
  }
  const header = records[0].map((name) => name.trim().toLowerCase());
  const columnIndex = {};
  for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
    const index = header.findIndex((name) => aliases.includes(name));
    if (index !== -1) columnIndex[field] = index;
  }
  for (const required of ["destination", "amount"]) {
    if (columnIndex[required] === undefined) {
      errors.push({
        row: 1,
        column: required,
        message: `Missing required "${required}" column.`,
      });
    }
  }
  if (errors.length > 0) return { rows: [], errors };

  const rows = [];
  records.slice(1).forEach((record, offset) => {
    const rowNumber = offset + 2;
    const get = (field) =>
      columnIndex[field] === undefined
        ? ""
        : String(record[columnIndex[field]] ?? "").trim();
    const row = {
      rowNumber,
      destination: get("destination"),
      amount: get("amount"),
      asset: get("asset") || "XLM",
      memo: get("memo"),
      memoType: get("memoType").toLowerCase() || "text",
      policy: get("policy").toLowerCase() || null,
      status: "pending",
    };
    if (!row.destination) {
      errors.push({ row: rowNumber, column: "destination", message: "Destination is empty." });
    }
    if (!/^\d+(\.\d{1,7})?$/.test(row.amount) || Number(row.amount) <= 0) {
      errors.push({
        row: rowNumber,
        column: "amount",
        message: "Amount must be positive with at most 7 decimals.",
      });
    }
    const memoError = memoProblem(row.memo, row.memoType);
    if (memoError) {
      errors.push({ row: rowNumber, column: "memo", message: memoError });
    }
    if (row.policy && !BATCH_POLICIES.includes(row.policy)) {
      errors.push({
        row: rowNumber,
        column: "policy",
        message: `Policy must be one of: ${BATCH_POLICIES.join(", ")}.`,
      });
    }
    rows.push(row);
  });
  return { rows, errors };
}

/** Flag duplicate rows (same destination, amount, asset and memo). */
export function flagDuplicates(rows) {
  const seen = new Map();
  return rows.map((row) => {
    const key = [row.destination, row.amount, row.asset, row.memo].join("|");
    const first = seen.get(key);
    if (first !== undefined) {
      return { ...row, duplicateOf: first };
    }
    seen.set(key, row.rowNumber);
    return { ...row, duplicateOf: null };
  });
}

// --- Validation & destination pre-checks -------------------------------------

function parseAssetSpec(spec, senderAssets) {
  const text = String(spec || "XLM").trim();
  if (/^xlm$/i.test(text) || /^native$/i.test(text)) {
    return { isNative: true, code: "XLM", issuer: null };
  }
  const [code, issuer] = text.split(":");
  const held = (senderAssets || []).find(
    (asset) =>
      !asset.isNative &&
      asset.code?.toUpperCase() === code?.toUpperCase() &&
      (!issuer || asset.issuer === issuer)
  );
  if (held) return { isNative: false, code: held.code, issuer: held.issuer };
  if (issuer && StellarSdk.StrKey.isValidEd25519PublicKey(issuer)) {
    return { isNative: false, code: code.toUpperCase(), issuer, notHeld: true };
  }
  return null;
}

function amountToStroops(amount) {
  const [whole, fraction = ""] = String(amount).split(".");
  return BigInt(whole || "0") * 10000000n + BigInt(fraction.padEnd(7, "0"));
}

/**
 * Decide what a row becomes, given the destination pre-check.
 * check: { exists, trustline: "ok"|"no_trustline"|"unauthorised"|"limit", memoRequired }
 */
export function decideRowAction(row, asset, check, defaultPolicy = "skip") {
  const policy = row.policy || defaultPolicy;
  if (!check.exists) {
    if (asset.isNative && policy === "create-account") {
      return { action: "create-account", reason: "destination does not exist" };
    }
    if (policy === "claimable") {
      return { action: "claimable", reason: "destination does not exist" };
    }
    return { action: "skip", reason: "destination account does not exist" };
  }
  if (!asset.isNative && check.trustline !== "ok") {
    if (policy === "claimable") {
      return { action: "claimable", reason: `destination trustline: ${check.trustline}` };
    }
    return { action: "skip", reason: `destination trustline: ${check.trustline}` };
  }
  return { action: "payment", reason: "destination can receive directly" };
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function run() {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, run)
  );
  return results;
}

/**
 * Validate rows and pre-check destinations with bounded concurrency.
 * Federation addresses are resolved once per unique address.
 * deps: { senderAssets, resolveFederation, loadAccount, defaultPolicy,
 *         concurrency }
 * loadAccount(address) resolves to a Horizon account or throws 404.
 */
export async function validatePayoutRows(rows, deps = {}) {
  const {
    senderAssets = [],
    resolveFederation = async (value) => value,
    loadAccount,
    defaultPolicy = "skip",
    concurrency = 5,
  } = deps;

  const federationCache = new Map();
  const resolveOnce = (destination) => {
    if (!federationCache.has(destination)) {
      federationCache.set(
        destination,
        Promise.resolve()
          .then(() => resolveFederation(destination))
          .catch((error) => ({ error }))
      );
    }
    return federationCache.get(destination);
  };
  const accountCache = new Map();
  const loadOnce = (address) => {
    if (!accountCache.has(address)) {
      accountCache.set(
        address,
        Promise.resolve()
          .then(() => loadAccount(address))
          .then((account) => ({ account }))
          .catch((error) => ({ error }))
      );
    }
    return accountCache.get(address);
  };

  return mapWithConcurrency(rows, concurrency, async (row) => {
    const problems = [];
    const asset = parseAssetSpec(row.asset, senderAssets);
    if (!asset) problems.push(`Unknown asset "${row.asset}".`);
    else if (asset.notHeld) {
      problems.push(`Sender does not hold ${asset.code}; asset must be known to the sender.`);
    }

    let destination = row.destination;
    let federationMemo = null;
    let federationMemoType = null;
    if (destination.includes("*")) {
      const resolved = await resolveOnce(destination);
      if (resolved?.error) {
        problems.push(`Federation lookup failed: ${resolved.error.message}`);
      } else if (typeof resolved === "string") {
        destination = resolved;
      } else if (resolved?.account_id) {
        destination = resolved.account_id;
        federationMemo = resolved.memo != null ? String(resolved.memo) : null;
        federationMemoType = resolved.memo_type || "text";
      }
    }

    let baseAddress = destination;
    if (StellarSdk.StrKey.isValidMed25519PublicKey(destination)) {
      baseAddress = splitMuxedAddress(destination).gAddress;
    } else if (!StellarSdk.StrKey.isValidEd25519PublicKey(destination)) {
      problems.push("Destination is not a valid Stellar or federation address.");
    }

    let check = { exists: false, trustline: "unknown", memoRequired: false };
    if (problems.length === 0 && loadAccount) {
      const { account, error } = await loadOnce(baseAddress);
      if (error) {
        const notFound =
          error?.response?.status === 404 || error?.name === "NotFoundError";
        if (!notFound) problems.push(`Destination lookup failed: ${error.message}`);
      } else {
        check.exists = true;
        // SEP-29: Horizon returns data entries base64-encoded in `data_attr`
        // (`data` is a function on the SDK's account record). "MQ==" is "1".
        check.memoRequired =
          account.data_attr?.["config.memo_required"] === "MQ==";
        if (asset && !asset.isNative) {
          const balance = (account.balances || []).find(
            (b) => b.asset_code === asset.code && b.asset_issuer === asset.issuer
          );
          if (!balance) check.trustline = "no_trustline";
          else if (balance.is_authorized === false) check.trustline = "unauthorised";
          else if (
            balance.limit &&
            amountToStroops(balance.balance) + amountToStroops(row.amount) >
              amountToStroops(balance.limit)
          ) {
            check.trustline = "limit";
          } else check.trustline = "ok";
        } else {
          check.trustline = "ok";
        }
      }
    } else if (problems.length === 0) {
      check = { exists: true, trustline: "ok", memoRequired: false };
    }

    const memo = row.memo || federationMemo || "";
    const memoType = row.memo ? row.memoType || "text" : federationMemoType || "text";
    if (check.memoRequired && !memo) {
      problems.push("Destination requires a memo (SEP-29) but the row has none.");
    }
    const memoError = memoProblem(memo, memoType);
    if (memoError) problems.push(memoError);

    const decision =
      problems.length === 0 && asset
        ? decideRowAction(row, asset, check, defaultPolicy)
        : { action: "skip", reason: problems[0] || "invalid row" };

    return {
      ...row,
      destination,
      baseAddress,
      assetSpec: asset,
      memo,
      memoType,
      check,
      problems,
      action: decision.action,
      actionReason: decision.reason,
      status: decision.action === "skip" ? "skipped" : "pending",
    };
  });
}

// --- Chunk planning -----------------------------------------------------------

/**
 * Pack actionable rows into transactions of at most `maxOps`
 * operations. A chunk also breaks when the memo changes (one memo per
 * transaction). Sequence numbers are assigned from `startingSequence`
 * (the source account's current sequence; first tx uses +1).
 */
export function planChunks(rows, { maxOps = MAX_OPS_PER_TX, startingSequence = null } = {}) {
  const actionable = rows.filter((row) => row.action && row.action !== "skip");
  const chunks = [];
  let current = [];
  let currentMemo = null;
  const flush = () => {
    if (current.length > 0) chunks.push(current);
    current = [];
    currentMemo = null;
  };
  for (const row of actionable) {
    // Type and value together: an id memo "12" is not the text memo "12".
    const memo = row.memo ? `${row.memoType || "text"}:${row.memo}` : "";
    if (current.length >= maxOps || (current.length > 0 && memo !== currentMemo)) {
      flush();
    }
    if (current.length === 0) currentMemo = memo;
    current.push(row);
  }
  flush();
  return chunks.map((chunkRows, index) => ({
    index,
    rows: chunkRows,
    memo: chunkRows[0]?.memo || "",
    memoType: chunkRows[0]?.memo ? chunkRows[0].memoType || "text" : null,
    sequence:
      startingSequence === null
        ? null
        : String(BigInt(startingSequence) + BigInt(index) + 1n),
    status: "pending",
    txHash: null,
  }));
}

/** Totals shown before the first signature. */
export function batchTotals(rows, { feePerOpStroops = 100, baseReserveStroops = 5000000 } = {}) {
  const actionable = rows.filter((row) => row.action && row.action !== "skip");
  const perAsset = new Map();
  let reserveStroops = 0n;
  for (const row of actionable) {
    const key = row.assetSpec?.isNative
      ? "XLM"
      : `${row.assetSpec?.code}:${row.assetSpec?.issuer}`;
    perAsset.set(key, (perAsset.get(key) || 0n) + amountToStroops(row.amount));
    if (row.action === "claimable") {
      // Recipient + sender-reclaim claimants lock two base reserves.
      reserveStroops += 2n * BigInt(baseReserveStroops);
    }
  }
  return {
    operationCount: actionable.length,
    perAsset: [...perAsset.entries()].map(([asset, stroops]) => ({
      asset,
      amount: `${stroops / 10000000n}.${String(stroops % 10000000n).padStart(7, "0")}`,
    })),
    feeStroops: BigInt(actionable.length) * BigInt(feePerOpStroops),
    reserveStroops,
    skipped: rows.length - actionable.length,
  };
}

/**
 * Worst-case extra signatures from failure isolation, shown in advance:
 * each failing row can force one re-sign of its chunk remainder.
 */
export function maxResignsFor(chunks) {
  return chunks.reduce((total, chunk) => total + chunk.rows.length, 0);
}

// --- Runner with safe resume ---------------------------------------------------

export function batchStorageKey(networkId, account) {
  return `kitewell.batchPayout.${networkId}.${account}`;
}

function defaultStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function saveBatchState(networkId, account, state, storage = defaultStorage()) {
  if (storage && networkId && account) {
    try {
      storage.setItem(batchStorageKey(networkId, account), JSON.stringify(state));
    } catch {
      /* resume is best-effort if storage is blocked */
    }
  }
  return state;
}

export function loadBatchState(networkId, account, storage = defaultStorage()) {
  if (!storage || !networkId || !account) return null;
  try {
    return JSON.parse(storage.getItem(batchStorageKey(networkId, account)) || "null");
  } catch {
    return null;
  }
}

export function clearBatchState(networkId, account, storage = defaultStorage()) {
  if (storage && networkId && account) {
    try {
      storage.removeItem(batchStorageKey(networkId, account));
    } catch {
      /* nothing stored to clear when storage is blocked */
    }
  }
}

/**
 * Decide what "Sign and pay batch" runs, so rows a stored run already paid
 * are never rebuilt as pending and submitted again.
 *
 * - A stored run that has not finished is resumed as stored; `fresh` is ignored.
 * - A stored run that finished blocks a new run until it is discarded.
 * - With nothing stored, the freshly built run starts.
 *
 * @returns {{ state: object|null, resumed: boolean, blocked: boolean }}
 */
export function chooseBatchRun(stored, fresh) {
  if (stored?.rows?.length && !stored.complete) {
    return { state: structuredClone(stored), resumed: true, blocked: false };
  }
  if (stored?.rows?.length) return { state: null, resumed: false, blocked: true };
  return { state: fresh, resumed: false, blocked: false };
}

/**
 * Run (or resume) a batch.
 *
 * deps.submitChunk(rows, chunk) -> { hash } on success; throws an error
 *   that may carry { failedIndex, code, unknownOutcome, hash }.
 * deps.checkTx(hash) -> "applied" | "not-applied" | "unknown"
 * deps.onProgress(state) called after every transition (persist there).
 *
 * Rows already applied/skipped/failed in `state` are never resubmitted.
 * A chunk recorded as submitted with unknown outcome is checked first
 * and only retried when known not applied.
 */
export async function runBatch(state, deps) {
  const { submitChunk, checkTx, onProgress } = deps;
  const maxResigns = state.maxResigns ?? maxResignsFor(state.chunks);
  let resigns = state.resigns || 0;
  const emit = () => onProgress?.(structuredClone(state));

  const rowByNumber = new Map(state.rows.map((row) => [row.rowNumber, row]));
  const setRow = (rowNumber, patch) => {
    Object.assign(rowByNumber.get(rowNumber), patch);
  };

  async function attempt(rows, chunk) {
    // Returns true when the group is fully resolved.
    const pending = rows.filter(
      (row) => rowByNumber.get(row.rowNumber).status === "pending"
    );
    if (pending.length === 0) return true;
    let result;
    try {
      result = await submitChunk(pending, chunk);
    } catch (error) {
      if (error?.unknownOutcome) {
        chunk.status = "submitted-unknown";
        chunk.txHash = error.hash || chunk.txHash || null;
        // Until the time bound passes, a missing transaction may still apply.
        chunk.maxTime = error.maxTime ?? chunk.maxTime ?? null;
        pending.forEach((row) =>
          setRow(row.rowNumber, { status: "submitted", txHash: chunk.txHash })
        );
        emit();
        return false; // stop: outcome must be resolved before any retry
      }
      const failedIndex = error?.failedIndex;
      if (
        Number.isInteger(failedIndex) &&
        pending[failedIndex] &&
        resigns < maxResigns
      ) {
        const failed = pending[failedIndex];
        setRow(failed.rowNumber, {
          status: "failed",
          failureCode: error.code || "op_failed",
        });
        resigns += 1;
        state.resigns = resigns;
        emit();
        return attempt(
          pending.filter((row) => row.rowNumber !== failed.rowNumber),
          chunk
        );
      }
      // No isolatable index (or resign budget spent): fail the group
      // honestly rather than guessing which row is bad.
      pending.forEach((row) =>
        setRow(row.rowNumber, {
          status: "failed",
          failureCode: error?.code || "tx_failed",
        })
      );
      chunk.status = "failed";
      emit();
      return true;
    }
    chunk.status = "applied";
    chunk.txHash = result.hash;
    pending.forEach((row) =>
      setRow(row.rowNumber, { status: "applied", txHash: result.hash })
    );
    emit();
    return true;
  }

  for (const chunk of state.chunks) {
    if (chunk.status === "applied" || chunk.status === "failed") continue;
    if (chunk.status === "submitted-unknown") {
      const verdict =
        chunk.txHash && checkTx
          ? await checkTx(chunk.txHash, { maxTime: chunk.maxTime ?? null })
          : "unknown";
      if (verdict === "applied") {
        chunk.status = "applied";
        chunk.rows.forEach((row) =>
          setRow(row.rowNumber, { status: "applied", txHash: chunk.txHash })
        );
        emit();
        continue;
      }
      if (verdict !== "not-applied") {
        emit();
        return state; // still unknown: never pay twice
      }
      // Known not applied: rows may safely be retried.
      chunk.status = "pending";
      chunk.txHash = null;
      chunk.rows.forEach((row) => {
        if (rowByNumber.get(row.rowNumber).status === "submitted") {
          setRow(row.rowNumber, { status: "pending", txHash: null });
        }
      });
      emit();
    }
    const resolved = await attempt(chunk.rows, chunk);
    if (!resolved) return state;
  }
  state.complete = state.rows.every((row) =>
    ["applied", "failed", "skipped"].includes(row.status)
  );
  emit();
  return state;
}

/** Result CSV with per-row status and transaction hash. */
export function batchResultCsv(rows) {
  return rowsToCsv(
    rows.map((row) => ({
      row: row.rowNumber,
      destination: row.destination,
      amount: row.amount,
      asset: row.asset,
      memo: row.memo || "",
      action: row.action || "",
      status: row.status,
      transaction_hash: row.txHash || "",
      failure_code: row.failureCode || "",
      duplicate_of: row.duplicateOf ?? "",
    })),
    [
      "row",
      "destination",
      "amount",
      "asset",
      "memo",
      "action",
      "status",
      "transaction_hash",
      "failure_code",
      "duplicate_of",
    ]
  );
}
