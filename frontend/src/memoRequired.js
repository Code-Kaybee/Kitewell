import * as StellarSdk from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { splitMuxedAddress } from "./addressFormat";
import { getHorizonServerFor, resolveNetworkContext } from "./networkContext";

/** SEP-29 account data key indicating that incoming payments require a memo. */
export const MEMO_REQUIRED_DATA_KEY = "config.memo_required";
/** SEP-29 required decoded UTF-8 value ("1", ASCII 0x31). */
export const MEMO_REQUIRED_VALUE = "1";
/** SEP-29 required base64 value returned by Horizon `data_attr`. */
export const MEMO_REQUIRED_BASE64 = "MQ==";
/** Short TTL for cached destination checks (30 seconds). */
export const MEMO_REQUIRED_CACHE_TTL_MS = 30_000;

/** Per-server cache for callers that inject `{ server }`. */
const serverCaches = new WeakMap();
/** Per-network Horizon URL cache for callers using the active network server. */
const defaultCaches = new Map();

/**
 * Error thrown before building/signing when a destination requires a memo
 * (SEP-29 `config.memo_required`) and none is set without explicit override.
 */
export class MemoRequiredError extends Error {
  constructor(destination, checkResult = null) {
    const accountNote =
      checkResult?.isMuxed && checkResult?.accountId
        ? ` (underlying account ${checkResult.accountId})`
        : "";
    super(
      `Destination ${destination}${accountNote} requires a memo (SEP-29 config.memo_required). Add a memo or explicitly confirm continuing without one.`
    );
    this.name = "MemoRequiredError";
    this.code = "MEMO_REQUIRED";
    this.destination = destination;
    this.accountId = checkResult?.accountId ?? null;
    this.memoCheck = checkResult;
    this.preSign = true;
  }
}

/**
 * Inspect a destination string and resolve any muxed address (M…) to its
 * underlying Ed25519 account (G…).
 */
export function resolveCheckableDestination(destination) {
  const trimmed = typeof destination === "string" ? destination.trim() : "";
  if (!trimmed) {
    return {
      kind: "invalid",
      destination: "",
      accountId: null,
      isMuxed: false,
      isContract: false,
    };
  }

  if (StellarSdk.StrKey.isValidEd25519PublicKey(trimmed)) {
    return {
      kind: "account",
      destination: trimmed,
      accountId: trimmed,
      isMuxed: false,
      isContract: false,
    };
  }

  if (StellarSdk.StrKey.isValidMed25519PublicKey(trimmed)) {
    const { gAddress } = splitMuxedAddress(trimmed);
    return {
      kind: "account",
      destination: trimmed,
      accountId: gAddress,
      isMuxed: true,
      isContract: false,
    };
  }

  if (StellarSdk.StrKey.isValidContract(trimmed)) {
    return {
      kind: "contract",
      destination: trimmed,
      accountId: null,
      isMuxed: false,
      isContract: true,
    };
  }

  return {
    kind: "invalid",
    destination: trimmed,
    accountId: null,
    isMuxed: false,
    isContract: false,
  };
}

/**
 * Return true iff a Horizon data entry value equals SEP-29's exact ASCII `"1"`
 * byte (`0x31`, base64 `"MQ=="`). Any other value returns false.
 */
export function isMemoRequiredDataValue(value) {
  if (value instanceof Uint8Array) {
    return value.length === 1 && value[0] === 0x31;
  }
  if (typeof value !== "string" || value.length === 0) {
    return false;
  }

  try {
    const decoded = Buffer.from(value, "base64");
    return (
      decoded.length === 1 &&
      decoded[0] === 0x31 &&
      decoded.toString("base64") === value
    );
  } catch {
    return false;
  }
}

/**
 * Read the raw `config.memo_required` value from a Horizon account response
 * (`data_attr`), backend account shape (`dataEntries`), or SDK data object.
 * Returns `undefined` when the key is not present.
 */
