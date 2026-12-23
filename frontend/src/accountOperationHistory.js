import * as StellarSdk from "@stellar/stellar-sdk";
import { rowsToCsv } from "./csvExport";
import { mapTransactionFee, mapTransactionSources } from "./historyFee";
import { paymentMemoFields } from "./paymentMemo";
import { retryWithBackoff } from "./retryWithBackoff";
import { withHorizon429Backoff } from "./stellar";

export const ACCOUNT_OPERATION_HISTORY_PAGE_SIZE = 200;
export const ACCOUNT_OPERATION_HISTORY_CSV_COLUMNS = Object.freeze([
  "id",
  "paging_token",
  "type",
  "created_at",
  "transaction_hash",
  "source_account",
  "amount",
  "asset_type",
  "asset_code",
  "asset_issuer",
  "from",
  "to",
  "fee_charged",
  "operation_count",
  "fee_bumped",
  "transaction_source_account",
  "transaction_fee_account",
  "memo_type",
  "memo",
  "memo_bytes",
  "operation_json",
]);

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const RETRYABLE_STATUS = new Set([408, 425, 500, 502, 503, 504]);

/**
 * Stream all operations for an account in ascending Horizon order.
 *
 * Each yielded checkpoint contains only one bounded chunk:
 * `{ records, cursor, counts, done }`. Pass its cursor and counts back as
 * `cursor` and `counts` to resume without retaining previous records. Abort
 * with `signal`; an AbortError carries the latest safe checkpoint as
 * `error.checkpoint`.
 *
 * Dates are inclusive. Date-only bounds are interpreted as UTC calendar
 * days; timestamp bounds are compared at their exact instant. The account's
 * operation endpoint has no date predicate, so older operations are scanned
 * and skipped until the range is reached.
 *
 * @param {object} options
 * @param {string} options.accountId Stellar public key.
 * @param {string} options.from Inclusive ISO date or timestamp.
 * @param {string} options.to Inclusive ISO date or timestamp.
 * @param {string[]} [options.recordTypes] Exact Horizon operation types;
 *   omitted means all types.
 * @param {number} [options.pageSize=200] Horizon page size, capped at 200.
 * @param {number} [options.chunkSize=100] Maximum scanned records per yield.
 * @param {string|null} [options.cursor] Horizon paging token for resuming.
 * @param {object} [options.counts] Counts returned by an earlier checkpoint.
 * @param {AbortSignal} [options.signal]
 * @param {string} options.horizonUrl Required when no server is injected.
 * @param {object} [options.server] Horizon-compatible server, primarily for tests.
 * @yields {{records: object[], cursor: string|null, counts: object, done: boolean}}
 */
export async function* streamAccountOperationHistory(options = {}) {
  const {
    accountId,
    from,
    to,
    recordTypes,
    pageSize = ACCOUNT_OPERATION_HISTORY_PAGE_SIZE,
    chunkSize = 100,
    cursor: initialCursor = null,
    counts: initialCounts,
    signal,
    horizonUrl,
    server: injectedServer,
  } = options;

  if (typeof accountId !== "string" || !accountId.trim()) {
    throw new TypeError("accountId must be a non-empty string");
  }
  const fromTime = parseDateBound(from, "from", false);
  const toTime = parseDateBound(to, "to", true);
  if (fromTime > toTime) throw new RangeError("from is after to");
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > ACCOUNT_OPERATION_HISTORY_PAGE_SIZE) {
    throw new RangeError(`pageSize must be an integer from 1 to ${ACCOUNT_OPERATION_HISTORY_PAGE_SIZE}`);
  }
  if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > pageSize) {
    throw new RangeError("chunkSize must be an integer from 1 to pageSize");
  }
  if (recordTypes != null && (!Array.isArray(recordTypes) ||
      recordTypes.some((type) => typeof type !== "string" || !type))) {
    throw new TypeError("recordTypes must be an array of non-empty strings");
  }

  const selectedTypes = recordTypes == null ? null : new Set(recordTypes);
  if (!injectedServer && (typeof horizonUrl !== "string" || !horizonUrl.trim())) {
    throw new Error("A Horizon URL from the active network context is required.");
  }
  const server = injectedServer ?? new StellarSdk.Horizon.Server(horizonUrl);
  const typeCounts = new Map(Object.entries(initialCounts?.byType ?? {}).map(
    ([type, count]) => [type, nonNegativeCount(count)]
  ));
  const counts = {
    pages: nonNegativeCount(initialCounts?.pages),
    scanned: nonNegativeCount(initialCounts?.scanned),
    inRange: nonNegativeCount(initialCounts?.inRange),
    selected: nonNegativeCount(initialCounts?.selected),
    reachedAt: typeof initialCounts?.reachedAt === "string" ? initialCounts.reachedAt : null,
  };
  let cursor = initialCursor == null ? null : String(initialCursor);
  let checkpoint = snapshot([], cursor, counts, typeCounts, false);

  try {
    throwIfAborted(signal, checkpoint);
    let done = false;
    while (!done) {
      throwIfAborted(signal, checkpoint);
      let request = server
        .operations()
        .forAccount(accountId)
        .limit(pageSize)
        .order("asc")
        .join("transactions");
      if (cursor != null) request = request.cursor(cursor);

      const response = await retryWithBackoff(
        () => withHorizon429Backoff(
          () => awaitWithSignal(request.call(), signal, checkpoint),
          { signal }
        ),
        {
          maxAttempts: 3,
          shouldRetry: (error) => {
            if (signal?.aborted) return false;
            const status = error?.cause?.response?.status ??
              error?.response?.status ??
              error?.cause?.status ??
              error?.status;
            if (error?.message === "The network asked the lab to slow down.") {
              return status === 429;
            }
            return status == null || RETRYABLE_STATUS.has(status);
          },
          sleep: (ms) => abortableSleep(ms, signal, checkpoint),
        }
      );
      throwIfAborted(signal, checkpoint);

      const pageRecords = Array.isArray(response?.records) ? response.records : [];
      counts.pages += 1;
      if (pageRecords.length === 0) {
        done = true;
        checkpoint = snapshot([], cursor, counts, typeCounts, true);
        yield checkpoint;
        return;
      }

      let chunkRecords = [];
      let chunkScanned = 0;
      let endedAtUpperBound = false;

      const publishChunk = (isDone = false) => {
        if (chunkScanned === 0 && !isDone) return null;
        checkpoint = snapshot(chunkRecords, cursor, counts, typeCounts, isDone);
        chunkRecords = [];
        chunkScanned = 0;
        return checkpoint;
      };

      for (const operation of pageRecords) {
        throwIfAborted(signal, checkpoint);
        const operationTime = Date.parse(operation?.created_at);
        if (Number.isFinite(operationTime) && operationTime > toTime) {
          endedAtUpperBound = true;
          done = true;
          break;
        }

        const token = operation?.paging_token ?? operation?.id;
        if (token == null || String(token) === "") {
          throw new Error("Horizon operation is missing a paging token");
        }
        cursor = String(token);
        counts.scanned += 1;
        if (typeof operation?.created_at === "string") {
          counts.reachedAt = operation.created_at;
        }
        chunkScanned += 1;

        if (Number.isFinite(operationTime) && operationTime >= fromTime) {
          counts.inRange += 1;
          if (selectedTypes == null || selectedTypes.has(operation.type)) {
            const record = enrichOperation(operation);
            chunkRecords.push(record);
            counts.selected += 1;
            typeCounts.set(operation.type, (typeCounts.get(operation.type) ?? 0) + 1);
          }
        }

        if (chunkScanned >= chunkSize) {
          const progress = publishChunk();
          if (progress) yield progress;
        }
      }

      const pageIsShort = pageRecords.length < pageSize;
      if (endedAtUpperBound || pageIsShort) done = true;
      const progress = publishChunk(done);
      if (progress) yield progress;
      else if (done) {
        checkpoint = snapshot([], cursor, counts, typeCounts, true);
        yield checkpoint;
      }
    }
  } catch (error) {
    if (signal?.aborted) throw createAbortError(signal, checkpoint, error);
    throw error;
  }
}

