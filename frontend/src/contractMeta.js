import * as StellarSdk from "@stellar/stellar-sdk";
import { Buffer } from "buffer";

/** Wasm custom section that holds SEP-46 contract metadata entries. */
export const CONTRACT_META_SECTION = "contractmetav0";

/** Registry interface version this frontend knows how to talk to. */
export const EXPECTED_INTERFACE_VERSION = 1;

/** Decode caps for untrusted text that comes from the chain. */
export const MAX_META_ENTRIES = 64;
export const MAX_META_KEY_LENGTH = 64;
export const MAX_META_VALUE_LENGTH = 512;

function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new Error("Wasm bytes must be an ArrayBuffer or typed array.");
}

function capText(text, maxLength) {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength)}…`;
}

function readXdrStringRange(bytes, view, offset) {
  if (offset + 4 > bytes.length) {
    throw new Error("Contract metadata is truncated.");
  }
  const length = view.getUint32(offset, false);
  const start = offset + 4;
  const end = start + length;
  const next = start + ((length + 3) & ~3);
  if (end > bytes.length || next > bytes.length) {
    throw new Error("Contract metadata is truncated.");
  }
  return { start, end, next };
}

/**
 * Decode a concatenated stream of ScMetaEntry values from a contractmetav0
 * section into `{ key, value }` pairs. Unknown keys are kept in order.
 */
export function decodeContractMetaStream(metaBytes) {
  const bytes = toBytes(metaBytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries = [];
  let offset = 0;

  while (offset < bytes.length) {
    if (entries.length >= MAX_META_ENTRIES) break;
    if (offset + 4 > bytes.length) {
      throw new Error("Contract metadata is truncated.");
    }
    const kind = view.getUint32(offset, false);
    if (kind !== 0) {
      // Only ScMetaKind::scMetaV0 (0) is defined. Its size is unknown for any
      // other kind, so stop instead of misreading the rest of the stream.
      break;
    }

    const keyRange = readXdrStringRange(bytes, view, offset + 4);
    const valueRange = readXdrStringRange(bytes, view, keyRange.next);
    const entryEnd = valueRange.next;
    const decoded = StellarSdk.xdr.ScMetaEntry.fromXDR(
      Buffer.from(bytes.subarray(offset, entryEnd)),
      "raw"
    );
    const v0 = decoded.v0();
    const key = capText(
      Buffer.from(v0.key()).toString("utf8"),
      MAX_META_KEY_LENGTH
    );
    const value = capText(
      Buffer.from(v0.val()).toString("utf8"),
      MAX_META_VALUE_LENGTH
    );
    entries.push({ key, value });
    offset = entryEnd;
  }

  return entries;
}

/** Read the raw contractmetav0 custom section bytes from a Wasm binary. */
export function readContractMetaSection(wasmBytes) {
  const bytes = toBytes(wasmBytes);
  let module;
  try {
    module = new WebAssembly.Module(bytes);
  } catch {
    throw new Error("Not a valid Wasm module.");
  }
  const sections = WebAssembly.Module.customSections(
    module,
    CONTRACT_META_SECTION
  );
  if (!sections || sections.length === 0) return new Uint8Array(0);

  const total = sections.reduce((sum, part) => sum + part.byteLength, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const part of sections) {
    merged.set(new Uint8Array(part), offset);
    offset += part.byteLength;
  }
  return merged;
}

/**
 * Read contract metadata from Wasm bytes. A Wasm file without any metadata
 * entries returns an empty array.
 */
export function readWasmContractMeta(wasmBytes) {
  const section = readContractMetaSection(wasmBytes);
  if (section.length === 0) return [];
  return decodeContractMetaStream(section);
}

/** Find one metadata entry by key, or null. */
export function findContractMetaEntry(entries, key) {
  if (!Array.isArray(entries)) return null;
  return entries.find((entry) => entry.key === key) ?? null;
}

/**
 * Compare the contract's interface_version metadata entry with the version
 * this frontend expects.
 */
export function checkContractInterfaceVersion(
  entries,
  expected = EXPECTED_INTERFACE_VERSION
) {
  const entry = findContractMetaEntry(entries, "interface_version");
  if (!entry) {
    return {
      ok: false,
      expected,
      actual: null,
      message: "The contract metadata has no interface_version entry.",
    };
  }
  const trimmed = entry.value.trim();
  const actual = /^\d+$/.test(trimmed) ? Number(trimmed) : null;
  if (actual === null) {
    return {
      ok: false,
      expected,
      actual: null,
      message: `The contract interface version "${entry.value}" is not an integer.`,
    };
  }
  if (actual !== expected) {
    return {
      ok: false,
      expected,
      actual,
      message: `The contract interface version is ${actual}; this Lab expects ${expected}.`,
    };
  }
  return {
    ok: true,
    expected,
    actual,
    message: `Interface version ${actual} matches this Lab.`,
  };
}
