import { contractMetaWasm, noMetaWasm } from "./test-harness/contractMetaWasm.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { sorobanServerMock } = vi.hoisted(() => ({
  sorobanServerMock: {
    getLatestLedger: vi.fn(),
    getLedgerEntries: vi.fn(),
  },
}));

const freighterApi = {
  isConnected: vi.fn(),
  setAllowed: vi.fn(),
  getAddress: vi.fn(),
  getNetwork: vi.fn(),
  signTransaction: vi.fn(),
};
const { installWalletStub } = await import("./walletTestUtils");
installWalletStub(freighterApi);

vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    rpc: {
      ...actual.rpc,
      Server: vi.fn(function () {
        return sorobanServerMock;
      }),
    },
  };
});

const StellarSdk = await import("@stellar/stellar-sdk");
const { readContractTTL } = await import("./freighter");

const wasmFixture = contractMetaWasm();
const noMetaFixture = noMetaWasm();

const CONTRACT_ID = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 1));

function ledgerEntriesFor(wasm) {
  const wasmHash = StellarSdk.hash(wasm);
  const instanceVal = StellarSdk.xdr.ScVal.scvContractInstance(
    new StellarSdk.xdr.ScContractInstance({
      executable: StellarSdk.xdr.ContractExecutable.contractExecutableWasm(wasmHash),
      storage: null,
    })
  );
  const contractData = StellarSdk.xdr.LedgerEntryData.contractData(
    new StellarSdk.xdr.ContractDataEntry({
      ext: StellarSdk.xdr.ExtensionPoint.fromXDR(Buffer.alloc(4)),
      contract: StellarSdk.Address.fromString(CONTRACT_ID).toScAddress(),
      key: StellarSdk.xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: StellarSdk.xdr.ContractDataDurability.persistent(),
      val: instanceVal,
    })
  );
  const codeData = StellarSdk.xdr.LedgerEntryData.contractCode(
    new StellarSdk.xdr.ContractCodeEntry({
      ext: StellarSdk.xdr.ContractCodeEntryExt.fromXDR(Buffer.alloc(4)),
      hash: wasmHash,
      code: wasm,
    })
  );
  return {
    wasmHash: Buffer.from(wasmHash).toString("hex"),
    instance: { val: contractData.toXDR("base64"), liveUntilLedgerSeq: 2000 },
    code: { val: codeData.toXDR("base64"), liveUntilLedgerSeq: 3000 },
  };
}

describe("readContractTTL metadata", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sorobanServerMock.getLatestLedger.mockResolvedValue({ sequence: 1000 });
  });

  it("decodes metadata from the deployed code entry", async () => {
    const entries = ledgerEntriesFor(wasmFixture);
    // First call reads the contract data entry, then the code entry.
    sorobanServerMock.getLedgerEntries
      .mockResolvedValueOnce({ entries: [entries.instance] })
      .mockResolvedValueOnce({ entries: [entries.code] });

    const result = await readContractTTL(CONTRACT_ID);

    expect(result.wasmHash).toBe(entries.wasmHash);
    expect(result.codeTTL).toBe(3000);
    expect(result.contractMeta).toEqual(
      expect.arrayContaining([
        { key: "name", value: "Kitewell Registry" },
        { key: "interface_version", value: "1" },
        { key: "future_key", value: "kept as text" },
      ])
    );
  });

  it("returns no metadata for a code entry without the custom section", async () => {
    const entries = ledgerEntriesFor(noMetaFixture);
    sorobanServerMock.getLedgerEntries
      .mockResolvedValueOnce({ entries: [entries.instance] })
      .mockResolvedValueOnce({ entries: [entries.code] });

    const result = await readContractTTL(CONTRACT_ID);

    expect(result.contractMeta).toEqual([]);
  });
});
