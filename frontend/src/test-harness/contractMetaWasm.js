/**
 * Test Wasm modules built in memory, so no binary is committed.
 *
 * `contractMetaWasm` is a Wasm header followed by one `contractmetav0` custom
 * section holding SEP-46 entries (XDR `ScMetaEntry` values, back to back).
 * `noMetaWasm` is the bare 8-byte header.
 */

function xdrString(value) {
  const bytes = Buffer.from(value, "utf8");
  const padding = (4 - (bytes.length % 4)) % 4;
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes, Buffer.alloc(padding)]);
}

function metaEntryBytes(key, value) {
  // The union discriminant 0 is SC_META_V0.
  return Buffer.concat([Buffer.alloc(4), xdrString(key), xdrString(value)]);
}

function leb128(value) {
  const out = [];
  let remaining = value;
  do {
    let byte = remaining & 0x7f;
    remaining = Math.floor(remaining / 128);
    if (remaining > 0) byte |= 0x80;
    out.push(byte);
  } while (remaining > 0);
  return Buffer.from(out);
}

function customSection(name, payload) {
  const nameBytes = Buffer.from(name, "utf8");
  const body = Buffer.concat([leb128(nameBytes.length), nameBytes, payload]);
  return Buffer.concat([Buffer.from([0]), leb128(body.length), body]);
}

const WASM_HEADER = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0];

export const CONTRACT_META_FIXTURE_ENTRIES = Object.freeze([
  ["rsver", "1.85.0"],
  ["rssdkver", `28.0.0-rc.2#${"0".repeat(40)}`],
  ["name", "Kitewell Registry"],
  ["desc", "On-chain builder check-in registry for the Kitewell Testnet lab"],
  ["source_repo", "https://github.com/Kitewell-lab/Kitewell"],
  ["version", "0.1.0"],
  ["interface_version", "1"],
  ["commit", "0123456789abcdef0123456789abcdef01234567"],
  ["future_key", "kept as text"],
]);

/** A Wasm module with the registry's metadata entries and no code. */
export function contractMetaWasm(entries = CONTRACT_META_FIXTURE_ENTRIES) {
  return Buffer.concat([
    Buffer.from(WASM_HEADER),
    customSection(
      "contractmetav0",
      Buffer.concat(entries.map(([key, value]) => metaEntryBytes(key, value)))
    ),
  ]);
}

/** A Wasm module with no custom section at all. */
export function noMetaWasm() {
  return Buffer.from(WASM_HEADER);
}
