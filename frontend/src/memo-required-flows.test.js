import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildMuxedAddress } from "./addressFormat";
import { MEMO_REQUIRED_DATA_KEY, MemoRequiredError } from "./memoRequired";

const { loadAccountMock, submitTransactionMock, signTransactionMock, offersCallMock } =
  vi.hoisted(() => ({
    loadAccountMock: vi.fn(),
    submitTransactionMock: vi.fn(),
    signTransactionMock: vi.fn(),
    offersCallMock: vi.fn(),
  }));

vi.mock("@stellar/freighter-api", () => ({
  isConnected: vi.fn(),
  setAllowed: vi.fn(),
  getAddress: vi.fn(),
  getNetwork: vi.fn(async () => {
    const { getActiveNetwork } = await import("./network");
    const active = getActiveNetwork();
    return { network: active.id, networkPassphrase: active.passphrase };
  }),
  signTransaction: signTransactionMock,
}));

vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    fetchAccountViaApi: vi.fn(async () => {
      throw new Error("backend disabled in test");
    }),
  };
});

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
          offers: () => ({
            forSeller: () => ({
              limit: () => ({
                order: () => ({
                  call: offersCallMock,
                }),
              }),
            }),
          }),
        };
      }),
    },
  };
});

const StellarSdk = await import("@stellar/stellar-sdk");
const {
  buildPaymentEnvelope,
  sendPaymentWithFreighter,
  pathPaymentWithFreighter,
  mergeAccountWithFreighter,
} = await import("./freighter");

const SOURCE_KEYPAIR = StellarSdk.Keypair.random();
const SOURCE = SOURCE_KEYPAIR.publicKey();
const EXCHANGE = StellarSdk.Keypair.random().publicKey();
const NORMAL_DEST = StellarSdk.Keypair.random().publicKey();

function makeAccount(id, dataAttr = {}) {
  const account = new StellarSdk.Account(id, "10");
  account.id = id;
  account.balances = [{ asset_type: "native", balance: "100.0000000" }];
  account.signers = [{ key: id, weight: 1, type: "ed25519_public_key" }];
  account.data_attr = dataAttr;
  return account;
}

beforeEach(() => {
  vi.clearAllMocks();
  offersCallMock.mockResolvedValue({ records: [] });
  loadAccountMock.mockImplementation(async (accountId) => {
    if (accountId === EXCHANGE) {
      return makeAccount(EXCHANGE, { [MEMO_REQUIRED_DATA_KEY]: "MQ==" });
    }
    if (accountId === NORMAL_DEST) {
      return makeAccount(NORMAL_DEST, { [MEMO_REQUIRED_DATA_KEY]: "MA==" });
    }
    return makeAccount(accountId, {});
  });
  submitTransactionMock.mockResolvedValue({ hash: "sep29hash", ledger: 12 });
  signTransactionMock.mockImplementation(async (xdr) => {
    const transaction = StellarSdk.TransactionBuilder.fromXDR(
      xdr,
      StellarSdk.Networks.TESTNET
    );
    transaction.sign(SOURCE_KEYPAIR);
    return { signedTxXdr: transaction.toXDR() };
  });
});

