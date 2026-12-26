import { StrKey } from "@stellar/stellar-sdk";
import { parseCsv, rowsToCsv } from "./csvExport.js";
import { persistentStore } from "./persistentStore.js";
import { resolveFederationAddress } from "./stellar.js";
import {
  FEDERATION_PATTERN,
  MAX_CONTACTS,
  contactDestinationValue,
  contactIdentity,
  contactNetworkKey,
  federationResolutionChanged,
  filterContacts,
  findDuplicateContact,
  findRelatedContacts,
  groupContactsByBase,
  normalizeContact,
  normalizeContacts,
  sortContacts,
  withContactResolution,
} from "./contactValidation.js";

export const CONTACT_CSV_COLUMNS = [
  "label",
  "address",
  "kind",
  "baseAccount",
  "muxedId",
  "resolvedAddress",
  "resolvedAt",
  "memoType",
  "memo",
  "note",
  "createdAt",
  "updatedAt",
];

export const CONTACTS_JSON_FORMAT = "kitewell-contacts";
export const CONTACTS_JSON_VERSION = 1;

export {
  contactDestinationValue,
  contactIdentity,
  contactNetworkKey,
  filterContacts,
  findDuplicateContact,
  findRelatedContacts,
  groupContactsByBase,
  sortContacts,
  withContactResolution,
};

/** Synchronous cache view for render, keyed by the active network. */
export function contactsForNetwork(networkId, network, store = persistentStore) {
  const key = contactNetworkKey(networkId, network);
  return store.snapshot("contacts", key) ?? [];
}

export async function readContacts(networkId, network, store = persistentStore) {
  const key = contactNetworkKey(networkId, network);
  return (await store.read("contacts", key)) ?? [];
}

export async function writeContacts(
  networkId,
  network,
  contacts,
  store = persistentStore,
  now = Date.now()
) {
  const key = contactNetworkKey(networkId, network);
  const normalized = normalizeContacts(contacts, now);
  await store.writeContacts(key, normalized);
  return normalized;
}

async function resolveContactInput(input, options = {}) {
  const { resolveFederation = resolveFederationAddress, now = Date.now() } = options;
  const address = typeof input?.address === "string" ? input.address.trim() : "";
  if (address.includes("*")) {
    if (!FEDERATION_PATTERN.test(address)) {
      throw new Error("Invalid federation address.");
    }
    if (typeof resolveFederation !== "function") {
      throw new Error("Cannot resolve federation address.");
    }
    const resolved = await resolveFederation(address);
    if (!StrKey.isValidEd25519PublicKey(resolved)) {
      throw new Error("Federation address did not resolve to a G account.");
    }
    return normalizeContact(
      {
        ...input,
        address,
        resolvedAddress: resolved,
        resolvedAt: new Date(now).toISOString(),
      },
      now
    );
  }
  return normalizeContact(input, now);
}

export async function saveContact(
  networkId,
  network,
  input,
  options = {}
) {
  const { store = persistentStore, now = Date.now() } = options;
  const existing = await readContacts(networkId, network, store);
  const contact = await resolveContactInput(input, { ...options, now });
  if (findDuplicateContact(existing, contact)) {
    throw new Error("A contact with this address already exists on this network.");
  }
  if (existing.length >= MAX_CONTACTS) {
    throw new Error("Browser storage limit reached. Clear a collection first.");
  }
  await writeContacts(networkId, network, [...existing, contact], store, now);
  return contact;
}

export async function updateContact(
  networkId,
  network,
  original,
  changes,
  options = {}
) {
  const { store = persistentStore, now = Date.now() } = options;
  const existing = await readContacts(networkId, network, store);
  const originalId = contactIdentity(original);
  const index = existing.findIndex((entry) => contactIdentity(entry) === originalId);
  if (index < 0) throw new Error("Contact not found.");
  const current = existing[index];
  const merged = {
    label: current.label,
    address: current.address,
    memoType: current.memoType,
    memo: current.memo,
    note: current.note,
    ...changes,
    createdAt: current.createdAt,
    updatedAt: new Date(now).toISOString(),
  };
  const contact = await resolveContactInput(merged, { ...options, now });
  const duplicate = findDuplicateContact(
    existing.filter((_, entryIndex) => entryIndex !== index),
    contact
  );
  if (duplicate) {
    throw new Error("A contact with this address already exists on this network.");
  }
  const next = existing.map((entry, entryIndex) =>
    entryIndex === index ? contact : entry
  );
  await writeContacts(networkId, network, next, store, now);
  return contact;
}

export async function deleteContact(
  networkId,
  network,
  target,
  store = persistentStore
) {
  const existing = await readContacts(networkId, network, store);
  const id = typeof target === "string" ? null : contactIdentity(target);
  const targetText = typeof target === "string" ? target : target?.address;
  const next = existing.filter((entry) => {
    if (id) return contactIdentity(entry) !== id;
    if (entryIdentityMatchesAddress(entry, targetText)) return false;
    return true;
  });
  await writeContacts(networkId, network, next, store);
  return next;
}

function entryIdentityMatchesAddress(entry, address) {
  if (!address) return false;
  return (
    entry.address === address ||
    entry.baseAccount === address ||
    entry.resolvedAddress === address
  );
}

/** Contact matching a typed or picked destination, if one exists. */
export function contactForDestination(contacts, destination) {
  const value = String(destination ?? "").trim();
  if (!value) return null;
  const lower = value.toLowerCase();
  return (
    (Array.isArray(contacts) ? contacts : []).find((contact) => {
      if (contact.address.toLowerCase() === lower) return true;
      if (contact.kind === "federation") {
        return contact.resolvedAddress === value;
      }
      return contact.baseAccount === value && contact.address === value;
    }) ?? null
  );
}