/** Convert an enriched chunk to stable, fixed-column CSV. */
export function accountOperationsToCsv(records) {
  const rows = (Array.isArray(records) ? records : []).map((record) => ({
    ...record,
    operation_json: stableJsonStringify(record),
  }));
  return rowsToCsv(rows, ACCOUNT_OPERATION_HISTORY_CSV_COLUMNS);
}

/** Convert records to deterministic JSON Lines (one canonical JSON object per line). */
export function accountOperationsToJsonl(records) {
  const rows = Array.isArray(records) ? records : [];
  return rows.map(stableJsonStringify).join("\n") + (rows.length ? "\n" : "");
}

function enrichOperation(operation) {
  const transaction = operation.transaction;
  const fee = mapTransactionFee(transaction);
  const sources = mapTransactionSources(transaction);
  return {
    ...operation,
    fee_charged: fee.fee_charged,
    operation_count: fee.operation_count,
    fee_bumped: fee.fee_bumped,
    transaction_source_account: sources.source_account,
    transaction_fee_account: sources.fee_account,
    ...paymentMemoFields(transaction),
  };
}

function stableJsonStringify(value) {
  return JSON.stringify(sortObjectKeys(value));
}

function sortObjectKeys(value) {
  if (Array.isArray(value)) return value.map(sortObjectKeys);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value).sort().map((key) => [key, sortObjectKeys(value[key])])
  );
}

function parseDateBound(value, name, endOfDate) {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(`${name} must be an ISO date or timestamp`);
  }
  const text = value.trim();
  if (DATE_ONLY.test(text)) {
    const parsed = Date.parse(`${text}T00:00:00.000Z`);
    if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== text) {
      throw new TypeError(`${name} must be a valid ISO date or timestamp`);
    }
    return endOfDate ? parsed + 86_399_999 : parsed;
  }
  const parsed = Date.parse(text);
  if (!Number.isFinite(parsed)) {
    throw new TypeError(`${name} must be a valid ISO date or timestamp`);
  }
  return parsed;
}

function nonNegativeCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function snapshot(records, cursor, counts, typeCounts, done) {
  return {
    records: records.slice(),
    cursor,
    counts: {
      ...counts,
      byType: Object.fromEntries([...typeCounts.entries()].sort(([a], [b]) => (
        String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0
      ))),
    },
    done,
  };
}

function throwIfAborted(signal, checkpoint) {
  if (signal?.aborted) throw createAbortError(signal, checkpoint);
}

function createAbortError(signal, checkpoint, cause) {
  const error = new Error("Account operation history fetch was cancelled", { cause });
  error.name = "AbortError";
  error.checkpoint = checkpoint;
  error.cursor = checkpoint.cursor;
  error.counts = checkpoint.counts;
  if (signal?.reason !== undefined) error.abortReason = signal.reason;
  return error;
}

function awaitWithSignal(promise, signal, checkpoint) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(createAbortError(signal, checkpoint));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(createAbortError(signal, checkpoint));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

function abortableSleep(ms, signal, checkpoint) {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.reject(createAbortError(signal, checkpoint));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal, checkpoint));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
