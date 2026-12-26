import { StrKey } from "@stellar/stellar-sdk";
import { splitMuxedAddress } from "./addressFormat.js";

export const DEFAULT_PREFIX_LENGTH = 6;
export const DEFAULT_SUFFIX_LENGTH = 6;

/** A payment at or below this amount is treated as a very small amount. */
export const VERY_SMALL_AMOUNT = 0.01;
export const SMALL_AMOUNT_THRESHOLD = VERY_SMALL_AMOUNT;

function normalizeLength(value, name, fallback) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer.`);
  }
  return value;
}

function resolveLengths(options = {}, fallback = {}) {
  const prefixLength = normalizeLength(
    options.prefixLength ??
      options.leading ??
      options.prefix ??
      fallback.prefixLength,
    "prefixLength",
    DEFAULT_PREFIX_LENGTH
  );
  const suffixLength = normalizeLength(
    options.suffixLength ??
      options.trailing ??
      options.suffix ??
      fallback.suffixLength,
    "suffixLength",
    DEFAULT_SUFFIX_LENGTH
  );
  if (prefixLength + suffixLength === 0) {
    throw new Error("prefixLength and suffixLength cannot both be 0.");
  }
  return { prefixLength, suffixLength };
}

/** Base G account for a G or M address. Other values are trimmed and returned. */
export function baseAccountOf(address) {
  if (typeof address !== "string") return "";
  const value = address.trim();
  if (!value) return "";
  if (StrKey.isValidMed25519PublicKey(value)) {
    try {
      return splitMuxedAddress(value).gAddress;
    } catch {
      return value;
    }
  }
  return value;
}

function normalizeKnownEntry(entry) {
  if (typeof entry === "string") {
    const address = entry.trim();
    if (!address) return null;
    const baseAccount = baseAccountOf(address);
    if (!baseAccount) return null;
    return {
      address,
      baseAccount,
      label: "",
      source: "known",
      kind: "",
    };
  }
  if (!entry || typeof entry !== "object") return null;
  const suppliedAddress =
    typeof entry.address === "string" ? entry.address.trim() : "";
  const resolved =
    typeof entry.resolvedAddress === "string" && entry.resolvedAddress.trim()
      ? entry.resolvedAddress.trim()
      : typeof entry.resolvedAccount === "string" && entry.resolvedAccount.trim()
        ? entry.resolvedAccount.trim()
        : "";
  let base;
  if (entry.kind === "federation" || suppliedAddress.includes("*")) {
    base = resolved || entry.baseAccount || "";
  } else if (StrKey.isValidMed25519PublicKey(suppliedAddress)) {
    base = baseAccountOf(suppliedAddress);
  } else if (entry.kind === "muxed" && entry.baseAccount) {
    base = entry.baseAccount;
  } else {
    base = entry.baseAccount || suppliedAddress || resolved;
  }
  const address = suppliedAddress || base;
  if (!base) base = baseAccountOf(address);
  if (!base) return null;
  return {
    address,
    baseAccount: base,
    label: typeof entry.label === "string" ? entry.label : "",
    source: typeof entry.source === "string" ? entry.source : "known",
    kind: typeof entry.kind === "string" ? entry.kind : "",
  };
}

function bucketKey(baseAccount, prefixLength, suffixLength) {
  const prefix = prefixLength ? baseAccount.slice(0, prefixLength) : "";
  const suffix = suffixLength ? baseAccount.slice(-suffixLength) : "";
  return `${prefix}\u0000${suffix}`;
}

export function isLookalikeIndex(value) {
  return Boolean(
    value &&
      typeof value === "object" &&
      value.buckets instanceof Map &&
      Number.isInteger(value.prefixLength) &&
      Number.isInteger(value.suffixLength)
  );
}

/**
 * Build a lookup keyed by the leading and trailing characters of each known
 * address's base account. One pass over known addresses; each candidate check
 * is then O(1) plus its matches.
 */
export function buildLookalikeIndex(knownAddresses, options = {}) {
  const { prefixLength, suffixLength } = resolveLengths(options);
  const list =
    knownAddresses == null
      ? []
      : typeof knownAddresses[Symbol.iterator] === "function"
        ? [...knownAddresses]
        : [];
  if (options.ownAddress) {
    list.unshift({
      address: options.ownAddress,
      label: options.ownLabel || "Your account",
      source: "own",
    });
  }
  const buckets = new Map();
  const entries = [];
  const seenBases = new Set();
  for (const item of list) {
    const entry = normalizeKnownEntry(item);
    if (!entry || seenBases.has(entry.baseAccount)) continue;
    seenBases.add(entry.baseAccount);
    entries.push(entry);
    const key = bucketKey(entry.baseAccount, prefixLength, suffixLength);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(entry);
  }
  return {
    prefixLength,
    suffixLength,
    buckets,
    entries,
    size: entries.length,
  };
}

export const buildKnownAddressIndex = buildLookalikeIndex;
export const createLookalikeIndex = buildLookalikeIndex;

/**
 * Return known addresses that share the candidate's leading and trailing
 * characters but have a different full base account. Muxed addresses are
 * compared on their base account, so a muxed address whose base equals a
 * contact is the same counterparty and does not match.
 */
export function findLookalikeMatches(candidate, knownAddresses, options = {}) {
  const candidateAddress =
    typeof candidate === "string" ? candidate.trim() : "";
  if (!candidateAddress) return [];
  const candidateBase = baseAccountOf(candidateAddress);
  if (!candidateBase) return [];
  const suppliedIndex = isLookalikeIndex(knownAddresses);
  const index = suppliedIndex
    ? knownAddresses
    : buildLookalikeIndex(knownAddresses, options);
  const explicitLengths =
    options.prefixLength !== undefined ||
    options.leading !== undefined ||
    options.prefix !== undefined ||
    options.suffixLength !== undefined ||
    options.trailing !== undefined ||
    options.suffix !== undefined;
  if (suppliedIndex && explicitLengths) {
    const lookupLengths = resolveLengths(options, index);
    if (
      lookupLengths.prefixLength !== index.prefixLength ||
      lookupLengths.suffixLength !== index.suffixLength
    ) {
      // Allow callers to ask an existing index with different lengths by
      // rebuilding from its normalized entries instead of using wrong buckets.
      return findLookalikeMatches(candidateAddress, index.entries, {
        ...options,
        ...lookupLengths,
      });
    }
  }
  const {
    prefixLength,
    suffixLength,
  } = index;
  const bucket =
    index.buckets.get(
      bucketKey(candidateBase, prefixLength, suffixLength)
    ) ?? [];
  return bucket
    .filter((entry) => entry.baseAccount !== candidateBase)
    .map((entry) => ({
      address: entry.address,
      fullAddress: entry.address,
      baseAccount: entry.baseAccount,
      label: entry.label,
      source: entry.source,
      kind: entry.kind,
      candidateAddress,
      candidateBase,
      prefixLength,
      suffixLength,
      prefix: prefixLength
        ? candidateBase.slice(0, prefixLength)
        : "",
      suffix: suffixLength
        ? candidateBase.slice(-suffixLength)
        : "",
      matchedPrefix: prefixLength
        ? entry.baseAccount.slice(0, prefixLength)
        : "",
      matchedSuffix: suffixLength
        ? entry.baseAccount.slice(-suffixLength)
        : "",
      known: entry,
    }));
}

export const findResemblanceMatches = findLookalikeMatches;
export const lookalikeMatches = findLookalikeMatches;
export const findLookalike = findLookalikeMatches;

export function hasLookalikeMatch(candidate, knownAddresses, options = {}) {
  return findLookalikeMatches(candidate, knownAddresses, options).length > 0;
}

/** Counterparty address of a history, stream, or trade row. */
export function counterpartyAddress(row, ownAddress) {
  if (!row || typeof row !== "object") return "";
  const ownBase = ownAddress ? baseAccountOf(ownAddress) : "";
  if (typeof row.from === "string" || typeof row.to === "string") {
    const from = typeof row.from === "string" ? row.from.trim() : "";
    const to = typeof row.to === "string" ? row.to.trim() : "";
    if (ownBase && from && baseAccountOf(from) === ownBase) return to;
    if (ownBase && to && baseAccountOf(to) === ownBase) return from;
    return to || from;
  }
  if (
    typeof row.base_account === "string" ||
    typeof row.counter_account === "string"
  ) {
    const base =
      typeof row.base_account === "string" ? row.base_account.trim() : "";
    const counter =
      typeof row.counter_account === "string"
        ? row.counter_account.trim()
        : "";
    if (ownBase && base && baseAccountOf(base) === ownBase) return counter;
    if (ownBase && counter && baseAccountOf(counter) === ownBase) return base;
    return counter || base;
  }
  const direct =
    row.counterparty ?? row.address ?? row.destination ?? row.account ?? "";
  return typeof direct === "string" ? direct.trim() : "";
}

export const rowCounterparty = counterpartyAddress;

/** Addressed amounts shown on a history, payment stream, or trade row. */
export function rowAmountValues(row) {
  if (!row || typeof row !== "object") return [];
  const values = [];
  for (const key of [
    "amount",
    "base_amount",
    "counter_amount",
    "starting_balance",
    "delivered_amount",
  ]) {
    const value = row[key];
    if (value !== undefined && value !== null && value !== "") {
      values.push(value);
    }
  }
  return values;
}

export function isVerySmallAmount(value, options = {}) {
  if (value === null || value === undefined || value === "") return false;
  const threshold =
    options.threshold ??
    options.smallAmountThreshold ??
    VERY_SMALL_AMOUNT;
  const amount =
    typeof value === "number"
      ? value
      : Number.parseFloat(String(value).replace(/,/g, ""));
  return Number.isFinite(amount) && amount > 0 && amount <= threshold;
}

export function lookalikeMarkerLabel(result) {
  if (!result?.marked) return "";
  const match = result.matches?.[0];
  const known = match?.label
    ? `${match.label} (${match.baseAccount || match.address})`
    : match?.baseAccount || match?.address || "a known counterparty";
  return `Look-alike address warning: this counterparty resembles ${known} but is not the same account, and the amount is very small.`;
}

/**
 * Mark a history, payment stream, or trade row when its counterparty resembles
 * a known contact and the row carries a very small amount.
 */
export function classifyLookalikeRow(row, knownContactsOrIndex, options = {}) {
  const index = isLookalikeIndex(knownContactsOrIndex)
    ? knownContactsOrIndex
    : buildLookalikeIndex(knownContactsOrIndex, options);
  const counterparty = counterpartyAddress(row, options.ownAddress);
  const matches = findLookalikeMatches(counterparty, index);
  const small = rowAmountValues(row).some((value) =>
    isVerySmallAmount(value, options)
  );
  const marked = matches.length > 0 && small;
  const result = {
    marked,
    lookalike: matches.length > 0,
    isLookalike: matches.length > 0,
    small,
    smallAmount: small,
    isSmallAmount: small,
    matches,
    lookalikeMatches: matches,
    counterparty,
    label: "",
    accessibleLabel: "",
    markerLabel: "",
  };
  result.label = lookalikeMarkerLabel(result);
  result.accessibleLabel = result.label;
  result.markerLabel = result.label;
  return result;
}

export const flagLookalikeRow = classifyLookalikeRow;
export const findRowLookalike = classifyLookalikeRow;
export function isLookalikeRow(row, knownContactsOrIndex, options = {}) {
  return classifyLookalikeRow(row, knownContactsOrIndex, options).marked;
}

export function classifyLookalikeRows(rows, knownContacts, options = {}) {
  const index = isLookalikeIndex(knownContacts)
    ? knownContacts
    : buildLookalikeIndex(knownContacts, options);
  return (Array.isArray(rows) ? rows : []).map((row) =>
    classifyLookalikeRow(row, index, options)
  );
}

/**
 * Collect contacts, loaded history/trade counterparties, and the user's own
 * address into one known-address list. The own address is always included.
 */
export function collectKnownAddresses({
  contacts = [],
  transactions = [],
  trades = [],
  streamedPayments = [],
  history = [],
  ownAddress = "",
} = {}) {
  const entries = [];
  for (const contact of Array.isArray(contacts) ? contacts : []) {
    entries.push(contact);
  }
  const ownBase = ownAddress ? baseAccountOf(ownAddress) : "";
  if (ownAddress) {
    entries.push({
      address: ownAddress,
      label: "Your account",
      source: "own",
    });
  }
  const addCounterparty = (address, source, label) => {
    if (typeof address !== "string" || !address.trim()) return;
    if (ownBase && baseAccountOf(address) === ownBase) return;
    entries.push({ address: address.trim(), label, source });
  };
  for (const row of [
    ...(Array.isArray(transactions) ? transactions : []),
    ...(Array.isArray(streamedPayments) ? streamedPayments : []),
    ...(Array.isArray(history) ? history : []),
  ]) {
    if (!row || typeof row !== "object") continue;
    addCounterparty(row.from, "history", "Recent counterparty");
    addCounterparty(row.to, "history", "Recent counterparty");
  }
  for (const trade of Array.isArray(trades) ? trades : []) {
    if (!trade || typeof trade !== "object") continue;
    addCounterparty(trade.base_account, "trade", "Trade counterparty");
    addCounterparty(trade.counter_account, "trade", "Trade counterparty");
  }
  const normalized = entries.map(normalizeKnownEntry).filter(Boolean);
  const seen = new Set();
  return normalized.filter((entry) => {
    if (seen.has(entry.baseAccount)) return false;
    seen.add(entry.baseAccount);
    return true;
  });
}

export function addressBlocks(address, size = 4) {
  const value = typeof address === "string" ? address.trim() : "";
  const blockSize = Number.isInteger(size) && size > 0 ? size : 4;
  const blocks = [];
  for (let index = 0; index < value.length; index += blockSize) {
    blocks.push(value.slice(index, index + blockSize));
  }
  return blocks;
}

export function differingPositions(first, second) {
  const left = typeof first === "string" ? first : "";
  const right = typeof second === "string" ? second : "";
  const max = Math.max(left.length, right.length);
  const positions = [];
  for (let index = 0; index < max; index += 1) {
    if (left[index] !== right[index]) positions.push(index);
  }
  return positions;
}
