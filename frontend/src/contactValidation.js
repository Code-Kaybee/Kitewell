import { StrKey } from "@stellar/stellar-sdk";
import { splitMuxedAddress } from "./addressFormat.js";
import { buildHashMemo, buildIdMemo, buildTextMemo } from "./memoBuilder.js";

/** Same secret-shaped text rule the versioned browser store already uses. */
export const SECRET_PATTERN =
  /\bS[A-Z2-7]{55}\b|\b[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\b|\b(?:token|secret|api[-_ ]?key|authorization|signed[-_ ]?xdr)\s*[:=]/i;

/** Per-network address book row cap. Matches the store's MAX_ROWS. */
export const MAX_CONTACTS = 500;
export const MAX_CONTACT_LABEL = 80;
export const MAX_CONTACT_NOTE = 500;
export const MAX_CONTACT_MEMO = 128;
export const CONTACT_MEMO_TYPES = ["text", "id", "hash"];
export const CONTACT_KINDS = ["account", "muxed", "contract", "federation"];
export const FEDERATION_PATTERN =
  /^[A-Za-z0-9_.-]{1,70}\*[A-Za-z0-9.-]{1,128}$/;

const INPUT_KEYS = new Set([
  "label",
  "address",
  "kind",
  "baseAccount",
  "muxedId",
  "resolvedAddress",
  "resolvedAccount",
  "resolvedAt",
  "memo",
  "memoType",
  "note",
  "createdAt",
  "updatedAt",
]);

const textIsSafe = (value, maxLength) =>
  typeof value === "string" &&
  value.length <= maxLength &&
  !SECRET_PATTERN.test(value);

const present = (value) =>
  value !== undefined && value !== null && value !== "";

/** Storage key for one network's contacts. Custom networks keep their own bucket. */
export function contactNetworkKey(networkId, network = null) {
  if (networkId === "CUSTOM") {
    const horizonUrl = network?.horizonUrl ?? "";
    const passphrase = network?.passphrase ?? "";
    return `CUSTOM:${encodeURIComponent(`${horizonUrl}|${passphrase}`)}`;
  }
  return networkId;
}

function parseTime(value, now, fallback, field) {
  if (!present(value)) return fallback;
  const time = Date.parse(value);
  if (!Number.isFinite(time) || time > now + 60_000) {
    throw new Error(`Invalid contact ${field}.`);
  }
  return new Date(time).toISOString();
}

function normalizeMemo(memoTypeInput, memoInput) {
  const memoType = present(memoTypeInput) ? memoTypeInput : "text";
  if (!CONTACT_MEMO_TYPES.includes(memoType)) {
    throw new Error("Invalid contact memo type.");
  }
  const memo = memoInput === undefined || memoInput === null ? "" : memoInput;
  if (typeof memo !== "string" || memo.length > MAX_CONTACT_MEMO) {
    throw new Error("Invalid contact memo.");
  }
  if (!memo) return { memo: "", memoType };

  const compact = memo.trim();
  let result;
  if (memoType === "text") result = buildTextMemo(memo);
  else if (memoType === "id") result = buildIdMemo(compact);
  else result = buildHashMemo(compact.replace(/\s/g, ""));
  if (!result.ok) throw new Error(result.error.message);
  return {
    memo: memoType === "hash" ? compact.replace(/\s/g, "").toLowerCase() : compact,
    memoType,
  };
}

/**
 * Validate one contact row and return only the documented fields.
 *
 * Accepted address forms are G accounts, M muxed accounts (stored with their
 * base account and id), C contract addresses, and federation names (stored
 * with their resolved account and resolution time).
 */
export function normalizeContact(input, now = Date.now()) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Invalid contact entry.");
  }
  const serialized = JSON.stringify(input) ?? "";
  if (SECRET_PATTERN.test(serialized) || /"(?:seed|secret|token|signedXdr|envelope|privateKey)"\s*:/i.test(serialized)) {
    throw new Error("Sensitive data cannot be stored.");
  }
  for (const key of Object.keys(input)) {
    if (!INPUT_KEYS.has(key)) throw new Error("Invalid contact entry.");
  }

  if (!textIsSafe(input.label, MAX_CONTACT_LABEL) || !input.label.trim()) {
    throw new Error("Invalid contact label.");
  }
  if (!textIsSafe(input.note ?? "", MAX_CONTACT_NOTE)) {
    throw new Error("Invalid contact note.");
  }
  if (typeof input.address !== "string" || !input.address.trim()) {
    throw new Error("Invalid contact address.");
  }

  const label = input.label.trim();
  const address = input.address.trim();
  const note = typeof input.note === "string" ? input.note.trim() : "";
  const { memo, memoType } = normalizeMemo(input.memoType, input.memo);

  let kind;
  let baseAccount;
  let muxedId = null;
  let resolvedAddress = null;
  let resolvedAt = null;

  if (address.includes("*")) {
    if (!FEDERATION_PATTERN.test(address)) {
      throw new Error("Invalid federation address.");
    }
    const givenResolved = present(input.resolvedAddress)
      ? input.resolvedAddress
      : present(input.resolvedAccount)
        ? input.resolvedAccount
        : input.baseAccount;
    if (!StrKey.isValidEd25519PublicKey(givenResolved)) {
      throw new Error("Federation contact needs a resolved account.");
    }
    if (!present(input.resolvedAt)) {
      throw new Error("Federation contact needs a resolution time.");
    }
    kind = "federation";
    resolvedAddress = givenResolved;
    baseAccount = givenResolved;
    resolvedAt = parseTime(input.resolvedAt, now, null, "resolution time");
  } else if (StrKey.isValidMed25519PublicKey(address)) {
    const split = splitMuxedAddress(address);
    if (present(input.baseAccount) && input.baseAccount !== split.gAddress) {
      throw new Error("Muxed contact base account does not match the address.");
    }
    if (present(input.muxedId) && String(input.muxedId) !== split.id.toString()) {
      throw new Error("Muxed contact id does not match the address.");
    }
    kind = "muxed";
    baseAccount = split.gAddress;
    muxedId = split.id.toString();
  } else if (StrKey.isValidEd25519PublicKey(address)) {
    if (present(input.baseAccount) && input.baseAccount !== address) {
      throw new Error("Contact base account does not match the address.");
    }
    kind = "account";
    baseAccount = address;
  } else if (StrKey.isValidContract(address)) {
    if (present(input.baseAccount) && input.baseAccount !== address) {
      throw new Error("Contact base account does not match the address.");
    }
    kind = "contract";
    baseAccount = address;
  } else {
    throw new Error(
      "Invalid contact address. Use a G…, M…, or C… address or a federation name."
    );
  }

  if (present(input.kind) && input.kind !== kind) {
    throw new Error("Contact kind does not match the address.");
  }

  const createdAt = parseTime(
    input.createdAt,
    now,
    new Date(now).toISOString(),
    "created time"
  );
  const updatedAt = parseTime(input.updatedAt, now, createdAt, "updated time");

  return {
    label,
    address,
    kind,
    baseAccount,
    muxedId,
    resolvedAddress,
    resolvedAt,
    memo,
    memoType,
    note,
    createdAt,
    updatedAt,
  };
}

