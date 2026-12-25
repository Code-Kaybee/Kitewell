import * as StellarSdk from "@stellar/stellar-sdk";
import { getActiveNetwork, getActiveNetworkId } from "./network";
import { buildTransactionExplorerUrl } from "./explorerLink";
import { fetchTransactionStatus } from "./api";

/**
 * Follow a submitted transaction until the network settles it.
 *
 * The lab shows a hash right after submit, which says nothing about whether the
 * transaction landed. This module polls Horizon for that hash and reports
 * `pending`, `success`, `failed` or `expired`, so a queued transaction never
 * looks like a failed one. The Horizon read, the clock and the timer are
 * injected, which keeps the polling rules testable in the Node environment and
 * lets the same watch serve a submitted transaction and a pasted hash.
 *
 * When a ledger clock (#772) is supplied the watch wakes on each closed
 * ledger instead of running a private timer, while keeping its deadline: a
 * deadline timer still fires if no ledger closes in time, so expiry is
 * reported on schedule even during a long pause in ledger closes. Without a
 * clock it falls back to the legacy interval poll (kept for callers/tests
 * that have no clock yet).
 */

const TRANSACTION_HASH = /^[0-9a-fA-F]{64}$/;

/** The states the watch can report, in the order a transaction moves through them. */
export const TX_STATUSES = Object.freeze(["pending", "success", "failed", "expired"]);

/**
 * Legacy fallback delay between Horizon reads, used only when no ledger
 * clock is supplied. With a clock the watch wakes per ledger and this
 * constant plays no part. It stays exported because existing tests and
 * callers reference it.
 */
export const TX_POLL_INTERVAL_MS = 2000;

/**
 * How long to keep looking when the envelope's max time is unknown: the lab
 * builds every transaction with a 180 second timeout, so a watch that cannot
 * read a max time still stops on the same horizon.
 */
export const TX_WATCH_WINDOW_MS = 180000;

/**
 * Validate a transaction hash and put it in the lowercase form Horizon and the
 * explorers use.
 *
 * @param {string} hash 64 hexadecimal characters, any case.
 * @returns {string} The lowercase hash.
 */
export function normaliseTxHash(hash) {
  const trimmed = typeof hash === "string" ? hash.trim() : "";
  if (!TRANSACTION_HASH.test(trimmed)) {
    throw new Error("Transaction hash must be 64 hexadecimal characters.");
  }
  return trimmed.toLowerCase();
}

function secondsToMillis(value) {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
}

/**
 * The absolute time a signed envelope stops being valid, from its timebounds.
 *
 * @param {string} envelopeXdr Signed (or fee-bumped) transaction envelope.
 * @param {object} [options]
 * @param {string} [options.networkPassphrase] Passphrase the envelope was built on.
 * @returns {number|null} Deadline in milliseconds, or null when the envelope has
 *   no max time (TimeoutInfinite).
 */
export function deadlineFromEnvelope(envelopeXdr, { networkPassphrase = getActiveNetwork().passphrase } = {}) {
  let transaction;
  try {
    transaction = StellarSdk.TransactionBuilder.fromXDR(envelopeXdr, networkPassphrase);
  } catch {
    throw new Error("The transaction envelope could not be read.");
  }
  // A fee bump carries its timeout on the transaction inside it.
  const timeBounds = transaction.timeBounds ?? transaction.innerTransaction?.timeBounds;
  return secondsToMillis(timeBounds?.maxTime);
}

/**
 * Read one Horizon transaction record into the states the watch reports.
 *
 * @param {object} record Horizon transaction resource.
 * @returns {{ status: "success"|"failed", code: string|null, operationCodes: string[] }}
 */
export function txStatusFromRecord(record) {
  const codes = record?.result_codes ?? {};
  return {
    status: record?.successful === true ? "success" : "failed",
    code: codes.transaction ?? null,
    operationCodes: Array.isArray(codes.operations) ? codes.operations : [],
  };
}

function isMissing(error) {
  return error instanceof StellarSdk.NotFoundError || error?.response?.status === 404;
}

/**
 * Backend-backed status loader: long-polls `GET /api/transactions/:hash` and
 * returns the normalised backend payload. Throws an error with
 * `backendUnavailable = true` when the backend cannot be reached so the watch
 * can fall back to direct Horizon reads.
 *
 * @param {string} hash Transaction hash.
 * @param {object} [options]
 * @param {string} [options.networkId] Network id sent to the backend.
 * @param {number} [options.waitSeconds] Server-side long-poll bound.
 * @param {typeof fetch} [options.fetchFn] Injectable fetch for tests.
 */
export function loadTransactionStatusViaBackend(hash, options = {}) {
  return fetchTransactionStatus(normaliseTxHash(hash), {
    network: options.networkId ?? getActiveNetworkId(),
    waitSeconds: options.waitSeconds,
    signal: options.signal,
  });
}

