import { persistentStore } from "./persistentStore.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * CI-friendly tests for the persisted per-operation fee and its use in the
 * payment, trustline, and path-payment builders. Horizon and Freighter are
 * mocked; the real SDK builds the transaction.
 */

const { loadAccountMock, submitTransactionMock, signTransactionMock } =
  vi.hoisted(() => ({
    loadAccountMock: vi.fn(),
    submitTransactionMock: vi.fn(),
    signTransactionMock: vi.fn(),
  }));

const freighterApi = {
  isConnected: vi.fn(),
  setAllowed: vi.fn(),
  getAddress: vi.fn(),
  getNetwork: vi.fn(async () => {
    const { getActiveNetwork } = await import("./network");
    const active = getActiveNetwork();
    return { network: active.id, networkPassphrase: active.passphrase };
  }),
  signTransaction: signTransactionMock,
};
const { installWalletStub } = await import("./walletTestUtils");
installWalletStub(freighterApi);

vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    Horizon: {
      ...actual.Horizon,
      Server: vi.fn(function () {
        return {
          loadAccount: loadAccountMock,
          submitTransaction: submitTransactionMock,
          ledgers: () => ({
            order: () => ({
              limit: () => ({ call: vi.fn().mockResolvedValue({ records: [{ base_reserve_in_stroops: "5000000" }] }) }),
            }),
          }),
        };
      }),
    },
  };
});

const StellarSdk = await import("@stellar/stellar-sdk");
const {
  DEFAULT_INSTRUCTION_MARGIN_PERCENT,
  DEFAULT_RESOURCE_MARGIN_PERCENT,
  FEE_STORAGE_KEY,
  getContractFeePerOperation,
  getFeeControls,
  getFeePerOperation,
  loadFeeSetting,
  migrateFeeSetting,
  parseFeeCeiling,
  parseFeeStroops,
  parseMarginPercent,
  resolveSorobanInclusionFee,
  saveFeeSetting,
} = await import("./feeSetting");
const {
  changeTrustWithFreighter,
  pathPaymentWithFreighter,
  sendPaymentWithFreighter,
} = await import("./freighter");
const { setActiveNetwork } = await import("./network");

const SOURCE = StellarSdk.Keypair.random().publicKey();
const DESTINATION = StellarSdk.Keypair.random().publicKey();
const ISSUER = StellarSdk.Keypair.random().publicKey();

function memoryStorage() {
  const data = new Map();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
    clear: () => data.clear(),
  };
}