/** Validate a whole network's contact list. */
export function normalizeContacts(value, now = Date.now()) {
  if (!Array.isArray(value)) throw new Error("Invalid contacts list.");
  if (value.length > MAX_CONTACTS) {
    throw new Error("Browser storage limit reached. Clear a collection first.");
  }
  const seen = new Set();
  return value.map((row) => {
    const contact = normalizeContact(row, now);
    const id = contactIdentity(contact);
    if (seen.has(id)) throw new Error("Duplicate contact in the address book.");
    seen.add(id);
    return contact;
  });
}

/** Stable identity of one contact for duplicate detection and edits. */
export function contactIdentity(contact) {
  if (!contact || typeof contact !== "object") return "";
  if (contact.kind === "muxed") {
    return `muxed:${contact.baseAccount}:${contact.muxedId}`;
  }
  if (contact.kind === "federation") {
    return `federation:${String(contact.address || "").toLowerCase()}`;
  }
  return `${contact.kind || "account"}:${contact.address}`;
}

/** Base account used to show a muxed id and its base, or federation, as related. */
export function contactBaseAccount(contact) {
  if (!contact || typeof contact !== "object") return "";
  return contact.baseAccount || contact.resolvedAddress || contact.address || "";
}

export function findDuplicateContact(contacts, candidate) {
  if (!Array.isArray(contacts)) return null;
  const id = contactIdentity(candidate);
  return contacts.find((entry) => contactIdentity(entry) === id) ?? null;
}

export function findRelatedContacts(contacts, candidate) {
  if (!Array.isArray(contacts)) return [];
  const base = contactBaseAccount(candidate);
  const id = contactIdentity(candidate);
  if (!base) return [];
  return contacts.filter(
    (entry) => contactBaseAccount(entry) === base && contactIdentity(entry) !== id
  );
}

/** Group contacts that share a base account so muxed ids sit with their base. */
export function groupContactsByBase(contacts) {
  const groups = new Map();
  for (const contact of Array.isArray(contacts) ? contacts : []) {
    const base = contactBaseAccount(contact) || contact.address;
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push(contact);
  }
  return [...groups.entries()]
    .map(([baseAccount, entries]) => ({
      baseAccount,
      contacts: entries,
      related: entries.length > 1,
    }))
    .sort((a, b) => a.baseAccount.localeCompare(b.baseAccount));
}

/** Filter by label (case-insensitive part) or address prefix. */
export function filterContacts(contacts, query) {
  const list = Array.isArray(contacts) ? contacts : [];
  const needle = String(query ?? "").trim().toLowerCase();
  if (!needle) return list;
  return list.filter((contact) => {
    const label = String(contact.label ?? "").toLowerCase();
    const address = String(contact.address ?? "").toLowerCase();
    return label.includes(needle) || address.startsWith(needle);
  });
}

export function sortContacts(contacts, sortBy = "label") {
  const list = [...(Array.isArray(contacts) ? contacts : [])];
  const by = sortBy === "name" ? "label" : sortBy;
  if (by === "created" || by === "createdAt") {
    return list.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  }
  if (by === "updated" || by === "updatedAt") {
    return list.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }
  if (by === "address") {
    return list.sort((a, b) => a.address.localeCompare(b.address));
  }
  return list.sort((a, b) =>
    a.label.localeCompare(b.label, undefined, { sensitivity: "base" })
  );
}

/** Value placed in a destination field when this contact is picked. */
export function contactDestinationValue(contact) {
  if (!contact) return "";
  if (contact.kind === "federation") {
    return contact.resolvedAddress || contact.address;
  }
  return contact.address;
}

/** Rebuild a federation contact after its resolution changed. */
export function withContactResolution(contact, resolvedAddress, now = Date.now()) {
  const time = new Date(now).toISOString();
  return normalizeContact(
    {
      ...contact,
      address: contact.address,
      resolvedAddress,
      resolvedAt: time,
      updatedAt: time,
    },
    now
  );
}

/** True when a federation contact's stored resolution no longer matches. */
export function federationResolutionChanged(contact, currentAddress) {
  return (
    contact?.kind === "federation" &&
    Boolean(contact.resolvedAddress) &&
    currentAddress !== contact.resolvedAddress
  );
}
