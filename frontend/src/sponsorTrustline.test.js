import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * CI-friendly tests for `sponsorTrustlineWithFreighter`. Freighter and Horizon
 * are mocked; the real SDK builds the three-operation envelope so the order and
 * operation sources are asserted on the submitted transaction.
 */

const { loadAccountMock, submitTransactionMock, signTransactionMock } =
  vi.hoisted(() => ({
    loadAccountMock: vi.fn(),
    submitTransactionMock: vi.fn(),
    signTransactionMock: vi.fn(),
  }));

const freighterApi = {
  getNetwork: vi.fn().mockResolvedValue({
    network: "TESTNET",
    networkPassphrase: "Test SDF Network ; September 2015",
  }),
  getNetworkDetails: vi.fn().mockResolvedValue({
    network: "TESTNET",
    networkPassphrase: "Test SDF Network ; September 2015",
  }),
  isConnected: vi.fn(),
  setAllowed: vi.fn(),
  getAddress: vi.fn(),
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
        };
      }),
    },
  };
});

const StellarSdk = await import("@stellar/stellar-sdk");
const { sponsorTrustlineWithFreighter } = await import("./freighter");

const SPONSOR_KEYPAIR = StellarSdk.Keypair.random();
const SPONSORED_KEYPAIR = StellarSdk.Keypair.random();
const SPONSOR = SPONSOR_KEYPAIR.publicKey();
const SPONSORED = SPONSORED_KEYPAIR.publicKey();
const ISSUER = StellarSdk.Keypair.random().publicKey();

function signWith(keypair) {
  return async (xdr, options) => {
    if (options.address !== keypair.publicKey()) return { signedTxXdr: xdr };
    const transaction = StellarSdk.TransactionBuilder.fromXDR(
      xdr,
      StellarSdk.Networks.TESTNET
    );
    transaction.sign(keypair);
    return { signedTxXdr: transaction.toXDR() };
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  loadAccountMock.mockResolvedValue(new StellarSdk.Account(SPONSOR, "1"));
  submitTransactionMock.mockResolvedValue({ hash: "sponsorhash", ledger: 8 });
  signTransactionMock.mockImplementation(async (xdr, options) => {
    const keypair =
      options.address === SPONSORED ? SPONSORED_KEYPAIR : SPONSOR_KEYPAIR;
    return signWith(keypair)(xdr, options);
  });
});

const form = {
  publicKey: SPONSOR,
  sponsoredAccount: SPONSORED,
  assetCode: "USDC",
  assetIssuer: ISSUER,
};

describe("sponsorTrustlineWithFreighter", () => {
  it("locks the begin → changeTrust → end operation order", async () => {
    await sponsorTrustlineWithFreighter(form);

    expect(submitTransactionMock).toHaveBeenCalledTimes(1);
    const transaction = submitTransactionMock.mock.calls[0][0];

    expect(transaction.operations.map((op) => op.type)).toEqual([
      "beginSponsoringFutureReserves",
      "changeTrust",
      "endSponsoringFutureReserves",
    ]);
    expect(transaction.operations[0].sponsoredId).toBe(SPONSORED);
    expect(transaction.operations[1].source).toBe(SPONSORED);
    expect(transaction.operations[2].source).toBe(SPONSOR);
    expect(transaction.operations[1].line.getCode()).toBe("USDC");
    expect(transaction.operations[1].line.getIssuer()).toBe(ISSUER);
    expect(transaction.source).toBe(SPONSOR);
    expect(transaction.signatures).toHaveLength(2);
  });

  it("refuses to sponsor the connected account itself", async () => {
    await expect(
      sponsorTrustlineWithFreighter({ ...form, sponsoredAccount: SPONSOR })
    ).rejects.toThrow(/cannot sponsor a trustline for the connected account/);

    expect(submitTransactionMock).not.toHaveBeenCalled();
  });

  it("does not submit when the sponsored account signature is missing", async () => {
    // The sponsor signs; for the sponsored account the wallet answers with a
    // signature by some other account instead of the sponsored one.
    const outsider = StellarSdk.Keypair.random();
    signTransactionMock.mockImplementation(async (xdr, options) =>
      options.address === SPONSORED
        ? signWith(outsider)(xdr, { ...options, address: outsider.publicKey() })
        : signWith(SPONSOR_KEYPAIR)(xdr, options)
    );

    // The wallet boundary refuses an envelope the sponsored account did not sign.
    await expect(sponsorTrustlineWithFreighter(form)).rejects.toThrow(
      new RegExp(`did not sign with ${SPONSORED}|Both the sponsor and the sponsored account must sign`)
    );

    expect(submitTransactionMock).not.toHaveBeenCalled();
  });
});