function readAccountMemoRequiredValue(account) {
  if (!account || typeof account !== "object") return undefined;

  const dataAttr = account.data_attr;
  if (
    dataAttr &&
    typeof dataAttr === "object" &&
    Object.prototype.hasOwnProperty.call(dataAttr, MEMO_REQUIRED_DATA_KEY)
  ) {
    return dataAttr[MEMO_REQUIRED_DATA_KEY];
  }

  if (Array.isArray(account.dataEntries)) {
    const entry = account.dataEntries.find(
      (item) => item && item.name === MEMO_REQUIRED_DATA_KEY
    );
    if (entry) return entry.value;
  }

  const fallbackData =
    typeof account.data === "function" ? account.data() : account.data;
  if (
    fallbackData &&
    typeof fallbackData === "object" &&
    Object.prototype.hasOwnProperty.call(fallbackData, MEMO_REQUIRED_DATA_KEY)
  ) {
    return fallbackData[MEMO_REQUIRED_DATA_KEY];
  }

  return undefined;
}

function isNotFoundError(error) {
  if (!error) return false;
  if (StellarSdk.NotFoundError && error instanceof StellarSdk.NotFoundError) {
    return true;
  }
  if (error.name === "NotFoundError") return true;
  const status = error.response?.status ?? error.status;
  return status === 404;
}

function getCacheMap(server, networkContext) {
  if (server) {
    let map = serverCaches.get(server);
    if (!map) {
      map = new Map();
      serverCaches.set(server, map);
    }
    return map;
  }

  const network = resolveNetworkContext(networkContext);
  const scope = `${network?.id ?? "default"}|${network?.horizonUrl ?? ""}`;
  let map = defaultCaches.get(scope);
  if (!map) {
    map = new Map();
    defaultCaches.set(scope, map);
  }
  return map;
}

/**
 * Clear cached SEP-29 memo-required results.
 *
 * When `destination` is provided, only that destination (or its underlying
 * base account if muxed) is evicted; when omitted, the scope's cache is cleared.
 */
export function clearMemoRequiredCache(destination = null, options = {}) {
  const { server = null, networkContext = null } = options || {};
  const targetAccountId =
    destination != null
      ? resolveCheckableDestination(destination).accountId
      : null;

  if (server) {
    const map = serverCaches.get(server);
    if (!map) return;
    if (destination != null) {
      if (targetAccountId) map.delete(targetAccountId);
    } else {
      map.clear();
    }
    return;
  }

  if (destination != null) {
    if (!targetAccountId) return;
    if (networkContext) {
      getCacheMap(null, networkContext).delete(targetAccountId);
      return;
    }
    for (const map of defaultCaches.values()) {
      map.delete(targetAccountId);
    }
    return;
  }

  if (networkContext) {
    getCacheMap(null, networkContext).clear();
    return;
  }
  defaultCaches.clear();
}

/**
 * Determine whether a memo is set for a transaction.
 * Accepts either a built `StellarSdk.Memo` instance or `(memoType, memo)`.
 * Any non-empty text, ID (including `"0"` / `0`), hash, or return memo
 * satisfies SEP-29.
 */
export function hasTransactionMemo(memoType, memo) {
  if (memoType && typeof memoType === "object" && "type" in memoType) {
    return typeof memoType.type === "string" && memoType.type !== "none";
  }
  if (memo && typeof memo === "object" && "type" in memo && !(memo instanceof Uint8Array)) {
    return typeof memo.type === "string" && memo.type !== "none";
  }

  if (!memoType || memoType === "none") return false;

  if (memoType === "text") {
    return typeof memo === "string" && memo.trim().length > 0;
  }

  if (memoType === "id") {
    if (typeof memo === "bigint") return true;
    if (typeof memo === "number") return Number.isFinite(memo);
    return typeof memo === "string" && memo.trim().length > 0;
  }

  if (memoType === "hash" || memoType === "return") {
    if (memo instanceof Uint8Array) return memo.length > 0;
    return typeof memo === "string" && memo.replace(/\s/g, "").length > 0;
  }

  return false;
}

/**
 * Check whether `destination` requires a memo per SEP-29 (`config.memo_required`).
 *
 * - Muxed addresses (`M…`) are checked via their underlying base account (`G…`).
 * - Contract addresses (`C…`) do not have classic account data entries and return
 *   `{ status: "not_required", memoRequired: false, accountExists: false, isContract: true }`.
 * - Missing accounts (Horizon 404) and Horizon/network errors return
 *   `status: "unknown"` with `memoRequired: null` (never `"not_required"`).
 * - Results (other than transient errors) are cached briefly per destination
 *   unless `bypassCache` is true.
 *
 * @param {string} destination Destination address (`G…`, `M…`, or `C…`).
 * @param {object} [options]
 * @param {{ loadAccount: (id: string) => Promise<object> }} [options.server]
 * @param {object} [options.networkContext]
 * @param {boolean} [options.bypassCache]
 * @param {number} [options.cacheTtlMs]
 * @param {() => number} [options.now]
 */