beforeEach(async () => {
  await persistentStore.clear("fee");
  setActiveNetwork("TESTNET");
  vi.stubGlobal("localStorage", memoryStorage());
  vi.clearAllMocks();
  const mockAccount = new StellarSdk.Account(SOURCE, "1");
  mockAccount.balances = [{ asset_type: "native", balance: "1000.0000000" }];
  mockAccount.subentry_count = 0;
  loadAccountMock.mockResolvedValue(mockAccount);
  submitTransactionMock.mockResolvedValue({ hash: "feehash", ledger: 2 });
  signTransactionMock.mockImplementation(async (xdr) => ({ signedTxXdr: xdr }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  setActiveNetwork("TESTNET");
});

describe("parseFeeStroops", () => {
  it("accepts positive whole stroops", () => {
    expect(parseFeeStroops("500")).toBe("500");
    expect(parseFeeStroops(700)).toBe("700");
    expect(parseFeeStroops(" 100 ")).toBe("100");
  });

  it("refuses zero", () => {
    expect(() => parseFeeStroops("0")).toThrow(/greater than zero/);
    expect(() => parseFeeStroops(0)).toThrow(/greater than zero/);
  });

  it("refuses negative, fractional, and non-numeric fees", () => {
    expect(() => parseFeeStroops("-1")).toThrow(/whole number/);
    expect(() => parseFeeStroops("1.5")).toThrow(/whole number/);
    expect(() => parseFeeStroops("abc")).toThrow(/whole number/);
    expect(() => parseFeeStroops("")).toThrow(/whole number/);
  });
});

describe("fee persistence", () => {
  it("round-trips the selection through the browser store", () => {
    const saved = saveFeeSetting({ source: "p99", stroops: "900" });

    expect(saved).toEqual({ source: "p99", stroops: "900" });
    expect(loadFeeSetting()).toEqual({ source: "p99", stroops: "900" });
    expect(getFeePerOperation()).toBe("900");
    expect(persistentStore.snapshot("fee")).toEqual(saved);
  });

  it("returns null when nothing is stored", () => {
    expect(loadFeeSetting()).toBeNull();
    expect(getFeePerOperation()).toBeNull();
  });

  it("ignores corrupt storage", () => {
    localStorage.setItem(FEE_STORAGE_KEY, "{not-json");
    expect(loadFeeSetting()).toBeNull();

    localStorage.setItem(
      FEE_STORAGE_KEY,
      JSON.stringify({ source: "p10", stroops: "0" })
    );
    expect(loadFeeSetting()).toBeNull();
  });

  it("keeps the previous choice when a zero fee is refused", () => {
    saveFeeSetting({ source: "custom", stroops: "500" });

    expect(() =>
      saveFeeSetting({ source: "custom", stroops: "0" })
    ).toThrow(/greater than zero/);

    expect(loadFeeSetting()).toEqual({ source: "custom", stroops: "500" });
  });
});

describe("Soroban fee controls and legacy settings", () => {
  it("round-trips contract override, margins and total fee ceiling", () => {
    const saved = saveFeeSetting({
      source: "custom",
      stroops: "250",
      contractFee: "400",
      instructionMargin: 15,
      resourceMargin: 25,
      maxFee: "50000",
    });

    expect(saved).toEqual({
      source: "custom",
      stroops: "250",
      contractFee: "400",
      instructionMargin: 15,
      resourceMargin: 25,
      maxFee: "50000",
    });
    expect(loadFeeSetting()).toEqual(saved);
    expect(getFeeControls()).toEqual({
      instructionMarginPercent: 15,
      resourceMarginPercent: 25,
      maxFee: "50000",
      contractFee: "400",
    });
    expect(getContractFeePerOperation()).toBe("400");
    expect(resolveSorobanInclusionFee()).toBe("400");
    expect(resolveSorobanInclusionFee("700")).toBe("700");
  });

  it("keeps margins and ceiling when only the classic fee changes", () => {
    saveFeeSetting({
      source: "p10",
      stroops: "200",
      instructionMargin: 20,
      resourceMargin: 30,
      maxFee: "9000",
    });
    const saved = saveFeeSetting({ source: "custom", stroops: "300" });

    expect(saved).toMatchObject({
      source: "custom",
      stroops: "300",
      instructionMargin: 20,
      resourceMargin: 30,
      maxFee: "9000",
    });
  });

  it("migrates legacy stored fee shapes", () => {
    expect(migrateFeeSetting("500")).toEqual({ source: "custom", stroops: "500" });
    expect(migrateFeeSetting({ mode: "p10", fee: "250" })).toEqual({
      source: "p10",
      stroops: "250",
    });
    expect(
      migrateFeeSetting({ feeSource: "custom", feePerOperation: 300 })
    ).toEqual({ source: "custom", stroops: "300" });
    expect(
      migrateFeeSetting({
        source: "custom",
        stroops: "200",
        sorobanFee: "350",
        instructionMarginPercent: 5,
        resourceMarginPercent: 7,
        feeCeiling: "8000",
      })
    ).toEqual({
      source: "custom",
      stroops: "200",
      contractFee: "350",
      instructionMargin: 5,
      resourceMargin: 7,
      maxFee: "8000",
    });
    expect(migrateFeeSetting("{not-json")).toBeNull();
  });

  it("returns defaults and validates margins and ceiling", () => {
    expect(getFeeControls()).toEqual({
      instructionMarginPercent: DEFAULT_INSTRUCTION_MARGIN_PERCENT,
      resourceMarginPercent: DEFAULT_RESOURCE_MARGIN_PERCENT,
      maxFee: null,
      contractFee: null,
    });
    expect(parseMarginPercent("0")).toBe(0);
    expect(parseMarginPercent("100")).toBe(100);
    expect(() => parseMarginPercent("101")).toThrow(/between 0 and 100/);
    expect(() => parseMarginPercent("1.5")).toThrow(/whole number/);
    expect(parseFeeCeiling("")).toBeNull();
    expect(parseFeeCeiling("5000")).toBe("5000");
    expect(() => parseFeeCeiling("0")).toThrow(/greater than zero/);
  });
});

describe("transactions use the selected fee per operation", () => {
  it("applies a typed fee to a built payment", async () => {
    saveFeeSetting({ source: "custom", stroops: "750" });

    await sendPaymentWithFreighter(SOURCE, DESTINATION, "1");

    expect(submitTransactionMock).toHaveBeenCalledTimes(1);
    expect(submitTransactionMock.mock.calls[0][0].fee).toBe("750");
  });

  it("applies the fee to a trustline", async () => {
    saveFeeSetting({ source: "p10", stroops: "550" });

    await changeTrustWithFreighter(SOURCE, "USDC", ISSUER, "100");

    expect(submitTransactionMock.mock.calls[0][0].fee).toBe("550");
  });

  it("applies the fee to a path payment", async () => {
    saveFeeSetting({ source: "mode", stroops: "600" });

    await pathPaymentWithFreighter({
      publicKey: SOURCE,
      destination: DESTINATION,
      mode: "strictSend",
      sendAsset: { isNative: true },
      destAsset: { isNative: true },
      amount: "1",
      destMin: "0.5",
    });

    expect(submitTransactionMock.mock.calls[0][0].fee).toBe("600");
  });

  it("falls back to the SDK fee when no choice is saved", async () => {
    await sendPaymentWithFreighter(SOURCE, DESTINATION, "1");

    expect(submitTransactionMock.mock.calls[0][0].fee).toBe(
      StellarSdk.BASE_FEE
    );
  });
});
