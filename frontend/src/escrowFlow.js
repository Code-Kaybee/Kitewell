import * as StellarSdk from "@stellar/stellar-sdk";
import {
  absBefore,
  claimableReserveStroops,
  evaluatePredicate,
  not,
  predicateFromHorizonJson,
} from "./claimPredicate";
import { generateAddressQrCode } from "./addressQr";

/**
 * Time-boxed escrow on claimable balances (#777), built on the #776
 * predicate model: the recipient can claim until the deadline, the
 * sender can reclaim after it. State is always resolved from Horizon
 * (active balance set + operation history), never from local guesses.
 */

export function buildEscrowClaimants({
  sender,
  recipient,
  deadlineSec,
  nowSec = Math.floor(Date.now() / 1000),
}) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(sender)) {
    throw new Error("Sender must be a valid Stellar public key (G…).");
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(recipient)) {
    throw new Error("Recipient must be a valid Stellar public key (G…).");
  }
  if (sender === recipient) {
    throw new Error("Sender and recipient must be different accounts.");
  }
  const deadline = String(deadlineSec ?? "").trim();
  if (!/^\d+$/.test(deadline) || BigInt(deadline) <= BigInt(nowSec)) {
    throw new Error("Escrow deadline must be a future Unix timestamp.");
  }
  return [
    { destination: recipient, predicate: absBefore(deadline) },
    { destination: sender, predicate: not(absBefore(deadline)) },
  ];
}

/** Reserve locked by one escrow (2 claimants) and when it returns. */
export function escrowReserveSummary(baseReserveStroops, deadlineSec) {
  return {
    reserveStroops: claimableReserveStroops(2, baseReserveStroops),
    returnsWhen:
      "when the recipient claims, or when you reclaim after the deadline",
    deadlineSec: String(deadlineSec),
  };
}

/**
 * Derive claimable balance ids from a built transaction (one per
 * createClaimableBalance operation, in operation order). The id is a
 * hash of source account + sequence + operation index, so it is known
 * before submission and can be verified against Horizon afterwards.
 */
export function deriveBalanceIds(transaction) {
  if (!transaction || !Array.isArray(transaction.operations)) {
    throw new Error("A built transaction is required to derive balance ids.");
  }
  const ids = [];
  transaction.operations.forEach((operation, index) => {
    if (operation.type === "createClaimableBalance") {
      ids.push(transaction.getClaimableBalanceId(index));
    }
  });
  return ids;
}

/** Derive ids from a submitted envelope XDR (result fixture friendly). */
export function deriveBalanceIdsFromEnvelope(envelopeXdr, networkPassphrase) {
  const tx = StellarSdk.TransactionBuilder.fromXDR(
    envelopeXdr,
    networkPassphrase
  );
  return deriveBalanceIds(tx);
}

/**
 * Verify derived ids against Horizon: `fetchBalance(id)` resolves to a
 * Horizon claimable-balance record or null. Returns per-id verdicts;
 * a missing record right after submission means "not yet visible",
 * never a fabricated confirmation.
 */
export async function verifyBalanceIdsOnHorizon(ids, fetchBalance) {
  const verdicts = [];
  for (const id of ids) {
    let record;
    try {
      record = await fetchBalance(id);
    } catch {
      record = null;
    }
    verdicts.push({ id, verified: Boolean(record), record: record || null });
  }
  return verdicts;
}

// --- Storage, scoped per (network, account) -------------------------------

const MAX_ESCROW_RECORDS = 200;

export function escrowStorageKey(networkId, account) {
  return `kitewell.escrows.${networkId}.${account}`;
}

function defaultStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function loadEscrowRecords(networkId, account, storage = defaultStorage()) {
  if (!storage || !networkId || !account) return [];
  try {
    const parsed = JSON.parse(
      storage.getItem(escrowStorageKey(networkId, account)) || "[]"
    );
    return Array.isArray(parsed) ? parsed.filter(isEscrowRecord) : [];
  } catch {
    return [];
  }
}

export function saveEscrowRecords(
  networkId,
  account,
  records,
  storage = defaultStorage()
) {
  if (!storage || !networkId || !account) return records;
  const bounded = records.filter(isEscrowRecord).slice(-MAX_ESCROW_RECORDS);
  try {
    storage.setItem(escrowStorageKey(networkId, account), JSON.stringify(bounded));
  } catch {
    /* storage full/blocked: escrows remain reconcilable from Horizon */
  }
  return bounded;
}

function isEscrowRecord(record) {
  return Boolean(
    record &&
      typeof record.balanceId === "string" &&
      typeof record.sender === "string" &&
      typeof record.recipient === "string" &&
      /^\d+$/.test(String(record.deadlineSec ?? ""))
  );
}

/** Merge newly created escrows into stored records (dedupe by balance id). */
export function mergeEscrowRecords(existing, incoming) {
  const byId = new Map(existing.map((record) => [record.balanceId, record]));
  for (const record of incoming) {
    if (isEscrowRecord(record)) byId.set(record.balanceId, record);
  }
  return [...byId.values()].slice(-MAX_ESCROW_RECORDS);
}

// --- State resolution from Horizon ----------------------------------------

/**
 * Resolve one escrow's state.
 * - `activeBalance`: Horizon record if the balance still exists, else null.
 * - `historyOps`: Horizon operations touching this balance id
 *   ({ type, source_account, transaction_hash, balance_id }).
 * States: awaiting-claim | reclaimable | claimed | reclaimed |
 * clawed-back | unknown (gone, with no history evidence either way).
 */