/** One readable clause out of whatever Horizon or a transport threw. */
function reason(error) {
  const text = String(error?.message ?? error ?? "")
    .split("\n")[0]
    .trim()
    .replace(/\.+$/, "");
  return text || "Horizon did not answer";
}

function readServer() {
  return new StellarSdk.Horizon.Server(getActiveNetwork().horizonUrl);
}

function resolveDeadlineMs({ deadlineMs, envelopeXdr, windowMs, nowMs, networkPassphrase }) {
  if (deadlineMs !== undefined && deadlineMs !== null) return Number(deadlineMs);
  if (envelopeXdr) {
    const fromEnvelope = deadlineFromEnvelope(envelopeXdr, { networkPassphrase });
    if (fromEnvelope !== null) return fromEnvelope;
  }
  return nowMs() + Number(windowMs);
}


/**
 * Wake-on-ledger plumbing for a clock-driven watch. The subscription lives
 * for the whole watch; a ledger that closes while a Horizon read is in
 * flight is queued so the next wait returns immediately instead of missing
 * the tick. Returns null when there is no usable clock (caller falls back
 * to the interval timer).
 */
function ledgerWake(clock, { setTimeoutFn, clearTimeoutFn, nowMs }) {
  if (!clock || typeof clock.subscribe !== "function") return null;
  let resolveWait = null;
  let queued = false;
  let unsubscribe;
  let subscribing = true;
  try {
    unsubscribe = clock.subscribe(() => {
      // Ignore the clock's immediate delivery of its current latest: the
      // first Horizon read already reflects it.
      if (subscribing) return;
      if (resolveWait) {
        const resolve = resolveWait;
        resolveWait = null;
        resolve();
      } else {
        queued = true;
      }
    });
  } catch {
    return null;
  } finally {
    subscribing = false;
  }
  return {
    /** Resolve on the next ledger, or at `deadline` if none closes first. */
    wait(deadline) {
      if (queued) {
        queued = false;
        return Promise.resolve();
      }
      const remaining = deadline - nowMs();
      if (remaining <= 0) return Promise.resolve();
      return new Promise((resolve) => {
        const timer = setTimeoutFn(() => {
          if (resolveWait === finish) resolveWait = null;
          resolve();
        }, remaining);
        const finish = () => {
          clearTimeoutFn(timer);
          resolve();
        };
        resolveWait = finish;
      });
    },
    dispose() {
      resolveWait = null;
      try {
        unsubscribe?.();
      } catch {
        // Disposal must not mask the watch result.
      }
    },
  };
}

/**
 * Poll Horizon for one transaction until it settles.
 *
 * @param {object} options
 * @param {string} options.hash Transaction to follow.
 * @param {(hash: string) => Promise<object>} [options.loadTransaction] Horizon read.
 * @param {boolean} [options.useBackend] Use the backend long-poll loader first
 *   and fall back to the Horizon loader when the backend is unreachable.
 * @param {(hash: string) => Promise<object>} [options.loadBackendStatus]
 *   Override the backend loader (tests).
 * @param {number} [options.deadlineMs] Absolute stop time; wins over `envelopeXdr`.
 * @param {string} [options.envelopeXdr] Envelope to read the max time from.
 * @param {number} [options.windowMs] Watch length when no max time is known.
 * @param {number} [options.intervalMs] Fallback delay between reads when no
 *   ledger clock is supplied; ignored when one is.
 * @param {object} [options.clock] Ledger clock (`ledgerClock` alias accepted);
 *   the watch wakes on each closed ledger while keeping its deadline.
 * @param {() => number} [options.nowMs] Clock.
 * @param {(ms: number) => Promise<void>} [options.sleep] Fallback timer.
 * @param {Function} [options.setTimeoutFn] Deadline timer injection (tests).
 * @param {Function} [options.clearTimeoutFn] Deadline timer injection (tests).
 * @param {string} [options.networkPassphrase] Passphrase for `envelopeXdr`.
 * @param {string} [options.networkId] Network the explorer link points at.
 * @param {(hash: string) => string} [options.explorerUrlFor] Explorer link builder.
 * @param {(snapshot: object) => void} [options.onUpdate] Called per read.
 * @returns {Promise<{ hash: string, status: string, code: string|null,
 *   operationCodes: string[], attempts: number, explorerUrl: string }>}
 */
