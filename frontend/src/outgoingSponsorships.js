/**
 * Read-only helpers for the sponsorships a connected account has given.
 *
 * Stellar reserves can be sponsored on two levels: a sponsored account
 * (`begin_sponsoring_future_reserves` + `create_account`) and a sponsored entry
 * such as a trustline or a data entry (`begin_sponsoring_future_reserves` +
 * the entry's own operation, submitted by the sponsored account). Horizon
 * reports both as one transaction, so the mapper below groups the operations
 * of each transaction and keeps only the transactions the connected account
 * opened with `begin_sponsoring_future_reserves`. A sponsorship received from
 * another account has that other account as the source, so it is skipped.
 */

import {
  DEFAULT_BASE_RESERVE_STROOPS,
  formatStroops,
  reserveUnitsForEntry,
} from "./accountReserve";

/** Human labels for the entry a reserve sponsorship is supporting. */
const ENTRY_TYPE_LABELS = Object.freeze({
  create_account: "Account",
  change_trust: "Trustline",
  manage_data: "Data entry",
  manage_sell_offer: "Offer",
  manage_buy_offer: "Offer",
  create_passive_sell_offer: "Offer",
  payment: "Payment",
});

const BEGIN = "begin_sponsoring_future_reserves";
const END = "end_sponsoring_future_reserves";

/**
 * @param {string} operationType Horizon operation type
 * @returns {string} label shown in the account panel
 */
export function sponsorshipEntryType(operationType) {
  return ENTRY_TYPE_LABELS[operationType] || "Other entry";
}

function targetAccountFor(operation) {
  if (operation.type === "create_account") {
    return operation.account || operation.destination || null;
  }
  if (operation.type === "change_trust") {
    return operation.trustor || operation.account || operation.source_account || null;
  }
  if (operation.type === "manage_data" || operation.type === "set_options") {
    return operation.source_account || null;
  }
  return operation.account || operation.trustor || operation.source_account || null;
}

function isSignerChange(operation) {
  if (operation.type !== "set_options") return false;
  if (!operation.signer_key && !operation.signerKey) return false;
  const weight = operation.signer_weight ?? operation.signerWeight;
  return weight === undefined || Number(weight) > 0;
}

function targetOperations(operations, account) {
  const result = [];
  for (const operation of operations) {
    if (!operation || operation.type === BEGIN || operation.type === END) continue;
    if (operation.type === "set_options" && !isSignerChange(operation)) continue;
    const sponsoredAccount = targetAccountFor(operation);
    if (!sponsoredAccount || sponsoredAccount === account) continue;
    result.push({ operation, sponsoredAccount });
  }
  return result;
}

function normalizeEntry(operation, sponsoredAccount, transactionHash, index) {
  const entry = {
    id: operation.id ? String(operation.id) : `${transactionHash}:${index}`,
    transactionHash,
    sponsoredAccount,
    operationType: operation.type,
    entryType: sponsorshipEntryType(operation.type),
    reserveUnits: reserveUnitsForEntry(operation.type),
  };

  if (operation.type === "change_trust") {
    entry.assetCode = String(operation.asset_code || operation.assetCode || "")
      .trim()
      .toUpperCase();
    entry.assetIssuer = operation.asset_issuer || operation.assetIssuer || "";
    if (operation.limit !== undefined) entry.limit = String(operation.limit);
  } else if (operation.type === "manage_data") {
    entry.name = operation.name || "";
  } else if (operation.type === "set_options") {
    entry.signerKey = operation.signer_key || operation.signerKey || "";
    const weight = operation.signer_weight ?? operation.signerWeight;
    if (weight !== undefined) entry.signerWeight = Number(weight);
  } else if (operation.type === "create_account" && operation.starting_balance !== undefined) {
    entry.startingBalance = String(operation.starting_balance);
  }

  const identity = [
    sponsoredAccount,
    operation.type,
    entry.assetCode || "",
    entry.assetIssuer || "",
    entry.name || "",
    entry.signerKey || "",
  ].join("|");
  return { entry, identity };
}

/**
 * Detailed outgoing sponsorship entries, one per sponsored ledger entry.
 *
 * @param {Array<object>} operations Horizon operation records
 * @param {string} account connected account (G…)
 * @returns {Array<{ sponsoredAccount: string, entryType: string,
 *   operationType: string, reserveUnits: number, assetCode?: string,
 *   assetIssuer?: string, name?: string, signerKey?: string }>}
 */