/**
 * Check a picked federation contact against the network. Returns both values
 * when the resolution changed so the UI can ask before using the new one.
 */
export async function resolvePickedContact(contact, options = {}) {
  const {
    resolveFederation = resolveFederationAddress,
    now = Date.now(),
  } = options;
  if (!contact || contact.kind !== "federation") {
    return {
      status: "ok",
      contact,
      destination: contactDestinationValue(contact),
    };
  }
  if (typeof resolveFederation !== "function") {
    throw new Error("Cannot resolve federation address.");
  }
  const currentAddress = await resolveFederation(contact.address);
  if (!StrKey.isValidEd25519PublicKey(currentAddress)) {
    throw new Error("Federation address did not resolve to a G account.");
  }
  if (federationResolutionChanged(contact, currentAddress)) {
    return {
      status: "changed",
      contact,
      storedAddress: contact.resolvedAddress,
      currentAddress,
      updatedContact: withContactResolution(contact, currentAddress, now),
    };
  }
  return {
    status: "ok",
    contact,
    destination: currentAddress,
  };
}

export function contactsToJson(contacts, now = Date.now()) {
  const list = normalizeContacts(contacts, now);
  return JSON.stringify(
    {
      format: CONTACTS_JSON_FORMAT,
      version: CONTACTS_JSON_VERSION,
      contacts: list,
    },
    null,
    2
  );
}

export function contactsToCsv(contacts, now = Date.now()) {
  const list = normalizeContacts(contacts, now);
  return rowsToCsv(
    list.map((contact) => ({
      ...contact,
      muxedId: contact.muxedId ?? "",
      resolvedAddress: contact.resolvedAddress ?? "",
      resolvedAt: contact.resolvedAt ?? "",
    })),
    CONTACT_CSV_COLUMNS
  );
}

/**
 * Validate imported rows with the same rules as stored contacts. Duplicate
 * rows, duplicates on this network, and rows over MAX_CONTACTS are rejected
 * with a reason instead of failing the whole import.
 */
export function validateContactRows(rows, options = {}) {
  const {
    now = Date.now(),
    existing = [],
    limit = MAX_CONTACTS,
  } = options;
  if (!Array.isArray(rows)) throw new Error("Contacts file must contain rows.");
  const accepted = [];
  const rejected = [];
  const existingList = Array.isArray(existing) ? existing : [];
  const existingIds = new Set(existingList.map(contactIdentity));
  const seen = new Set(existingIds);
  const existingCount = existingList.length;

  rows.forEach((row, index) => {
    try {
      if (existingCount + accepted.length >= limit) {
        throw new Error(`Browser storage limit reached (${limit} rows).`);
      }
      const contact = normalizeContact(row, now);
      const id = contactIdentity(contact);
      if (existingIds.has(id)) {
        throw new Error("A contact with this address already exists on this network.");
      }
      if (seen.has(id)) {
        throw new Error("Duplicate contact in the address book.");
      }
      seen.add(id);
      accepted.push(contact);
    } catch (error) {
      rejected.push({
        index,
        row,
        reason: error?.message || "Invalid contact row.",
      });
    }
  });
  return { accepted, rejected };
}

function csvRows(text) {
  const table = parseCsv(text);
  if (table.length === 0) return [];
  const header = table[0].map((cell) => cell.trim());
  return table.slice(1).map((cells) => {
    const row = {};
    header.forEach((key, index) => {
      row[key] = cells[index] ?? "";
    });
    return row;
  });
}

function jsonRows(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Could not read contacts JSON.");
  }
  if (Array.isArray(parsed)) return parsed;
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Contacts file must contain rows.");
  }
  if (parsed.format === CONTACTS_JSON_FORMAT) {
    if (parsed.version !== undefined && parsed.version !== CONTACTS_JSON_VERSION) {
      throw new Error("Unsupported contacts file version.");
    }
    if (!Array.isArray(parsed.contacts)) {
      throw new Error("Contacts file must contain a contacts array.");
    }
    return parsed.contacts;
  }
  if (Array.isArray(parsed.contacts)) return parsed.contacts;
  throw new Error("Contacts file must contain a contacts array.");
}

function detectFormat(format, fileName) {
  if (format === "csv" || format === "json") return format;
  return /\.csv$/i.test(String(fileName ?? "")) ? "csv" : "json";
}

export function contactsFromCsv(text, options = {}) {
  const result = validateContactRows(csvRows(text), options);
  return {
    ...result,
    rejected: result.rejected.map((item) => ({
      ...item,
      line: item.index + 2,
    })),
  };
}

export function contactsFromJson(text, options = {}) {
  return validateContactRows(jsonRows(text), options);
}

export function parseContactsText(text, options = {}) {
  const format = detectFormat(options.format, options.fileName);
  return format === "csv"
    ? { format, ...contactsFromCsv(text, options) }
    : { format, ...contactsFromJson(text, options) };
}

/** Parse a JSON or CSV file, validate the rows, and save accepted contacts. */
export async function importContactsFile(
  networkId,
  network,
  text,
  options = {}
) {
  const { store = persistentStore, now = Date.now() } = options;
  const format = detectFormat(options.format, options.fileName);
  const rawRows = format === "csv" ? csvRows(text) : jsonRows(text);
  const existing = await readContacts(networkId, network, store);
  const { accepted, rejected } = validateContactRows(rawRows, {
    now,
    existing,
  });
  if (accepted.length > 0) {
    await writeContacts(networkId, network, [...existing, ...accepted], store, now);
  }
  return {
    format,
    accepted,
    rejected:
      format === "csv"
        ? rejected.map((item) => ({ ...item, line: item.index + 2 }))
        : rejected,
  };
}
