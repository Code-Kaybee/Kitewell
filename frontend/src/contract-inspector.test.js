import { describe, expect, it, vi } from "vitest";
import * as StellarSdk from "@stellar/stellar-sdk";
import {
  decodeContractEvent,
  decodeInstanceEntry,
  decodeLedgerEntryData,
  decodeScVal,
  loadContractSpec,
  readKeyValue,
  topicsFromInputs,
} from "./contractInspector";

describe("contract inspector decoders and topic patterns", () => {
  it("keeps a structural value and raw ScVal XDR for export or copying", () => {
    const scVal = StellarSdk.nativeToScVal("hello", { type: "string" });
    expect(decodeScVal(scVal)).toEqual({
      type: "SCV_STRING",
      value: "hello",
      rawXdr: scVal.toXDR("base64"),
    });
  });

  it("encodes alternatives and wildcards by positional topic filters", () => {
    const filters = topicsFromInputs(["register,paused", "", "*", ""]);
    expect(filters).toEqual([
      [StellarSdk.nativeToScVal("register", { type: "symbol" }).toXDR("base64"), "*", "*"],
      [StellarSdk.nativeToScVal("paused", { type: "symbol" }).toXDR("base64"), "*", "*"],
    ]);
  });

  it("rejects more than five topic combinations", () => {
    expect(() => topicsFromInputs(["a,b,c", "d,e"]))
      .toThrow(/at most 5 topic combinations/);
  });

  it("rejects more than the maximum number of topic positions", () => {
    expect(() => topicsFromInputs(["a", "b", "c", "d", "e"]))
      .toThrow(/no more than 4/);
  });

  it("accepts raw ScVal XDR for topics that are not symbols", () => {
    const address = StellarSdk.nativeToScVal(
      "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
      { type: "address" }
    );
    expect(topicsFromInputs([`xdr:${address.toXDR("base64")}`]))
      .toEqual([[address.toXDR("base64")]]);
  });

  it("decodes the instance storage map and the entry expiry ledger", () => {
    const key = StellarSdk.nativeToScVal("name", { type: "symbol" });
    const value = StellarSdk.nativeToScVal("Example", { type: "string" });
    const instance = new StellarSdk.xdr.ScContractInstance({
      executable: StellarSdk.xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32)),
      storage: [new StellarSdk.xdr.ScMapEntry({ key, val: value })],
    });
    const valueScVal = StellarSdk.xdr.ScVal.scvContractInstance(instance);
    const ledgerEntry = StellarSdk.xdr.LedgerEntryData.contractData(
      new StellarSdk.xdr.ContractDataEntry({
        ext: new StellarSdk.xdr.ExtensionPoint(0),
        contract: StellarSdk.Address.fromString(
          "CCWLNS5HECRJ2GM3Q6JZZDV334ZXYO6EKZLFPLQRXO6SUDAKMS4U3E3X"
        ).toScAddress(),
        key: StellarSdk.xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: StellarSdk.xdr.ContractDataDurability.persistent(),
        val: valueScVal,
      })
    );

    expect(decodeInstanceEntry({
      val: ledgerEntry.toXDR("base64"),
      liveUntilLedgerSeq: 900,
    })).toMatchObject([{
      key: { value: "name" },
      value: { value: "Example" },
      durability: "instance",
      liveUntilLedgerSeq: 900,
    }]);
    expect(decodeInstanceEntry({
      val: ledgerEntry,
      liveUntilLedgerSeq: 900,
    })).toHaveLength(1);
    expect(decodeLedgerEntryData(ledgerEntry)).toBe(ledgerEntry);
  });

  it("loads and caches a Wasm spec by network and code hash", async () => {
    const hash = Buffer.alloc(32, 7);
    const instance = new StellarSdk.xdr.ScContractInstance({
      executable: StellarSdk.xdr.ContractExecutable.contractExecutableWasm(hash),
      storage: [],
    });
    const ledgerEntry = StellarSdk.xdr.LedgerEntryData.contractData(
      new StellarSdk.xdr.ContractDataEntry({
        ext: new StellarSdk.xdr.ExtensionPoint(0),
        contract: StellarSdk.Address.fromString(
          "CCWLNS5HECRJ2GM3Q6JZZDV334ZXYO6EKZLFPLQRXO6SUDAKMS4U3E3X"
        ).toScAddress(),
        key: StellarSdk.xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: StellarSdk.xdr.ContractDataDurability.persistent(),
        val: StellarSdk.xdr.ScVal.scvContractInstance(instance),
      })
    );
    const spec = { parseEvent: vi.fn() };
    const fromWasm = vi.spyOn(StellarSdk.contract.Spec, "fromWasm").mockReturnValue(spec);
    const rpc = { getContractWasmByHash: vi.fn().mockResolvedValue(Buffer.from([0])) };
    const network = { rpcUrl: "https://spec-cache.example/rpc" };

    await expect(loadContractSpec(rpc, "CCWLNS5HECRJ2GM3Q6JZZDV334ZXYO6EKZLFPLQRXO6SUDAKMS4U3E3X", network, {
      val: ledgerEntry.toXDR("base64"),
    })).resolves.toBe(spec);
    await expect(loadContractSpec(rpc, "CCWLNS5HECRJ2GM3Q6JZZDV334ZXYO6EKZLFPLQRXO6SUDAKMS4U3E3X", network, {
      val: ledgerEntry.toXDR("base64"),
    })).resolves.toBe(spec);

    expect(rpc.getContractWasmByHash).toHaveBeenCalledOnce();
    expect(fromWasm).toHaveBeenCalledOnce();
    fromWasm.mockRestore();
  });

  it("decodes events with the contract spec and normalizes large values", () => {
    const spec = {
      parseEvent: vi.fn(() => ({
        name: "transfer",
        data: { amount: 9007199254740993n, payload: Uint8Array.from([10, 255]) },
      })),
    };
    const event = decodeContractEvent({
      id: "event-1",
      topic: [],
      value: StellarSdk.nativeToScVal("event", { type: "string" }).toXDR("base64"),
    }, 0, spec);

    expect(event.specDecoded).toEqual({
      name: "transfer",
      data: { amount: "9007199254740993", payload: "0aff" },
    });
    expect(event.specDecodeError).toBeNull();
  });

  it("parses supported key types and refuses malformed byte keys", () => {
    expect(StellarSdk.scValToNative(readKeyValue("demo", "string"))).toBe("demo");
    expect(StellarSdk.scValToNative(readKeyValue("99", "u32"))).toBe(99);
    expect(() => readKeyValue("abc", "bytes")).toThrow(/even-length hexadecimal/);
  });
});