describe("SEP-29 pre-sign enforcement in freighter.js", () => {
  describe("buildPaymentEnvelope", () => {
    it("blocks when destination requires a memo and none is set", async () => {
      await expect(
        buildPaymentEnvelope(SOURCE, EXCHANGE, "5")
      ).rejects.toBeInstanceOf(MemoRequiredError);
      expect(signTransactionMock).not.toHaveBeenCalled();
    });

    it("blocks a muxed destination when its underlying account requires a memo", async () => {
      const muxedExchange = buildMuxedAddress(EXCHANGE, "99");
      await expect(
        buildPaymentEnvelope(SOURCE, muxedExchange, "5")
      ).rejects.toBeInstanceOf(MemoRequiredError);
      expect(loadAccountMock).toHaveBeenCalledWith(EXCHANGE);
    });

    it("allows when an ID memo is provided", async () => {
      const xdr = await buildPaymentEnvelope(SOURCE, EXCHANGE, "5", null, "id", "0");
      const tx = StellarSdk.TransactionBuilder.fromXDR(
        xdr,
        StellarSdk.Networks.TESTNET
      );
      expect(tx.memo.type).toBe("id");
      expect(tx.memo.value).toBe("0");
    });

    it("allows without memo only when allowMissingMemo is explicitly true", async () => {
      const xdr = await buildPaymentEnvelope(SOURCE, EXCHANGE, "5", null, "text", "", {
        allowMissingMemo: true,
      });
      const tx = StellarSdk.TransactionBuilder.fromXDR(
        xdr,
        StellarSdk.Networks.TESTNET
      );
      expect(tx.memo.type).toBe("none");
    });
  });

  describe("sendPaymentWithFreighter", () => {
    it("blocks before Freighter signing when destination requires a memo and none is set", async () => {
      await expect(
        sendPaymentWithFreighter(SOURCE, EXCHANGE, "10")
      ).rejects.toBeInstanceOf(MemoRequiredError);

      expect(signTransactionMock).not.toHaveBeenCalled();
      expect(submitTransactionMock).not.toHaveBeenCalled();
    });

    it("blocks a muxed address whose base account sets config.memo_required", async () => {
      const muxedExchange = buildMuxedAddress(EXCHANGE, "777");
      await expect(
        sendPaymentWithFreighter(SOURCE, muxedExchange, "10")
      ).rejects.toBeInstanceOf(MemoRequiredError);

      expect(signTransactionMock).not.toHaveBeenCalled();
      expect(submitTransactionMock).not.toHaveBeenCalled();
    });

    it("allows an ID memo or hash memo on a memo-required destination", async () => {
      await sendPaymentWithFreighter(SOURCE, EXCHANGE, "10", null, "id", "4242");
      expect(submitTransactionMock).toHaveBeenCalledTimes(1);
      expect(submitTransactionMock.mock.calls[0][0].memo.type).toBe("id");

      submitTransactionMock.mockClear();
      await sendPaymentWithFreighter(
        SOURCE,
        EXCHANGE,
        "10",
        null,
        "hash",
        "ab".repeat(32)
      );
      expect(submitTransactionMock).toHaveBeenCalledTimes(1);
      expect(submitTransactionMock.mock.calls[0][0].memo.type).toBe("hash");
    });

    it("allows a destination with another config.memo_required value ('0')", async () => {
      await sendPaymentWithFreighter(SOURCE, NORMAL_DEST, "10");
      expect(signTransactionMock).toHaveBeenCalledTimes(1);
      expect(submitTransactionMock).toHaveBeenCalledTimes(1);
    });

    it("proceeds without memo when allowMissingMemo is explicitly confirmed", async () => {
      await sendPaymentWithFreighter(
        SOURCE,
        EXCHANGE,
        "10",
        null,
        "text",
        "",
        null,
        null,
        { allowMissingMemo: true }
      );
      expect(signTransactionMock).toHaveBeenCalledTimes(1);
      expect(submitTransactionMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("pathPaymentWithFreighter", () => {
    it("blocks before Freighter signing when destination requires a memo", async () => {
      await expect(
        pathPaymentWithFreighter({
          publicKey: SOURCE,
          destination: EXCHANGE,
          mode: "strictSend",
          sendAsset: { isNative: true },
          destAsset: { isNative: true },
          amount: "5",
          destMin: "4.9",
        })
      ).rejects.toBeInstanceOf(MemoRequiredError);

      expect(signTransactionMock).not.toHaveBeenCalled();
      expect(submitTransactionMock).not.toHaveBeenCalled();
    });

    it("allows when an explicit ID memo is supplied", async () => {
      await pathPaymentWithFreighter({
        publicKey: SOURCE,
        destination: EXCHANGE,
        mode: "strictSend",
        sendAsset: { isNative: true },
        destAsset: { isNative: true },
        amount: "5",
        destMin: "4.9",
        memoType: "id",
        memo: "88",
      });

      expect(submitTransactionMock).toHaveBeenCalledTimes(1);
      expect(submitTransactionMock.mock.calls[0][0].memo.type).toBe("id");
    });

    it("allows without memo when allowMissingMemo is explicitly true", async () => {
      await pathPaymentWithFreighter({
        publicKey: SOURCE,
        destination: EXCHANGE,
        mode: "strictSend",
        sendAsset: { isNative: true },
        destAsset: { isNative: true },
        amount: "5",
        destMin: "4.9",
        allowMissingMemo: true,
      });

      expect(signTransactionMock).toHaveBeenCalledTimes(1);
      expect(submitTransactionMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("mergeAccountWithFreighter", () => {
    it("blocks before Freighter signing when destination requires a memo", async () => {
      await expect(
        mergeAccountWithFreighter(SOURCE, EXCHANGE, EXCHANGE)
      ).rejects.toBeInstanceOf(MemoRequiredError);

      expect(signTransactionMock).not.toHaveBeenCalled();
      expect(submitTransactionMock).not.toHaveBeenCalled();
    });

    it("allows merge when allowMissingMemo is explicitly confirmed", async () => {
      await mergeAccountWithFreighter(SOURCE, EXCHANGE, EXCHANGE, {
        allowMissingMemo: true,
      });

      expect(signTransactionMock).toHaveBeenCalledTimes(1);
      expect(submitTransactionMock).toHaveBeenCalledTimes(1);
      expect(submitTransactionMock.mock.calls[0][0].operations[0].type).toBe(
        "accountMerge"
      );
    });

    it("allows merge when a memo is supplied", async () => {
      await mergeAccountWithFreighter(SOURCE, EXCHANGE, EXCHANGE, {
        memoType: "text",
        memo: "closing",
      });

      expect(submitTransactionMock).toHaveBeenCalledTimes(1);
      expect(submitTransactionMock.mock.calls[0][0].memo.type).toBe("text");
    });
  });
});