export function outgoingSponsorshipEntries(operations, account) {
  if (!account || !Array.isArray(operations)) return [];

  const transactions = new Map();
  for (const operation of operations) {
    if (!operation || typeof operation !== "object") continue;
    const hash = operation.transaction_hash;
    if (!hash) continue;
    if (!transactions.has(hash)) transactions.set(hash, []);
    transactions.get(hash).push(operation);
  }

  const entries = [];
  const seen = new Set();
  for (const [hash, transaction] of transactions.entries()) {
    const startedByAccount = transaction.some(
      (operation) =>
        operation.type === BEGIN && operation.source_account === account
    );
    if (!startedByAccount) continue;

    const targets = targetOperations(transaction, account);
    for (let index = 0; index < targets.length; index += 1) {
      const { operation, sponsoredAccount } = targets[index];
      const { entry, identity } = normalizeEntry(
        operation,
        sponsoredAccount,
        hash,
        operation.id ?? index
      );
      if (seen.has(identity)) continue;
      seen.add(identity);
      entries.push(entry);
    }
  }

  return entries;
}

/** Alias used by callers that want the detailed entry list. */
export const listOutgoingSponsorshipEntries = outgoingSponsorshipEntries;

/**
 * Reduce the account's Horizon operations to one row per sponsorship given.
 *
 * @param {Array<object>} operations Horizon operation records
 * @param {string} account connected account (G…)
 * @returns {Array<{ sponsoredAccount: string, entryType: string }>}
 */
export function mapOutgoingSponsorships(operations, account) {
  return outgoingSponsorshipEntries(operations, account).map((entry) => ({
    sponsoredAccount: entry.sponsoredAccount,
    entryType: entry.entryType,
  }));
}

/**
 * Group outgoing sponsorships by sponsored account and add the total locked
 * reserve for each account.
 *
 * @param {Array<object>} operations Horizon operation records
 * @param {string} account connected account (G…)
 * @param {{ baseReserveInStroops?: string|number|bigint }} [options]
 * @returns {Array<{
 *   sponsoredAccount: string,
 *   entries: Array<object>,
 *   entryCount: number,
 *   lockedReserveUnits: number,
 *   lockedReserveInStroops: string,
 *   lockedReserveXlm: string,
 *   totalLockedReserveInStroops: string,
 *   totalLockedReserveXlm: string,
 *   totalLockedReserve: string,
 * }>}
 */
export function groupOutgoingSponsorships(
  operations,
  account,
  { baseReserveInStroops = DEFAULT_BASE_RESERVE_STROOPS } = {}
) {
  let baseReserve;
  try {
    baseReserve = BigInt(
      String(baseReserveInStroops ?? DEFAULT_BASE_RESERVE_STROOPS)
    );
  } catch {
    baseReserve = BigInt(DEFAULT_BASE_RESERVE_STROOPS);
  }
  if (baseReserve <= 0n) baseReserve = BigInt(DEFAULT_BASE_RESERVE_STROOPS);

  const groups = new Map();
  for (const entry of outgoingSponsorshipEntries(operations, account)) {
    const reserveInStroops = baseReserve * BigInt(entry.reserveUnits);
    const enriched = {
      ...entry,
      reserveInStroops: reserveInStroops.toString(),
      reserveXlm: formatStroops(reserveInStroops),
    };
    if (!groups.has(entry.sponsoredAccount)) {
      groups.set(entry.sponsoredAccount, {
        sponsoredAccount: entry.sponsoredAccount,
        entries: [],
        lockedReserveUnits: 0,
        lockedReserveInStroops: 0n,
      });
    }
    const group = groups.get(entry.sponsoredAccount);
    group.entries.push(enriched);
    group.lockedReserveUnits += entry.reserveUnits;
    group.lockedReserveInStroops += reserveInStroops;
  }

  return [...groups.values()].map((group) => {
    const totalStroops = group.lockedReserveInStroops.toString();
    const totalXlm = formatStroops(group.lockedReserveInStroops);
    return {
      sponsoredAccount: group.sponsoredAccount,
      entries: group.entries,
      entryCount: group.entries.length,
      lockedReserveUnits: group.lockedReserveUnits,
      lockedReserveInStroops: totalStroops,
      lockedReserveXlm: totalXlm,
      totalLockedReserveInStroops: totalStroops,
      totalLockedReserveXlm: totalXlm,
      totalLockedReserve: totalXlm,
    };
  });
}
