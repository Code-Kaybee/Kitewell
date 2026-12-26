import { contractMetaWasm, noMetaWasm } from "./test-harness/contractMetaWasm.js";
import { describe, expect, it } from "vitest";
import {
  checkContractInterfaceVersion,
  decodeContractMetaStream,
  findContractMetaEntry,
  readWasmContractMeta,
} from "./contractMeta.js";

const wasmFixture = contractMetaWasm();
const noMetaFixture = noMetaWasm();

function xdrString(value) {
  const bytes = Buffer.from(value, "utf8");
  const padding = (4 - (bytes.length % 4)) % 4;
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes, Buffer.alloc(padding)]);
}

function metaEntryBytes(key, value) {
  const kind = Buffer.alloc(4);
  return Buffer.concat([kind, xdrString(key), xdrString(value)]);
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
  const body = Buffer.concat([
    leb128(nameBytes.length),
    nameBytes,
    payload,
  ]);
  return Buffer.concat([Buffer.from([0]), leb128(body.length), body]);
}

const wasmHeader = Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);

describe("contract metadata decoder", () => {
  it("decodes the fixture Wasm contractmetav0 section", () => {
    const entries = readWasmContractMeta(wasmFixture);

    expect(findContractMetaEntry(entries, "name")?.value).toBe("Kitewell Registry");
    expect(findContractMetaEntry(entries, "desc")?.value).toBe(
      "On-chain builder check-in registry for the Kitewell Testnet lab"
    );
    expect(findContractMetaEntry(entries, "source_repo")?.value).toBe(
      "https://github.com/Kitewell-lab/Kitewell"
    );
    expect(findContractMetaEntry(entries, "version")?.value).toBe("0.1.0");
    expect(findContractMetaEntry(entries, "interface_version")?.value).toBe("1");
    expect(findContractMetaEntry(entries, "commit")?.value).toBe(
      "0123456789abcdef0123456789abcdef01234567"
    );
  });

  it("keeps unknown metadata keys in order instead of dropping them", () => {
    const entries = readWasmContractMeta(wasmFixture);
    const keys = entries.map((entry) => entry.key);

    expect(keys).toContain("future_key");
    expect(findContractMetaEntry(entries, "future_key")?.value).toBe("kept as text");
  });

  it("returns no entries for a Wasm without metadata", () => {
    expect(readWasmContractMeta(noMetaFixture)).toEqual([]);
  });

  it("merges multiple contractmetav0 custom sections", () => {
    const wasm = Buffer.concat([
      wasmHeader,
      customSection("contractmetav0", metaEntryBytes("name", "First")),
      customSection("other", Buffer.from([1, 2, 3])),
      customSection("contractmetav0", metaEntryBytes("version", "0.1.0")),
    ]);

    expect(readWasmContractMeta(wasm)).toEqual([
      { key: "name", value: "First" },
      { key: "version", value: "0.1.0" },
    ]);
  });

  it("caps long metadata text and rejects truncated entries", () => {
    const longValue = "x".repeat(600);
    const entries = decodeContractMetaStream(metaEntryBytes("note", longValue));
    expect(entries[0].value.length).toBeLessThanOrEqual(513);
    expect(entries[0].value.endsWith("…")).toBe(true);

    expect(() =>
      decodeContractMetaStream(metaEntryBytes("name", "Kitewell").subarray(0, 12))
    ).toThrow(/truncated/i);
  });

  it("rejects bytes that are not a Wasm module", () => {
    expect(() => readWasmContractMeta(Buffer.from("not a wasm"))).toThrow(
      /valid Wasm module/i
    );
  });
});

describe("contract interface version check", () => {
  const entriesFor = (value) => [{ key: "interface_version", value }];

  it("accepts a matching interface version", () => {
    const result = checkContractInterfaceVersion(
      readWasmContractMeta(wasmFixture)
    );
    expect(result.ok).toBe(true);
    expect(result.actual).toBe(1);
  });

  it("warns when the interface version differs from the frontend", () => {
    const result = checkContractInterfaceVersion(entriesFor("2"));
    expect(result.ok).toBe(false);
    expect(result.actual).toBe(2);
    expect(result.message).toContain("expects 1");
  });

  it("warns when interface_version is missing or not an integer", () => {
    expect(checkContractInterfaceVersion([{ key: "name", value: "Kitewell" }]).ok).toBe(
      false
    );
    expect(checkContractInterfaceVersion(entriesFor("v1")).ok).toBe(false);
  });
});