export async function checkMemoRequired(destination, options = {}) {
  const {
    server = null,
    networkContext = null,
    bypassCache = false,
    cacheTtlMs = MEMO_REQUIRED_CACHE_TTL_MS,
    now = Date.now,
  } = options || {};

  const target = resolveCheckableDestination(destination);

  if (target.kind === "contract") {
    return {
      status: "not_required",
      memoRequired: false,
      accountExists: false,
      isContract: true,
      isMuxed: false,
      destination: target.destination,
      accountId: null,
      rawValue: null,
      reason: "contract_address",
      error: null,
      cached: false,
    };
  }

  if (target.kind !== "account") {
    return {
      status: "unknown",
      memoRequired: null,
      accountExists: null,
      isContract: false,
      isMuxed: false,
      destination: target.destination,
      accountId: null,
      rawValue: null,
      reason: "invalid_destination",
      error: null,
      cached: false,
    };
  }

  const cache = getCacheMap(server, networkContext);
  if (!bypassCache && cacheTtlMs > 0) {
    const cached = cache.get(target.accountId);
    if (cached) {
      if (now() < cached.expiresAt) {
        return {
          ...cached.result,
          destination: target.destination,
          isMuxed: target.isMuxed,
          cached: true,
        };
      }
      cache.delete(target.accountId);
    }
  }

  const horizonServer = server ?? getHorizonServerFor(networkContext);

  try {
    const account = await horizonServer.loadAccount(target.accountId);
    const rawValue = readAccountMemoRequiredValue(account);
    const hasKey = rawValue !== undefined;
    const required = hasKey && isMemoRequiredDataValue(rawValue);

    const result = {
      status: required ? "required" : "not_required",
      memoRequired: required,
      accountExists: true,
      isContract: false,
      isMuxed: target.isMuxed,
      destination: target.destination,
      accountId: target.accountId,
      rawValue: hasKey ? rawValue : null,
      reason: required
        ? "sep29_memo_required"
        : hasKey
          ? "other_value"
          : "unset",
      error: null,
      cached: false,
    };

    if (cacheTtlMs > 0) {
      cache.set(target.accountId, {
        result,
        expiresAt: now() + cacheTtlMs,
      });
    }

    return result;
  } catch (error) {
    if (isNotFoundError(error)) {
      const result = {
        status: "unknown",
        memoRequired: null,
        accountExists: false,
        isContract: false,
        isMuxed: target.isMuxed,
        destination: target.destination,
        accountId: target.accountId,
        rawValue: null,
        reason: "not_found",
        error: null,
        cached: false,
      };
      if (cacheTtlMs > 0) {
        cache.set(target.accountId, {
          result,
          expiresAt: now() + cacheTtlMs,
        });
      }
      return result;
    }

    return {
      status: "unknown",
      memoRequired: null,
      accountExists: null,
      isContract: false,
      isMuxed: target.isMuxed,
      destination: target.destination,
      accountId: target.accountId,
      rawValue: null,
      reason: "error",
      error: error?.message || "Could not load destination account.",
      cached: false,
    };
  }
}

/**
 * Pre-sign guard for payment, path payment, and account merge builders.
 * Skips Horizon lookup when a memo is already set or the caller explicitly
 * confirmed continuing without one (`allowMissingMemo: true`).
 */
export async function assertMemoRequirement({
  destination,
  memo = null,
  memoType = "text",
  allowMissingMemo = false,
  server = null,
  networkContext = null,
  bypassCache = true,
} = {}) {
  if (allowMissingMemo) return null;
  if (hasTransactionMemo(memoType, memo)) return null;

  const result = await checkMemoRequired(destination, {
    server,
    networkContext,
    bypassCache,
  });

  if (result.memoRequired === true) {
    throw new MemoRequiredError(destination, result);
  }

  return result;
}
