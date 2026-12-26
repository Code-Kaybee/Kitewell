import { createHash } from "node:crypto";
import * as StellarSdk from "@stellar/stellar-sdk";
import { formatErrorResponse } from "./errorResponseShape.js";
import { resolveRequestNetwork } from "./networkConfig.js";
import { writeAuditEntryInTransaction } from "./auditLog.js";

export const MAX_ENVELOPE_XDR_BYTES = 100_000;
export const MAX_IDEMPOTENCY_KEY_LENGTH = 256;
export const TRANSACTION_NOT_FOUND = "unknown";
export const TX_RECORD_PREFIX = "tx:record:";
export const TX_IDEMPOTENCY_PREFIX = "tx:idempotency:";
export const FINAL_TX_STATES = new Set(["success", "failed", "expired"]);
export const DEFAULT_WAIT_MAX_SECONDS = 30;
export const DEFAULT_POLL_INTERVAL_MS = 1500;
export const DEFAULT_RECONCILE_INTERVAL_MS = 3000;
export const DEFAULT_MAX_PENDING_MS = 5 * 60_000;
export const FINAL_CACHE_TTL_MS = 5 * 60_000;

const HASH_PATTERN = /^[0-9a-f]{64}$/;
const SOROBAN_OPERATIONS = new Set([
  "invokeHostFunction",
  "extendFootprintTtl",
  "restoreFootprint",
]);

/** Error carrying an HTTP status and unified error code. */
export class TransactionError extends Error {
  constructor(status, code, message, { resultCodes = null, record = null } = {}) {
    super(message);
    this.name = "TransactionError";
    this.status = status;
    this.code = code;
    this.resultCodes = resultCodes;
    this.record = record;
  }

  toBody() {
    const body = formatErrorResponse(this.code, this.message);
    if (this.resultCodes) body.error.resultCodes = this.resultCodes;
    if (this.record) body.transaction = this.record;
    return body;
  }
}

export function recordKey(network, hash) {
  return `${TX_RECORD_PREFIX}${String(network).toUpperCase()}:${String(hash).toLowerCase()}`;
}

function idempotencyKey(network, key) {
  return `${TX_IDEMPOTENCY_PREFIX}${String(network).toUpperCase()}:${key}`;
}

function clone(value) {
  return value === undefined || value === null ? value : structuredClone(value);
}

function isoFrom(value, fallback = null) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "number" && Number.isFinite(value)) {
    // RPC close times are Unix seconds.
    return new Date(value > 1e12 ? value : value * 1000).toISOString();
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? fallback : date.toISOString();
}

function normalizeResultCodes(codes) {
  if (!codes || typeof codes !== "object") {
    return { transaction: null, operations: [] };
  }
  const transaction =
    typeof codes.transaction === "string"
      ? codes.transaction
      : typeof codes.transactionCode === "string"
        ? codes.transactionCode
        : null;
  const operations = Array.isArray(codes.operations)
    ? codes.operations.filter((code) => typeof code === "string")
    : [];
  return { transaction, operations };
}

function signatureBytes(signature) {
  const value =
    typeof signature?.signature === "function"
      ? signature.signature()
      : signature?.signature;
  return value ? Buffer.from(value) : Buffer.alloc(0);
}

function signatureMatches(keypair, hash, signature) {
  try {
    return keypair.verify(hash, signatureBytes(signature));
  } catch {
    return false;
  }
}