export function resolveEscrowState(record, { activeBalance, historyOps = [], nowSec }) {
  const now = Number(nowSec ?? Math.floor(Date.now() / 1000));
  const deadline = Number(record.deadlineSec);
  if (activeBalance) {
    return {
      state: now >= deadline ? "reclaimable" : "awaiting-claim",
      secondsToDeadline: Math.max(0, deadline - now),
      reclaimable: now >= deadline,
      claimingTx: null,
    };
  }
  const relevant = historyOps.filter(
    (op) => !op.balance_id || op.balance_id === record.balanceId
  );
  const clawback = relevant.find(
    (op) => op.type === "clawback_claimable_balance"
  );
  if (clawback) {
    return {
      state: "clawed-back",
      secondsToDeadline: 0,
      reclaimable: false,
      claimingTx: clawback.transaction_hash || null,
    };
  }
  const claim = relevant.find((op) => op.type === "claim_claimable_balance");
  if (claim) {
    const bySender = claim.source_account === record.sender;
    return {
      state: bySender ? "reclaimed" : "claimed",
      secondsToDeadline: 0,
      reclaimable: false,
      claimingTx: claim.transaction_hash || null,
    };
  }
  return {
    state: "unknown",
    secondsToDeadline: Math.max(0, deadline - now),
    reclaimable: false,
    claimingTx: null,
  };
}

/**
 * Reconcile stored records against Horizon on load. Records absent
 * locally (created elsewhere) are discovered from active balances that
 * match the two-claimant escrow shape for this account.
 */
export function reconcileEscrows({
  records,
  activeBalances = [],
  historyByBalanceId = {},
  account,
  nowSec,
}) {
  const discovered = [];
  for (const balance of activeBalances) {
    const shape = escrowShapeFromBalance(balance);
    if (!shape) continue;
    if (shape.sender !== account && shape.recipient !== account) continue;
    if (records.some((record) => record.balanceId === balance.id)) continue;
    discovered.push({
      balanceId: balance.id,
      sender: shape.sender,
      recipient: shape.recipient,
      deadlineSec: shape.deadlineSec,
      amount: balance.amount,
      asset: balance.asset || balance.code || "XLM",
      discovered: true,
    });
  }
  const all = mergeEscrowRecords(records, discovered);
  const activeById = new Map(activeBalances.map((b) => [b.id, b]));
  return all.map((record) => ({
    ...record,
    ...resolveEscrowState(record, {
      activeBalance: activeById.get(record.balanceId) || null,
      historyOps: historyByBalanceId[record.balanceId] || [],
      nowSec,
    }),
  }));
}

/**
 * Recognise the escrow shape in a Horizon balance: exactly two
 * claimants, one `abs_before T`, the other `not(abs_before T)`.
 * Returns { recipient, sender, deadlineSec } or null.
 */
export function escrowShapeFromBalance(balance) {
  const claimants = balance?.claimants;
  if (!Array.isArray(claimants) || claimants.length !== 2) return null;
  const models = claimants.map((claimant) => ({
    destination: claimant.destination,
    predicate: predicateFromHorizonJson(claimant.predicate),
  }));
  const recipientSide = models.find((m) => m.predicate?.type === "absBefore");
  const senderSide = models.find(
    (m) => m.predicate?.type === "not" && m.predicate.child?.type === "absBefore"
  );
  if (!recipientSide || !senderSide) return null;
  if (recipientSide.predicate.time !== senderSide.predicate.child.time) {
    return null;
  }
  if (recipientSide.destination === senderSide.destination) return null;
  return {
    recipient: recipientSide.destination,
    sender: senderSide.destination,
    deadlineSec: recipientSide.predicate.time,
  };
}

/** Incoming escrows for the connected account, with time left to claim. */
export function incomingEscrows(activeBalances, account, nowSec) {
  const now = Number(nowSec ?? Math.floor(Date.now() / 1000));
  return activeBalances
    .map((balance) => ({ balance, shape: escrowShapeFromBalance(balance) }))
    .filter(({ shape }) => shape && shape.recipient === account)
    .map(({ balance, shape }) => ({
      balanceId: balance.id,
      sender: shape.sender,
      recipient: shape.recipient,
      deadlineSec: shape.deadlineSec,
      amount: balance.amount,
      asset: balance.asset || balance.code || "XLM",
      secondsLeft: Math.max(0, Number(shape.deadlineSec) - now),
      claimable:
        evaluatePredicate(absBefore(shape.deadlineSec), now).claimableNow,
    }));
}

/** Whether the sender may reclaim now, with a countdown otherwise. */
export function reclaimGate(record, nowSec) {
  const now = Number(nowSec ?? Math.floor(Date.now() / 1000));
  const deadline = Number(record.deadlineSec);
  return {
    canReclaim: now >= deadline,
    secondsUntilReclaim: Math.max(0, deadline - now),
    // Browser clocks can differ from ledger close times near the
    // deadline; the network decides, so warn inside a 60s window.
    nearDeadline: Math.abs(deadline - now) <= 60,
  };
}

// --- Shareable summary ------------------------------------------------------

export function escrowSummaryText(record, networkId) {
  return [
    "Kitewell escrow (read-only summary)",
    `Balance ID: ${record.balanceId}`,
    `Asset: ${record.asset || "XLM"}`,
    `Amount: ${record.amount}`,
    `Recipient: ${record.recipient}`,
    `Sender: ${record.sender}`,
    `Deadline: ${new Date(Number(record.deadlineSec) * 1000).toISOString()}`,
    `Network: ${networkId}`,
  ].join("\n");
}

export async function escrowSummaryQrDataUrl(record, networkId) {
  return generateAddressQrCode(escrowSummaryText(record, networkId));
}