export async function watchTransactionStatus({
  hash,
  loadTransaction = (value) => readServer().transactions().transaction(value).call(),
  useBackend = false,
  loadBackendStatus = null,
  deadlineMs = null,
  envelopeXdr = null,
  windowMs = TX_WATCH_WINDOW_MS,
  intervalMs = TX_POLL_INTERVAL_MS,
  clock = null,
  ledgerClock = null,
  nowMs = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  setTimeoutFn = (fn, ms) => setTimeout(fn, ms),
  clearTimeoutFn = (id) => clearTimeout(id),
  networkPassphrase = getActiveNetwork().passphrase,
  networkId = getActiveNetworkId(),
  explorerUrlFor = (value) => buildTransactionExplorerUrl(networkId, value),
  onUpdate,
} = {}) {
  const txHash = normaliseTxHash(hash);
  const deadline = resolveDeadlineMs({
    deadlineMs,
    envelopeXdr,
    windowMs,
    nowMs,
    networkPassphrase,
  });
  if (!Number.isFinite(deadline) || deadline <= 0) {
    throw new Error("The transaction watch needs a deadline in milliseconds.");
  }
  const explorerUrl = explorerUrlFor(txHash);

  const wake = ledgerWake(clock ?? ledgerClock, {
    setTimeoutFn,
    clearTimeoutFn,
    nowMs,
  });
  let backendLoader = useBackend ? (loadBackendStatus ?? ((value) => {
    const remainingSec = Math.max(1, Math.min(20, Math.ceil((deadline - nowMs()) / 1000)));
    return loadTransactionStatusViaBackend(value, {
      networkId,
      waitSeconds: remainingSec,
    });
  })) : null;

  let attempts = 0;
  try {
    for (;;) {
      let record = null;

      if (backendLoader) {
        try {
          const payload = await backendLoader(txHash);
          attempts += 1;
          const raw = String(payload?.status ?? "").toLowerCase();
          let status = "pending";
          if (raw === "success" || raw === "failed" || raw === "expired") status = raw;
          else if (raw === "pending" || raw === "unknown") status = "pending";
          else status = "pending";
          if (status === "pending" && nowMs() >= deadline) status = "expired";
          const codes = payload?.resultCodes ?? {};
          const snapshot = {
            hash: txHash,
            explorerUrl,
            attempts,
            status,
            code: codes.transaction ?? null,
            operationCodes: Array.isArray(codes.operations) ? codes.operations : [],
          };
          onUpdate?.(snapshot);
          if (snapshot.status !== "pending") return snapshot;
          // The backend long-poll already waited; keep watching until final.
          if (nowMs() >= deadline) {
            const expired = { ...snapshot, status: "expired", code: null, operationCodes: [] };
            onUpdate?.(expired);
            return expired;
          }
          if (payload?.status === "unknown") {
            // Unknown is not cached by the backend; wait one interval before
            // asking again so the loop cannot spin.
            if (wake) await wake.wait(deadline);
            else await sleep(intervalMs);
          }
          continue;
        } catch (error) {
          if (error?.backendUnavailable) {
            backendLoader = null;
          } else {
            throw error;
          }
        }
      }

      attempts += 1;
      try {
        record = await loadTransaction(txHash);
      } catch (error) {
        if (!isMissing(error)) {
          throw new Error(
            `The transaction watch could not read the transaction: ${reason(error)}.`,
            { cause: error }
          );
        }
      }

      let snapshot;
      if (record) {
        snapshot = { hash: txHash, explorerUrl, attempts, ...txStatusFromRecord(record) };
      } else if (nowMs() >= deadline) {
        snapshot = {
          hash: txHash,
          explorerUrl,
          attempts,
          status: "expired",
          code: null,
          operationCodes: [],
        };
      } else {
        snapshot = {
          hash: txHash,
          explorerUrl,
          attempts,
          status: "pending",
          code: null,
          operationCodes: [],
        };
      }
      onUpdate?.(snapshot);
      // Success, a failed result and the passed max time all end the watch; only a
      // transaction nobody has heard of yet keeps it running.
      if (snapshot.status !== "pending") return snapshot;
      if (wake) {
        await wake.wait(deadline);
      } else {
        await sleep(intervalMs);
      }
    }
  } finally {
    wake?.dispose();
  }
}

/**
 * The line the lab shows for one snapshot, with the explorer link beside it.
 *
 * @param {object} snapshot Snapshot from {@link watchTransactionStatus}.
 * @returns {{ status: string, text: string, explorerUrl: string }}
 */
export function txStatusPresentation(snapshot) {
  const { status, code, operationCodes, explorerUrl } = snapshot ?? {};
  if (!TX_STATUSES.includes(status)) {
    throw new Error(`Unknown transaction status: ${status}`);
  }

  const detail =
    status === "failed"
      ? [code, operationCodes?.[0]].filter(Boolean).join(" / ")
      : null;

  const texts = {
    pending: "Waiting for the network to confirm this transaction.",
    success: "The transaction is on the ledger.",
    failed: detail ? `The transaction failed: ${detail}.` : "The transaction failed.",
    expired:
      "Nothing reached the ledger before the transaction's max time, so it never landed.",
  };

  return { status, text: texts[status], explorerUrl };
}