function parseMaxTime(timeBounds) {
  if (!timeBounds) return null;
  const raw = timeBounds.maxTime ?? timeBounds.max_time;
  if (raw === undefined || raw === null || raw === "" || raw === "0" || raw === 0) {
    return null;
  }
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function isSorobanKind(operations) {
  return Array.isArray(operations) && operations.some((op) => SOROBAN_OPERATIONS.has(op.type));
}

/**
 * Confirm signatures belong to the named network. When a signature naming a
 * source account fails under this passphrase but verifies under another
 * supported passphrase, the envelope was signed for the wrong network.
 */
function assertNetworkSignatures(envelopeXdr, networkConfig) {
  const matchesUnder = (passphrase) => {
    let parsed;
    try {
      parsed = StellarSdk.TransactionBuilder.fromXDR(envelopeXdr, passphrase);
    } catch {
      return false;
    }
    const isFeeBump = parsed instanceof StellarSdk.FeeBumpTransaction;
    const inner = isFeeBump ? parsed.innerTransaction : parsed;
    const candidates = [{ account: inner.source, transaction: inner }];
    if (isFeeBump) {
      candidates.push({ account: parsed.feeSource, transaction: parsed });
    }
    for (const candidate of candidates) {
      if (!candidate.transaction.signatures || candidate.transaction.signatures.length === 0) {
        continue;
      }
      let keypair;
      try {
        keypair = StellarSdk.Keypair.fromPublicKey(candidate.account);
      } catch {
        continue;
      }
      const hashBytes = candidate.transaction.hash();
      if (
        candidate.transaction.signatures.some((signature) =>
          signatureMatches(keypair, hashBytes, signature),
        )
      ) {
        return true;
      }
    }
    return false;
  };

  if (matchesUnder(networkConfig.passphrase)) return;
  for (const preset of [StellarSdk.Networks.TESTNET, StellarSdk.Networks.FUTURENET]) {
    if (preset === networkConfig.passphrase) continue;
    if (matchesUnder(preset)) {
      throw new TransactionError(
        400,
        "NETWORK_MISMATCH",
        "The envelope is signed for a different network than the one named.",
      );
    }
  }
}

/**
 * Validate and decode a signed envelope before any upstream call.
 */
export function parseSignedEnvelope(envelopeXdr, networkConfig, { nowMs = Date.now() } = {}) {
  if (typeof envelopeXdr !== "string" || envelopeXdr.trim() === "") {
    throw new TransactionError(400, "MISSING_XDR", "Provide a signed envelope in envelopeXdr.");
  }
  const trimmed = envelopeXdr.trim();
  const decodedBytes = Buffer.from(trimmed, "base64").length;
  if (decodedBytes > MAX_ENVELOPE_XDR_BYTES) {
    throw new TransactionError(
      413,
      "ENVELOPE_TOO_LARGE",
      `The envelope is larger than ${MAX_ENVELOPE_XDR_BYTES} bytes.`,
    );
  }
  let tx;
  try {
    tx = StellarSdk.TransactionBuilder.fromXDR(trimmed, networkConfig.passphrase);
  } catch {
    throw new TransactionError(
      400,
      "INVALID_XDR",
      "The envelope is not a valid transaction for this network.",
    );
  }
  const isFeeBump = tx instanceof StellarSdk.FeeBumpTransaction;
  const inner = isFeeBump ? tx.innerTransaction : tx;
  const outerSigned = Array.isArray(tx.signatures) && tx.signatures.length > 0;
  const innerSigned = Array.isArray(inner.signatures) && inner.signatures.length > 0;
  if ((isFeeBump && (!outerSigned || !innerSigned)) || (!isFeeBump && !outerSigned)) {
    throw new TransactionError(400, "UNSIGNED_ENVELOPE", "The envelope has no signatures.");
  }
  const maxTime = parseMaxTime(inner.timeBounds ?? tx.timeBounds);
  const nowSec = Math.floor(nowMs / 1000);
  if (maxTime !== null && maxTime <= nowSec) {
    throw new TransactionError(
      400,
      "TRANSACTION_EXPIRED",
      "The envelope's time bounds have already expired.",
    );
  }
  const hash = tx.hash().toString("hex");
  const innerHash = inner.hash().toString("hex");
  const kind = isSorobanKind(inner.operations) ? "soroban" : "classic";
  const envelopeHash = createHash("sha256").update(trimmed).digest("hex");
  assertNetworkSignatures(trimmed, networkConfig);
  return {
    tx,
    inner,
    isFeeBump,
    hash,
    innerHash,
    kind,
    maxTime,
    envelopeXdr: trimmed,
    envelopeHash,
    source: inner.source,
  };
}

/**
 * Recursively redact nothing here; audit sanitisation happens in auditLog.js.
 */

function rpcResultCode(result) {
  try {
    if (result?.resultXdr) {
      const parsed = StellarSdk.xdr.TransactionResult.fromXDR(result.resultXdr, "base64");
      const name = parsed.result().switch().name;
      return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
    }
  } catch {
    // Result codes are best-effort; return null when the XDR cannot be read.
  }
  try {
    const errorResult = result?.errorResult;
    if (errorResult?.result) {
      const name = errorResult.result().switch().name;
      return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
    }
  } catch {
    // ignore
  }
  return null;
}

function summarizeSorobanDiagnostics(result) {
  const events = Array.isArray(result?.diagnosticEventsXdr)
    ? result.diagnosticEventsXdr
    : Array.isArray(result?.diagnosticEvents)
      ? result.diagnosticEvents
      : [];
  const code = rpcResultCode(result);
  if (events.length === 0 && !code) return null;
  const parts = [];
  if (code) parts.push(`result ${code}`);
  if (events.length > 0) {
    parts.push(
      `${events.length} diagnostic event${events.length === 1 ? "" : "s"}`,
    );
  }
  return parts.join(", ");
}

function decodeReturnValue(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "object") return raw;
  try {
    const scVal = StellarSdk.xdr.ScVal.fromXDR(raw, "base64");
    return StellarSdk.scValToNative(scVal);
  } catch {
    return raw;
  }
}

