import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Test that account sequence is loaded fresh before each transaction build.
 */

const { horizonServerMock, signTransactionMock } = vi.hoisted(() => ({
  horizonServerMock: {
    loadAccount: vi.fn(),
    submitTransaction: vi.fn(),
  },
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
        return horizonServerMock;
      }),
    },
  };
});

const StellarSdk = await import("@stellar/stellar-sdk");
const { sendPaymentWithFreighter } = await import("./freighter");

describe("sequence loading", () => {
  const mockPublicKey = StellarSdk.Keypair.random().publicKey();
  const mockDestination = StellarSdk.Keypair.random().publicKey();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("loads account immediately before building transaction", async () => {
    const mockAccount = new StellarSdk.Account(mockPublicKey, "100");

    horizonServerMock.loadAccount.mockResolvedValue(mockAccount);
    horizonServerMock.submitTransaction.mockResolvedValue({
      hash: "tx-hash",
      successful: true,
    });

    const buildRealTx = (account) =>
      new StellarSdk.TransactionBuilder(account, {
        fee: StellarSdk.BASE_FEE,
        networkPassphrase: StellarSdk.Networks.TESTNET,
      })
        .addOperation(
          StellarSdk.Operation.payment({
            destination: mockDestination,
            asset: StellarSdk.Asset.native(),
            amount: "10",
          })
        )
        .setTimeout(180)
        .build();

    buildRealTx(mockAccount);
    // The wallet signs exactly the transaction it is given.
    signTransactionMock.mockImplementation(async (xdr) => ({ signedTxXdr: xdr }));

    await sendPaymentWithFreighter(mockPublicKey, mockDestination, "10");

    // Should have called loadAccount to get fresh sequence for source account
    expect(horizonServerMock.loadAccount).toHaveBeenCalledWith(mockPublicKey);
    const sourceLoads = horizonServerMock.loadAccount.mock.calls.filter(
      ([accountId]) => accountId === mockPublicKey
    );
    expect(sourceLoads).toHaveLength(1);
  });
});
