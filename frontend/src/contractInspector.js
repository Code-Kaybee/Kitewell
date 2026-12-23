import * as StellarSdk from "@stellar/stellar-sdk";
import { decodeArgument } from "./envelopeDecoder";

const contractSpecsByWasm = new Map();

export function decodeScVal(scVal) {
  if (!scVal) return null;
  const decoded = decodeArgument(scVal);
  return {
    type: decoded.type,
    value: decoded.value,
    rawXdr: decoded.hex ?? scVal.toXDR("base64"),
  };
}

export function decodeLedgerEntryData(value) {
  return typeof value === "string"
    ? StellarSdk.xdr.LedgerEntryData.fromXDR(value, "base64")
    : value;
}

export async function loadContractSpec(rpc, contractId, networkContext, knownInstanceEntry) {
  const instanceEntry = knownInstanceEntry || (await rpc.getLedgerEntries(
    new StellarSdk.Contract(contractId).getFootprint()
  )).entries?.[0];
  if (!instanceEntry?.val) return null;

  const ledgerData = decodeLedgerEntryData(instanceEntry.val);
  const executable = ledgerData.contractData().val().instance().executable();
  let wasmHash;
  if (executable.switch() === StellarSdk.xdr.ContractExecutableType.contractExecutableWasm()) {
    wasmHash = executable.wasmHash();
  } else if (executable.switch() === StellarSdk.xdr.ContractExecutableType.contractExecutableExternalRef()) {
    wasmHash = await rpc.getExternalRefWasmHash(executable.externalRef());
  } else {
    return null;
  }

  const hashHex = Array.from(wasmHash, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const cacheKey = `${networkContext.rpcUrl}|${hashHex}`;
  if (contractSpecsByWasm.has(cacheKey)) return contractSpecsByWasm.get(cacheKey);

  const wasm = await rpc.getContractWasmByHash(wasmHash);
  const spec = StellarSdk.contract.Spec.fromWasm(wasm);
  if (contractSpecsByWasm.size >= 100) {
    contractSpecsByWasm.delete(contractSpecsByWasm.keys().next().value);
  }
  contractSpecsByWasm.set(cacheKey, spec);
  return spec;
}

export function decodeContractEvent(event, index, spec) {
  let specDecoded = null;
  let specDecodeError = null;
  if (spec) {
    try {
      const parsed = spec.parseEvent(event.topic || [], event.value);
      if (parsed) {
        specDecoded = { name: parsed.name, data: normalizeSpecValue(parsed.data) };
      }
    } catch (error) {
      specDecodeError = error.message || "The contract spec could not decode this event.";
    }
  }
  return {
    id: event.id ?? `${event.ledger ?? event.ledgerSeq ?? "unknown"}-${event.txHash ?? ""}-${index}`,
    ledger: event.ledger ?? event.ledgerSeq ?? null,
    transactionHash: event.txHash ?? null,
    topics: (event.topic || []).map((topic) => {
      try {
        const scVal = typeof topic === "string"
          ? StellarSdk.xdr.ScVal.fromXDR(topic, "base64")
          : topic;
        return decodeScVal(scVal);
      } catch {
        return { type: "UNKNOWN", value: null, rawXdr: String(topic) };
      }
    }),
    value: (() => {
      try {
        const scVal = typeof event.value === "string"
          ? StellarSdk.xdr.ScVal.fromXDR(event.value, "base64")
          : event.value;
        return decodeScVal(scVal);
      } catch {
        return { type: "UNKNOWN", value: null, rawXdr: String(event.value) };
      }
    })(),
    specDecoded,
    specDecodeError,
  };
}

function normalizeSpecValue(value) {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array || ArrayBuffer.isView(value)) {
    return Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  if (Array.isArray(value)) return value.map(normalizeSpecValue);
  if (value instanceof Map) {
    return Object.fromEntries([...value.entries()].map(([key, item]) => [
      String(key),
      normalizeSpecValue(item),
    ]));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key,
      normalizeSpecValue(item),
    ]));
  }
  return value;
}

export function decodeInstanceEntry(entry) {
  const data = decodeLedgerEntryData(entry.val);
  const instance = data.contractData().val().instance();
  return (instance.storage() || []).map((mapEntry) => ({
    key: decodeScVal(mapEntry.key()),
    value: decodeScVal(mapEntry.val()),
    durability: "instance",
    liveUntilLedgerSeq: entry.liveUntilLedgerSeq ?? null,
  }));
}

export function readKeyValue(value, type) {
  if (type === "xdr") return StellarSdk.xdr.ScVal.fromXDR(value, "base64");
  if (type === "bytes") {
    const hex = value.replace(/^0x/i, "");
    if (!/^(?:[0-9a-f]{2})*$/i.test(hex)) throw new Error("Byte keys must be even-length hexadecimal.");
    return StellarSdk.nativeToScVal(Uint8Array.from(hex.match(/.{2}/g) || [], (byte) => Number.parseInt(byte, 16)), { type: "bytes" });
  }
  if (["u32", "i32", "u64", "i64"].includes(type)) {
    if (!/^-?\d+$/.test(value)) throw new Error(`${type} keys must be whole numbers.`);
    const parsed = type.endsWith("64") ? BigInt(value) : Number(value);
    if (typeof parsed === "number" && (!Number.isSafeInteger(parsed) || (type === "u32" && parsed < 0))) {
      throw new Error(`${type} key is outside its supported range.`);
    }
    return StellarSdk.nativeToScVal(parsed, { type });
  }
  return StellarSdk.nativeToScVal(value, { type });
}

export function topicsFromInputs(inputs) {
  const lastUsed = inputs.findLastIndex((value) => value.trim());
  if (lastUsed + 1 > 4) {
    throw new Error("Use no more than 4 topic positions.");
  }
  if (lastUsed < 0) return [];
  // Each position may list alternatives. The RPC reads every filter row as a
  // whole pattern (rows are OR-ed), so expand the positions into one row per
  // combination of alternatives.
  const segments = inputs.slice(0, lastUsed + 1).map((input) => {
    const alternatives = input.trim().split(",").map((value) => value.trim()).filter(Boolean);
    if (!alternatives.length) return ["*"];
    return alternatives.map((value) =>
      value === "*"
        ? "*"
        : value.startsWith("xdr:")
          ? StellarSdk.xdr.ScVal.fromXDR(value.slice(4), "base64").toXDR("base64")
          : StellarSdk.nativeToScVal(value, { type: "symbol" }).toXDR("base64")
    );
  });
  const rows = segments.reduce(
    (acc, alternatives) => acc.flatMap((row) => alternatives.map((value) => [...row, value])),
    [[]]
  );
  if (rows.length > 5) {
    throw new Error("Use at most 5 topic combinations.");
  }
  return rows;
}