function interpretHorizonSubmission(response) {
  const resultCodes = normalizeResultCodes(response?.result_codes);
  if (response?.successful === false) {
    return {
      state: "failed",
      ledger: response?.ledger ?? null,
      closeTime: isoFrom(response?.created_at),
      feeCharged: response?.fee_charged ?? null,
      resultCodes,
      soroban: null,
      errorCode: resultCodes.transaction,
      errorMessage: "Transaction failed on the network.",
    };
  }
  return {
    state: "success",
    ledger: response?.ledger ?? null,
    closeTime: isoFrom(response?.created_at),
    feeCharged: response?.fee_charged ?? null,
    resultCodes,
    soroban: null,
    errorCode: null,
    errorMessage: null,
  };
}

function interpretRpcSubmission(response) {
  const status = String(response?.status ?? "").toUpperCase();
  if (status === "SUCCESS") {
    const code = rpcResultCode(response);
    return {
      state: "success",
      ledger: response?.ledger ?? null,
      closeTime: isoFrom(response?.createdAt ?? response?.created_at),
      feeCharged: response?.feeCharged ?? null,
      resultCodes: { transaction: code, operations: [] },
      soroban: {
        returnValue: decodeReturnValue(response?.returnValue ?? response?.return),
        diagnosticSummary: summarizeSorobanDiagnostics(response),
      },
      errorCode: null,
      errorMessage: null,
    };
  }
  if (status === "ERROR") {
    const code = rpcResultCode(response);
    return {
      state: "failed",
      ledger: response?.ledger ?? null,
      closeTime: isoFrom(response?.createdAt ?? response?.created_at),
      feeCharged: response?.feeCharged ?? null,
      resultCodes: { transaction: code, operations: [] },
      soroban: {
        returnValue: null,
        diagnosticSummary: summarizeSorobanDiagnostics(response),
      },
      errorCode: code,
      errorMessage: "Soroban RPC rejected the transaction.",
    };
  }
  // PENDING, DUPLICATE and TRY_AGAIN_LATER are ambiguous: reconcile later.
  return {
    state: "pending",
    ledger: null,
    closeTime: null,
    feeCharged: null,
    resultCodes: null,
    soroban: null,
    errorCode: null,
    errorMessage: null,
  };
}

function classifyUpstreamError(error) {
  const response = error?.response;
  const status = Number(response?.status ?? error?.status ?? error?.statusCode);
  const data = response?.data ?? error?.data ?? {};
  const resultCodes = normalizeResultCodes(
    data?.result_codes ?? data?.extras?.result_codes ?? error?.resultCodes,
  );
  const transactionCode =
    resultCodes.transaction ??
    (typeof data?.extras?.result_codes?.transaction === "string"
      ? data.extras.result_codes.transaction
      : null);
  const message =
    (typeof data?.detail === "string" && data.detail) ||
    (typeof data?.title === "string" && data.title) ||
    (typeof error?.message === "string" && error.message.split("\n")[0]) ||
    "Upstream rejected the transaction.";
  if (transactionCode && resultCodes.transaction === null) {
    resultCodes.transaction = transactionCode;
  }
  const tryAgainLater =
    /TRY_AGAIN_LATER/i.test(String(error?.code ?? "")) ||
    /TRY_AGAIN_LATER/i.test(message);
  if (tryAgainLater) return { ambiguous: true };
  if (status === 408 || status === 429 || status >= 500) return { ambiguous: true };
  if (status >= 400 && status < 500) {
    return {
      ambiguous: false,
      rejected: true,
      status,
      message,
      resultCodes: resultCodes.transaction || resultCodes.operations.length > 0
        ? resultCodes
        : null,
    };
  }
  // Transport errors, timeouts and restarts are ambiguous.
  return { ambiguous: true };
}

function isMissing(error) {
  return (
    error instanceof StellarSdk.NotFoundError ||
    error?.response?.status === 404 ||
    error?.status === 404
  );
}

