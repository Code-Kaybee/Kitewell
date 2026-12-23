/**
 * Per-network, per-account sequence coordinator for classic submissions.
 *
 * Horizon sequence numbers are handed out locally while earlier transactions
 * are still pending, and submissions for one account leave in sequence order.
 */

import * as StellarSdk from "@stellar/stellar-sdk";

const STORAGE_KEY = "kitewell.sequence.v1";

/**
 * An unsent build (a preview, or a form that failed after loading the account)
 * holds back later submissions for at most this long.
 */
export const STALE_BUILD_MS = 15_000;

const slots = new Map();

let activeNetworkId = null;
let activeAccountId = null;
let storageListening = false;

function slotKey(networkId, accountId) {
  return `${networkId}:${accountId}`;
}

/** Callers pass the flow's network id; without one the slot is shared. */
function currentNetworkId(networkId) {
  return networkId || "default";
}

function emptySlot() {
  return {
    chainSequence: null,
    nextAccountSequence: null,
    reservations: [],
    nextId: 1,
    rebuildUsed: false,
    loadedAccount: null,
    lock: Promise.resolve(),
  };
}

function withSlotLock(slot, work) {
  const run = slot.lock.then(work, work);
  slot.lock = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function getSlot(networkId, accountId) {
  const key = slotKey(networkId, accountId);
  if (!slots.has(key)) slots.set(key, emptySlot());
  return slots.get(key);
}

function accountSequence(account) {
  if (typeof account?.sequenceNumber === "function") return String(account.sequenceNumber());
  return String(account?.sequence ?? "0");
}

function reservedAccount(account, sequence) {
  const accountId =
    typeof account.accountId === "function"
      ? account.accountId()
      : account.account_id || account.id;
  const reserved = new StellarSdk.Account(accountId, String(sequence));
  return new Proxy(reserved, {
    get(target, property, receiver) {
      if (property in target) return Reflect.get(target, property, receiver);
      const value = account[property];
      return typeof value === "function" ? value.bind(account) : value;
    },
  });
}

function pendingReservations(slot) {
  return slot.reservations.filter((item) => item.state === "built" || item.state === "waiting" || item.state === "sending");
}

function isStaleBuild(item, now) {
  return item.state === "built" && now - (item.createdAt ?? 0) >= STALE_BUILD_MS;
}

/** True when `item` must settle before a later sequence may be sent. */
function blocksLater(item, now) {
  if (item.state === "waiting" || item.state === "sending") return true;
  return item.state === "built" && !isStaleBuild(item, now);
}

/**
 * Drop unsent builds that went stale, so they never block later submissions.
 * If one is submitted afterwards it is refused and must be built again.
 */
function expireStaleBuilds(slot, now = Date.now()) {
  let expired = false;
  for (const item of slot.reservations) {
    if (isStaleBuild(item, now)) {
      item.state = "invalid";
      item.reason = `Transaction sequence ${item.txSequence} was built but not sent. Build and sign it again.`;
      expired = true;
    }
  }
  if (expired) {
    const open = pendingReservations(slot);
    slot.nextAccountSequence = open.length
      ? open.reduce(
          (max, item) => (BigInt(item.txSequence) > BigInt(max) ? item.txSequence : max),
          open[0].txSequence
        )
      : null;
  }
  // Keep the list bounded: drop settled entries and all but the latest
  // invalid ones (kept so a late submit of one is refused with its reason).
  const invalid = slot.reservations.filter((item) => item.state === "invalid");
  const dropInvalid = new Set(invalid.slice(0, Math.max(0, invalid.length - 20)));
  slot.reservations = slot.reservations.filter(
    (item) => item.state !== "settled" && !dropInvalid.has(item)
  );
  return expired;
}

function readStoredSequences() {
  try {
    const raw = globalThis.localStorage?.getItem?.(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeStoredSequence(networkId, accountId, sequence) {
  try {
    const stored = readStoredSequences();
    stored[slotKey(networkId, accountId)] = String(sequence);
    globalThis.localStorage?.setItem?.(STORAGE_KEY, JSON.stringify(stored));
  } catch {
    /* quota or private mode: local numbering still works in this tab */
  }
}

function invalidatePending(slot, reason) {
  const invalidated = [];
  for (const reservation of slot.reservations) {
    if (reservation.state === "built" || reservation.state === "waiting") {
      reservation.state = "invalid";
      reservation.reason = reason;
      reservation.release?.();
      invalidated.push(reservation);
    }
  }
  return invalidated;
}

function noteChainSequence(networkId, accountId, sequence) {
  const slot = getSlot(networkId, accountId);
  const next = BigInt(sequence);
  if (slot.chainSequence != null && next > BigInt(slot.chainSequence) && pendingReservations(slot).length) {
    const expected = BigInt(slot.chainSequence);
    const ours = slot.reservations.some(
      (item) => item.state === "sending" && BigInt(item.accountSequence) === expected
    );
    if (!ours) {
      invalidatePending(
        slot,
        "The account sequence changed outside this session. Rebuild and sign the queued transactions again."
      );
      slot.nextAccountSequence = null;
    }
  }
  slot.chainSequence = String(sequence);
  writeStoredSequence(networkId, accountId, sequence);
}

function ensureStorageListener() {
  if (storageListening || typeof globalThis.addEventListener !== "function") return;
  storageListening = true;
  globalThis.addEventListener("storage", (event) => {
    if (event.key !== STORAGE_KEY || !event.newValue) return;
    let parsed;
    try {
      parsed = JSON.parse(event.newValue);
    } catch {
      return;
    }
    for (const [key, sequence] of Object.entries(parsed || {})) {
      const split = key.indexOf(":");
      if (split < 0) continue;
      noteChainSequence(key.slice(0, split), key.slice(split + 1), sequence);
    }
  });
}

/**
 * Reset coordinator state. Passing neither argument clears every account.
 */
export function resetSequenceCoordinator(networkId, accountId) {
  resetSequenceState(networkId, accountId);
}

function resetSequenceState(networkId, accountId) {
  if (!networkId && !accountId) {
    slots.clear();
    activeNetworkId = null;
    activeAccountId = null;
    return;
  }
  if (networkId && accountId) {
    slots.delete(slotKey(networkId, accountId));
    return;
  }
  for (const key of [...slots.keys()]) {
    if ((networkId && key.startsWith(`${networkId}:`)) || (accountId && key.endsWith(`:${accountId}`))) {
      slots.delete(key);
    }
  }
}

/**
 * Switch the active account or network and drop the previous numbering.
 */
export function syncSequenceSession(networkId, accountId) {
  ensureStorageListener();
  if (
    (activeNetworkId && networkId && activeNetworkId !== networkId) ||
    (activeAccountId && accountId && activeAccountId !== accountId)
  ) {
    resetSequenceCoordinator();
  }
  activeNetworkId = networkId || null;
  activeAccountId = accountId || null;
}

/** Snapshot for display: next sequence to use and how many builds are queued. */
export function getSequenceSnapshot(networkId, accountId) {
  const slot = slots.get(slotKey(currentNetworkId(networkId), accountId));
  if (!slot || slot.nextAccountSequence == null) {
    return { nextSequence: null, queuedCount: 0 };
  }
  return {
    nextSequence: (BigInt(slot.nextAccountSequence) + 1n).toString(),
    queuedCount: pendingReservations(slot).length,
  };
}

/**
 * Record a sequence observed on chain or in another tab.
 */
export function observeExternalSequence(accountId, sequence, networkId) {
  noteChainSequence(currentNetworkId(networkId), accountId, sequence);
}

/**
 * Hand out the next source account sequence.
 * Loads Horizon only when nothing is pending for this account.
 */
export async function allocateSequence(accountId, loadAccount, { networkId, bypass = false } = {}) {
  if (bypass) return loadAccount(accountId);
  ensureStorageListener();
  const network = currentNetworkId(networkId);
  const slot = getSlot(network, accountId);
  return withSlotLock(slot, async () => {
    expireStaleBuilds(slot);
    const stored = readStoredSequences()[slotKey(network, accountId)];
    if (stored) noteChainSequence(network, accountId, stored);

    if (pendingReservations(slot).length === 0 || slot.nextAccountSequence == null) {
      const account = await loadAccount(accountId);
      const sequence = accountSequence(account);
      slot.loadedAccount = account;
      slot.chainSequence = sequence;
      slot.nextAccountSequence = sequence;
      writeStoredSequence(network, accountId, sequence);
      const reservation = {
        id: slot.nextId++,
        accountSequence: sequence,
        txSequence: (BigInt(sequence) + 1n).toString(),
        state: "built",
        createdAt: Date.now(),
      };
      slot.reservations.push(reservation);
      slot.nextAccountSequence = reservation.txSequence;
      account.sequenceReservation = reservation.id;
      return account;
    }

    const account = slot.loadedAccount || (await loadAccount(accountId));
    const sequence = slot.nextAccountSequence;
    const reservation = {
      id: slot.nextId++,
      accountSequence: sequence,
      txSequence: (BigInt(sequence) + 1n).toString(),
      state: "built",
      createdAt: Date.now(),
    };
    slot.reservations.push(reservation);
    slot.nextAccountSequence = reservation.txSequence;
    const reserved = reservedAccount(account, sequence);
    reserved.sequenceReservation = reservation.id;
    return reserved;
  });
}

function findReservation(slot, reservationId, txSequence) {
  if (reservationId != null) {
    return slot.reservations.find((item) => item.id === reservationId) || null;
  }
  return (
    slot.reservations.find(
      (item) => item.txSequence === String(txSequence) && item.state !== "settled" && item.state !== "invalid"
    ) || null
  );
}

function transactionSequence(transaction) {
  if (!transaction) return null;
  if (typeof transaction.sequence === "string" || typeof transaction.sequence === "number") {
    return String(transaction.sequence);
  }
  return null;
}

/**
 * Wait until earlier sequences have settled, then mark this one as sending.
 */
export async function beginOrderedSubmit(accountId, transaction, { networkId, reservationId } = {}) {
  const network = currentNetworkId(networkId);
  const slot = getSlot(network, accountId);
  const txSequence = transactionSequence(transaction);
  const reservation = findReservation(slot, reservationId ?? transaction?.sequenceReservation, txSequence);
  if (!reservation) return { bypass: true };

  if (reservation.state === "invalid") {
    const error = new Error(
      reservation.reason ||
        "An earlier transaction did not consume its sequence. Rebuild and sign this transaction again."
    );
    error.code = "SEQUENCE_INVALIDATED";
    error.invalidated = pendingLabels(slot);
    throw error;
  }

  reservation.state = "waiting";
  await new Promise((resolve, reject) => {
    reservation.release = resolve;
    reservation.reject = reject;
    const check = () => {
      if (reservation.state !== "waiting") return resolve();
      const now = Date.now();
      expireStaleBuilds(slot, now);
      const blockers = slot.reservations.filter(
        (item) =>
          item.id !== reservation.id &&
          BigInt(item.txSequence) < BigInt(reservation.txSequence) &&
          blocksLater(item, now)
      );
      if (blockers.length === 0) return resolve();
      // An unsent build cannot hold this one forever: look again once the
      // oldest of them goes stale.
      const built = blockers.filter((item) => item.state === "built");
      if (built.length && built.length === blockers.length) {
        const wait = Math.max(
          0,
          Math.min(...built.map((item) => (item.createdAt ?? 0) + STALE_BUILD_MS - now))
        );
        setTimeout(check, wait);
      }
      return undefined;
    };
    check();
  });

  if (reservation.state === "invalid") {
    const error = new Error(
      reservation.reason ||
        "An earlier transaction did not consume its sequence. Rebuild and sign this transaction again."
    );
    error.code = "SEQUENCE_INVALIDATED";
    throw error;
  }
  reservation.state = "sending";
  return reservation;
}

function pendingLabels(slot) {
  return slot.reservations
    .filter((item) => item.state === "invalid")
    .map((item) => item.txSequence);
}

function releaseNext(slot) {
  const waiting = slot.reservations
    .filter((item) => item.state === "waiting")
    .sort((a, b) => (BigInt(a.txSequence) < BigInt(b.txSequence) ? -1 : 1));
  const next = waiting[0];
  if (!next) return;
  const now = Date.now();
  const earlierOpen = slot.reservations.some(
    (item) =>
      item.id !== next.id &&
      BigInt(item.txSequence) < BigInt(next.txSequence) &&
      blocksLater(item, now)
  );
  if (!earlierOpen) next.release?.();
}

function failureConsumesSequence(error) {
  const code =
    error?.response?.data?.extras?.result_codes?.transaction ||
    error?.transactionFailure?.transactionCode ||
    "";
  // Only a transaction that was applied and failed uses up its sequence.
  // Validation rejections (bad seq, fee, auth, time bounds, malformed) never
  // reach the ledger.
  if (code === "tx_failed" || code === "tx_fee_bump_inner_failed") return true;
  if (code) return false;
  // The wallet refused or failed before anything was sent.
  if (error?.code === "FREIGHTER_CANCELLED" || String(error?.code || "").startsWith("WALLET_")) {
    return false;
  }
  return null;
}

/**
 * Record the outcome of a submission and unblock the next sequence.
 *
 * @returns {{ invalidated: string[], unknown: boolean }}
 */
export function settleSequence(accountId, reservation, outcome, { networkId } = {}) {
  if (!reservation || reservation.bypass) return { invalidated: [], unknown: false };
  const network = currentNetworkId(networkId);
  const slot = getSlot(network, accountId);

  if (outcome?.ok) {
    reservation.state = "settled";
    slot.chainSequence = reservation.txSequence;
    writeStoredSequence(network, accountId, reservation.txSequence);
    slot.rebuildUsed = false;
    releaseNext(slot);
    return { invalidated: [], unknown: false };
  }

  const consumes = failureConsumesSequence(outcome?.error);
  if (consumes === true) {
    reservation.state = "settled";
    slot.chainSequence = reservation.txSequence;
    writeStoredSequence(network, accountId, reservation.txSequence);
    releaseNext(slot);
    return { invalidated: [], unknown: false };
  }

  reservation.state = "settled";
  const reason =
    consumes == null
      ? `Transaction sequence ${reservation.txSequence} has an unknown outcome. Rebuild and sign the queued transactions again.`
      : `Transaction sequence ${reservation.txSequence} did not consume its sequence. Rebuild and sign the queued transactions again.`;
  const invalidated = invalidatePending(slot, reason).map((item) => item.txSequence);
  slot.nextAccountSequence = null;
  releaseNext(slot);
  return { invalidated, unknown: consumes == null };
}

/**
 * Drop a reservation that was built but never submitted.
 * Later builds that depended on it are invalidated.
 */
export function abandonIfBuilt(accountId, reservationId, networkId) {
  if (reservationId == null) return;
  const slot = getSlot(currentNetworkId(networkId), accountId);
  const reservation = slot.reservations.find((item) => item.id === reservationId);
  if (!reservation || reservation.state !== "built") return;
  reservation.state = "settled";
  invalidatePending(
    slot,
    `Transaction sequence ${reservation.txSequence} was not submitted. Rebuild and sign the queued transactions again.`
  );
  if (pendingReservations(slot).length === 0) slot.nextAccountSequence = null;
}

/** True when this account may still attempt the single bad-sequence rebuild. */
export function takeBadSequenceRetry(accountId, networkId) {
  const slot = getSlot(currentNetworkId(networkId), accountId);
  if (slot.rebuildUsed) return false;
  slot.rebuildUsed = true;
  slot.nextAccountSequence = null;
  return true;
}

export function clearBadSequenceRetry(accountId, networkId) {
  getSlot(currentNetworkId(networkId), accountId).rebuildUsed = false;
}