function statusFromRecord(record) {
  return {
    hash: record.hash,
    network: record.network,
    kind: record.kind,
    status: record.state,
    ledger: record.ledger ?? null,
    closeTime: record.closeTime ?? null,
    feeCharged: record.feeCharged ?? null,
    resultCodes: normalizeResultCodes(record.resultCodes),
    soroban: record.soroban ?? (record.kind === "soroban" ? { returnValue: null, diagnosticSummary: null } : null),
    sources: ["store"],
  };
}

function buildStatus({ hash, network, kind, status, ledger, closeTime, feeCharged, resultCodes, soroban, sources }) {
  return {
    hash,
    network,
    kind: kind ?? null,
    status,
    ledger: ledger ?? null,
    closeTime: closeTime ?? null,
    feeCharged: feeCharged ?? null,
    resultCodes: normalizeResultCodes(resultCodes),
    soroban: soroban ?? null,
    sources: [...new Set(sources)],
  };
}

function recordFieldsFromStatus(status, fallbackKind = null) {
  return {
    kind: status.kind ?? fallbackKind,
    state: status.status,
    ledger: status.ledger ?? null,
    closeTime: status.closeTime ?? null,
    feeCharged: status.feeCharged ?? null,
    resultCodes: status.resultCodes ?? { transaction: null, operations: [] },
    soroban: status.soroban ?? null,
  };
}

/**
 * Create the transaction submission and status service.
 */
export function createTransactionService({
  store,
  horizonFor,
  rpcFor,
  now = () => Date.now(),
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  reconcileIntervalMs = DEFAULT_RECONCILE_INTERVAL_MS,
  waitMaxSec = DEFAULT_WAIT_MAX_SECONDS,
  maxPendingMs = DEFAULT_MAX_PENDING_MS,
  finalCacheTtlMs = FINAL_CACHE_TTL_MS,
  autoReconcile = true,
} = {}) {
  if (!store) throw new Error("A store is required for transaction records.");
  const inFlight = new Map();
  const finalCache = new Map();
  const pollers = new Map();
  let reconcileTimer = null;
  let closed = false;

  function cacheFinal(key, value) {
    if (finalCache.size >= 1000) finalCache.delete(finalCache.keys().next().value);
    finalCache.set(key, { value: clone(value), expires: now() + finalCacheTtlMs });
  }

  async function getStoredRecord(network, hash) {
    return store.get(recordKey(network, hash));
  }

  async function persistRecord(next) {
    await store.put(recordKey(next.network, next.hash), next);
    return next;
  }

  async function queryHorizon(network, hash) {
    try {
      const server = horizonFor(network);
      if (!server || typeof server.transactions !== "function") {
        return { source: "horizon", found: false };
      }
      const builder = server.transactions().transaction(hash);
      const record = await builder.call();
      if (!record) return { source: "horizon", found: false };
      const successful = record.successful;
      const status = successful === true ? "success" : successful === false ? "failed" : "pending";
      return {
        source: "horizon",
        found: true,
        status,
        ledger: record.ledger ?? record.ledger_attr ?? null,
        closeTime: isoFrom(record.created_at),
        feeCharged: record.fee_charged ?? null,
        resultCodes: normalizeResultCodes(record.result_codes),
        soroban: null,
      };
    } catch (error) {
      if (isMissing(error)) return { source: "horizon", found: false };
      return { source: "horizon", found: false, error: error?.message ?? String(error) };
    }
  }

  async function queryRpc(network, hash) {
    try {
      const client = rpcFor(network);
      if (!client || typeof client.getTransaction !== "function") {
        return { source: "rpc", found: false };
      }
      const result = await client.getTransaction(hash);
      if (!result) return { source: "rpc", found: false };
      const rawStatus = String(result.status ?? "").toUpperCase();
      if (!rawStatus || rawStatus === "NOT_FOUND") {
        return { source: "rpc", found: false };
      }
      let status = "pending";
      if (rawStatus === "SUCCESS") status = "success";
      else if (rawStatus === "FAILED" || rawStatus === "ERROR") status = "failed";
      const code = rpcResultCode(result);
      return {
        source: "rpc",
        found: true,
        status,
        ledger: result.ledger ?? null,
        closeTime: isoFrom(result.createdAt ?? result.created_at),
        feeCharged: result.feeCharged ?? null,
        resultCodes: { transaction: code, operations: [] },
        soroban:
          status === "pending"
            ? null
            : {
                returnValue:
                  status === "success"
                    ? decodeReturnValue(result.returnValue ?? result.return)
                    : null,
                diagnosticSummary: summarizeSorobanDiagnostics(result),
              },
      };
    } catch (error) {
      if (isMissing(error)) return { source: "rpc", found: false };
      return { source: "rpc", found: false, error: error?.message ?? String(error) };
    }
  }

  async function resolveStatus(network, hash, { record = null } = {}) {
    const kind = record?.kind ?? null;
    const sources = [];
    if (record) sources.push("store");

    let horizon = null;
    let rpc = null;
    if (kind === "soroban") {
      rpc = await queryRpc(network, hash);
      if (rpc.found) sources.push("rpc");
      if (!rpc.found || rpc.status === "pending") {
        horizon = await queryHorizon(network, hash);
        if (horizon.found) sources.push("horizon");
      }
    } else if (kind === "classic") {
      horizon = await queryHorizon(network, hash);
      if (horizon.found) sources.push("horizon");
      if (!horizon.found) {
        rpc = await queryRpc(network, hash);
        if (rpc.found) sources.push("rpc");
      }
    } else {
      // Unknown kind: check both sources and merge with documented precedence.
      horizon = await queryHorizon(network, hash);
      if (horizon.found) sources.push("horizon");
      rpc = await queryRpc(network, hash);
      if (rpc.found) sources.push("rpc");
    }

    // Precedence: stored final > RPC final for Soroban / Horizon final for
    // classic > the other source; NOT_FOUND never overrides a final state.
    const ordered = kind === "soroban"
      ? [rpc, horizon]
      : [horizon, rpc];
    const finalResult = ordered.find(
      (entry) => entry?.found && FINAL_TX_STATES.has(entry.status),
    );

    if (finalResult) {
      const other = ordered.find((entry) => entry && entry !== finalResult && entry.found);
      const mergedFee = finalResult.feeCharged ?? other?.feeCharged ?? null;
      const mergedCodes =
        finalResult.resultCodes?.transaction || finalResult.resultCodes?.operations?.length
          ? finalResult.resultCodes
          : other?.resultCodes;
      const sorobanSource =
        rpc?.soroban ?? (kind === "soroban" ? { returnValue: null, diagnosticSummary: null } : null);
      return buildStatus({
        hash,
        network,
        kind,
        status: finalResult.status,
        ledger: finalResult.ledger ?? other?.ledger ?? null,
        closeTime: finalResult.closeTime ?? other?.closeTime ?? null,
        feeCharged: mergedFee,
        resultCodes: mergedCodes,
        soroban: sorobanSource,
        sources: sources.length > 0 ? sources : [finalResult.source],
      });
    }

    const upstreamFound = ordered.find((entry) => entry?.found);
    if (record) {
      const maxTime = record.maxTime;
      const nowSec = Math.floor(now() / 1000);
      if (maxTime !== null && maxTime !== undefined && nowSec > maxTime) {
        return buildStatus({
          hash,
          network,
          kind: record.kind,
          status: "expired",
          ledger: record.ledger ?? null,
          closeTime: record.closeTime ?? null,
          feeCharged: record.feeCharged ?? null,
          resultCodes: record.resultCodes,
          soroban: record.soroban ?? null,
          sources,
        });
      }
      return buildStatus({
        hash,
        network,
        kind: record.kind,
        status: "pending",
        ledger: record.ledger ?? null,
        closeTime: record.closeTime ?? null,
        feeCharged: record.feeCharged ?? null,
        resultCodes: record.resultCodes,
        soroban: record.soroban ?? null,
        sources,
      });
    }
    if (upstreamFound) {
      return buildStatus({
        hash,
        network,
        kind: upstreamFound.source === "rpc" ? "soroban" : null,
        status: upstreamFound.status === "pending" ? "pending" : upstreamFound.status,
        ledger: upstreamFound.ledger ?? null,
        closeTime: upstreamFound.closeTime ?? null,
        feeCharged: upstreamFound.feeCharged ?? null,
        resultCodes: upstreamFound.resultCodes,
        soroban: rpc?.soroban ?? null,
        sources,
      });
    }
    return buildStatus({
      hash,
      network,
      kind,
      status: TRANSACTION_NOT_FOUND,
      sources,
    });
  }

  function startPoller(key, network, hash) {
    const state = {
      key,
      network,
      hash,
      waiters: new Set(),
      timer: null,
      running: false,
      latest: null,
    };
    const schedule = (delay) => {
      if (closed) return;
      state.timer = setTimeout(tick, delay);
      state.timer.unref?.();
    };
    const tick = async () => {
      state.timer = null;
      if (state.waiters.size === 0) {
        pollers.delete(key);
        return;
      }
      if (state.running) return;
      state.running = true;
      try {
        const status = await resolveStatusPublic(network, hash);
        state.latest = status;
        for (const waiter of [...state.waiters]) {
          if (FINAL_TX_STATES.has(status.status)) {
            waiter.finish(status);
          }
        }
      } catch {
        // A failed poll keeps the waiter alive until its timeout.
      } finally {
        state.running = false;
      }
      if (state.waiters.size === 0) {
        pollers.delete(key);
        return;
      }
      schedule(pollIntervalMs);
    };
    state.start = () => schedule(pollIntervalMs);
    return state;
  }

  async function resolveStatusPublic(network, hash, { persist = true } = {}) {
    const record = await getStoredRecord(network, hash);
    const cacheKey = `${network}:${hash}`;
    if (record && FINAL_TX_STATES.has(record.state)) {
      const value = statusFromRecord(record);
      cacheFinal(cacheKey, value);
      return clone(value);
    }
    const cached = finalCache.get(cacheKey);
    if (cached && cached.expires > now()) return clone(cached.value);
    const status = await resolveStatus(network, hash, { record });
    if (FINAL_TX_STATES.has(status.status)) {
      cacheFinal(cacheKey, status);
      if (persist && record && record.state !== status.status) {
        const next = {
          ...record,
          ...recordFieldsFromStatus(status, record.kind),
          updatedAt: new Date(now()).toISOString(),
        };
        await persistRecord(next);
      }
    }
    return clone(status);
  }

  function waitForStatus(network, hash, waitMs, initial) {
    const key = `${network}:${hash}`;
    let state = pollers.get(key);
    if (!state) {
      state = startPoller(key, network, hash);
      pollers.set(key, state);
    }
    if (state.latest === null) state.latest = initial;
    return new Promise((resolve) => {
      const waiter = {
        done: false,
        finish: (status) => {
          if (waiter.done) return;
          waiter.done = true;
          clearTimeout(waiter.timer);
          state.waiters.delete(waiter);
          if (state.waiters.size === 0 && state.timer) {
            clearTimeout(state.timer);
            state.timer = null;
            pollers.delete(key);
          }
          resolve(clone(status));
        },
      };
      waiter.timer = setTimeout(() => {
        waiter.finish(state.latest ?? initial);
      }, waitMs);
      waiter.timer.unref?.();
      state.waiters.add(waiter);
      if (state.waiters.size === 1 && !state.timer && !state.running) {
        state.start();
      }
    });
  }

  async function getStatus({ hash, network, waitSeconds = 0 } = {}) {
    const normalizedHash = String(hash ?? "").trim().toLowerCase();
    if (!HASH_PATTERN.test(normalizedHash)) {
      throw new TransactionError(
        400,
        "INVALID_TRANSACTION_HASH",
        "Transaction hash must be 64 hexadecimal characters.",
      );
    }
    let config;
    try {
      config = resolveRequestNetwork(network);
    } catch (error) {
      throw new TransactionError(400, "UNSUPPORTED_NETWORK", error.message);
    }
    let waitMs = 0;
    if (waitSeconds !== undefined && waitSeconds !== null && waitSeconds !== "") {
      const numeric = Number(waitSeconds);
      if (!Number.isFinite(numeric) || numeric < 0) {
        throw new TransactionError(
          400,
          "INVALID_WAIT",
          "wait must be a non-negative number of seconds.",
        );
      }
      waitMs = Math.min(numeric, waitMaxSec) * 1000;
    }
    const status = await resolveStatusPublic(config.network, normalizedHash);
    if (waitMs > 0 && !FINAL_TX_STATES.has(status.status)) {
      return waitForStatus(config.network, normalizedHash, waitMs, status);
    }
    return status;
  }

  async function lookupBeforeRejection(network, hash, kind) {
    const record = await getStoredRecord(network, hash);
    return resolveStatus(network, hash, { record: record ?? { kind, hash, network, state: "pending", maxTime: null } });
  }

  function respond(statusCode, body) {
    return { statusCode, body: clone(body) };
  }

  async function submit({
    envelopeXdr,
    network,
    idempotencyHeader,
    requestId = null,
    subject = null,
  } = {}) {
    let networkConfig;
    try {
      networkConfig = resolveRequestNetwork(network);
    } catch (error) {
      throw new TransactionError(400, "UNSUPPORTED_NETWORK", error.message);
    }
    const parsed = parseSignedEnvelope(envelopeXdr, networkConfig, { nowMs: now() });
    const netKey = networkConfig.network;

    let idempotency = null;
    if (idempotencyHeader !== undefined && idempotencyHeader !== null) {
      if (
        typeof idempotencyHeader !== "string" ||
        idempotencyHeader.trim() === "" ||
        idempotencyHeader.length > MAX_IDEMPOTENCY_KEY_LENGTH
      ) {
        throw new TransactionError(
          400,
          "INVALID_IDEMPOTENCY_KEY",
          `Idempotency-Key must be a non-empty string of at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters.`,
        );
      }
      idempotency = idempotencyHeader.trim();
    }

    const bindingKey = idempotency ? idempotencyKey(netKey, idempotency) : null;
    if (bindingKey) {
      const bound = await store.get(bindingKey);
      if (bound && bound.hash !== parsed.hash) {
        throw new TransactionError(
          409,
          "IDEMPOTENCY_CONFLICT",
          "This Idempotency-Key was already used with a different envelope.",
        );
      }
    }

    const flightKey = `${netKey}:${parsed.hash}`;
    if (inFlight.has(flightKey)) {
      return clone(await inFlight.get(flightKey));
    }
    const existing = await getStoredRecord(netKey, parsed.hash);
    if (inFlight.has(flightKey)) {
      return clone(await inFlight.get(flightKey));
    }
    if (existing) {
      return respond(existing.state === "pending" ? 202 : 200, existing);
    }

    const work = (async () => {
      let replay = null;
      let conflict = false;
      let created = null;
      await store.transaction(async (tx) => {
        if (bindingKey) {
          const bound = tx.get(bindingKey);
          if (bound && bound.hash !== parsed.hash) {
            conflict = true;
            return;
          }
        }
        const stored = tx.get(recordKey(netKey, parsed.hash));
        if (stored) {
          replay = stored;
          return;
        }
        if (bindingKey) {
          tx.put(bindingKey, { hash: parsed.hash, network: netKey });
        }
        const createdAt = new Date(now()).toISOString();
        created = {
          hash: parsed.hash,
          innerHash: parsed.innerHash,
          network: netKey,
          kind: parsed.kind,
          state: "pending",
          resultCodes: { transaction: null, operations: [] },
          ledger: null,
          closeTime: null,
          feeCharged: null,
          soroban: parsed.kind === "soroban" ? { returnValue: null, diagnosticSummary: null } : null,
          maxTime: parsed.maxTime,
          createdAt,
          updatedAt: createdAt,
          attempts: 1,
          errorCode: null,
          errorMessage: null,
        };
        tx.put(recordKey(netKey, parsed.hash), created);
      });
      if (conflict) {
        throw new TransactionError(
          409,
          "IDEMPOTENCY_CONFLICT",
          "This Idempotency-Key was already used with a different envelope.",
        );
      }
      if (replay) {
        return respond(replay.state === "pending" ? 202 : 200, replay);
      }

      let outcome = null;
      let rejection = null;
      try {
        if (parsed.kind === "soroban") {
          const client = rpcFor(netKey);
          if (!client || typeof client.sendTransaction !== "function") {
            throw Object.assign(new Error("Soroban RPC sendTransaction is unavailable."), {});
          }
          const response = await client.sendTransaction(parsed.tx);
          outcome = interpretRpcSubmission(response);
        } else {
          const server = horizonFor(netKey);
          if (!server || typeof server.submitTransaction !== "function") {
            throw Object.assign(new Error("Horizon submitTransaction is unavailable."), {});
          }
          const response = await server.submitTransaction(parsed.tx);
          outcome = interpretHorizonSubmission(response);
        }
      } catch (error) {
        const classified = classifyUpstreamError(error);
        if (classified.ambiguous) {
          outcome = { state: "pending" };
        } else {
          // tx_bad_seq can mean an earlier identical submission actually
          // applied. Resolve by hash before reporting a rejection.
          if (classified.resultCodes?.transaction === "tx_bad_seq") {
            const resolved = await lookupBeforeRejection(netKey, parsed.hash, parsed.kind);
            if (FINAL_TX_STATES.has(resolved.status)) {
              outcome = {
                state: resolved.status,
                ledger: resolved.ledger,
                closeTime: resolved.closeTime,
                feeCharged: resolved.feeCharged,
                resultCodes: resolved.resultCodes,
                soroban: resolved.soroban,
                errorCode: null,
                errorMessage: null,
              };
            }
          }
          if (!outcome) {
            rejection = classified;
            outcome = {
              state: "failed",
              resultCodes: classified.resultCodes,
              errorCode: classified.resultCodes?.transaction ?? "TRANSACTION_REJECTED",
              errorMessage: classified.message,
            };
          }
        }
      }

      const updatedAt = new Date(now()).toISOString();
      const nextRecord = await store.transaction(async (tx) => {
        const current = tx.get(recordKey(netKey, parsed.hash)) ?? created;
        const next = {
          ...current,
          ...outcome,
          state: outcome.state,
          updatedAt,
        };
        tx.put(recordKey(netKey, parsed.hash), next);
        writeAuditEntryInTransaction(tx, {
          requestId,
          subject: subject ?? "anonymous",
          network: netKey,
          action: "transaction.submit",
          params: {
            hash: parsed.hash,
            kind: parsed.kind,
            envelopeXdr: parsed.envelopeXdr,
          },
          outcome: next.state,
        }, { now });
        return next;
      });

      if (rejection) {
        throw new TransactionError(
          rejection.status >= 400 && rejection.status < 500 ? 400 : 502,
          "TRANSACTION_REJECTED",
          rejection.message,
          { resultCodes: rejection.resultCodes, record: nextRecord },
        );
      }
      if (rejection === null && outcome.state === "failed" && outcome.errorMessage) {
        // A Horvitz/upstream definitive HTTP rejection was handled above; a
        // Horizon successful:false response is a final failed record.
      }
      scheduleReconcile();
      return respond(nextRecord.state === "pending" ? 202 : 200, nextRecord);
    })();

    inFlight.set(flightKey, work);
    try {
      return await work;
    } finally {
      inFlight.delete(flightKey);
    }
  }

  const reconciling = new Set();

  async function reconcilePending() {
    const rows = store.range({ prefix: TX_RECORD_PREFIX });
    const pending = rows
      .map((row) => row.value)
      .filter((record) => record && record.state === "pending");
    const results = [];
    for (const record of pending) {
      const key = `${record.network}:${record.hash}`;
      if (reconciling.has(key)) continue;
      reconciling.add(key);
      try {
        const status = await resolveStatusPublic(record.network, record.hash, { persist: false });
        let nextState = status.status;
        if (!FINAL_TX_STATES.has(nextState)) {
          const nowMs = now();
          if (record.maxTime !== null && record.maxTime !== undefined) {
            if (Math.floor(nowMs / 1000) > record.maxTime) nextState = "expired";
          } else if (nowMs - Date.parse(record.createdAt) >= maxPendingMs) {
            nextState = "expired";
          }
        }
        if (!FINAL_TX_STATES.has(nextState)) continue;
        const updated = await store.transaction(async (tx) => {
          const current = tx.get(recordKey(record.network, record.hash));
          if (!current || current.state !== "pending") return null;
          const fields = nextState === "expired"
            ? {
                state: "expired",
                resultCodes: current.resultCodes,
                ledger: current.ledger,
                closeTime: current.closeTime,
                feeCharged: current.feeCharged,
                soroban: current.soroban,
              }
            : recordFieldsFromStatus(status, current.kind);
          const next = {
            ...current,
            ...fields,
            state: nextState,
            updatedAt: new Date(now()).toISOString(),
          };
          tx.put(recordKey(record.network, record.hash), next);
          writeAuditEntryInTransaction(tx, {
            requestId: null,
            subject: "system",
            network: record.network,
            action: "transaction.reconcile",
            params: { hash: record.hash, previousState: "pending" },
            outcome: nextState,
          }, { now });
          return next;
        });
        if (updated) results.push(updated);
      } catch {
        // Reconciler keeps pending records until a later pass.
      } finally {
        reconciling.delete(key);
      }
    }
    return results;
  }

  function scheduleReconcile() {
    if (!autoReconcile || reconcileIntervalMs <= 0 || reconcileTimer || closed) return;
    reconcileTimer = setInterval(() => {
      void reconcilePending().catch(() => {});
    }, reconcileIntervalMs);
    reconcileTimer.unref?.();
  }

  function close() {
    closed = true;
    if (reconcileTimer) {
      clearInterval(reconcileTimer);
      reconcileTimer = null;
    }
    for (const state of pollers.values()) {
      if (state.timer) clearTimeout(state.timer);
      for (const waiter of [...state.waiters]) {
        waiter.finish(state.latest ?? buildStatus({
          hash: state.hash,
          network: state.network,
          status: "pending",
          sources: [],
        }));
      }
    }
    pollers.clear();
  }

  return {
    submit,
    getStatus,
    reconcilePending,
    close,
    scheduleReconcile,
  };
}
