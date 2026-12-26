import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The signing check runs before Freighter opens: a key that cannot authorise
 * the transaction never reaches the wallet, and the error carries what the
 * co-sign hand-off needs.
 */

const { horizonServerMock, signTransactionMock } = vi.hoisted(() => ({
  horizonServerMock: { loadAccount: vi.fn(), submitTransaction: vi.fn() },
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

// Sign through the wallet adapter like the app does; random keys can be signed for.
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
const { getActiveNetwork } = await import("./network");
const {
  COSIGN_REQUIRED_CODE,
  COSIGN_REQUIRED_EVENT,
  NOT_A_SIGNER_CODE,
  assertConnectedKeyCanAuthorise,
  sendPaymentWithFreighter,
  signForCosignWithFreighter,
  submitEnvelopeWithFreighter,
} = await import("./freighter");

const destination = StellarSdk.Keypair.random().publicKey();

/** A Horizon-like account record (a real `AccountResponse` carries these fields). */
function accountRecord(id, signers, thresholds) {
  const account = new StellarSdk.Account(id, "100");
  return Object.assign(account, {
    signers: signers.map(([key, weight]) => ({ key, weight, type: "ed25519_public_key" })),
    thresholds: { low_threshold: thresholds[0], med_threshold: thresholds[1], high_threshold: thresholds[2] },
  });
}

function unsignedPayment(from) {
  return new StellarSdk.TransactionBuilder(new StellarSdk.Account(from, "100"), {
    fee: "100",
    networkPassphrase: getActiveNetwork().passphrase,
  })
    .addOperation(StellarSdk.Operation.payment({ destination, asset: StellarSdk.Asset.native(), amount: "1" }))
    .setTimeout(0)
    .build();
}

beforeEach(() => {
  vi.clearAllMocks();
  signTransactionMock.mockImplementation(async (xdr, { networkPassphrase }) => ({
    signedTxXdr: StellarSdk.TransactionBuilder.fromXDR(xdr, networkPassphrase).toXDR(),
  }));
  horizonServerMock.submitTransaction.mockResolvedValue({ hash: "ok" });
});

describe("threshold-aware signing", () => {
  it("stops before the wallet when the key's weight is below the threshold, and offers co-signing", async () => {
    const user = StellarSdk.Keypair.random().publicKey();
    const cosigner = StellarSdk.Keypair.random().publicKey();
    horizonServerMock.loadAccount.mockResolvedValue(
      accountRecord(user, [[user, 1], [cosigner, 1]], [1, 2, 2])
    );
    const events = [];
    const listener = (event) => events.push(event.detail);
    globalThis.window ??= new EventTarget();
    window.addEventListener(COSIGN_REQUIRED_EVENT, listener);

    const error = await sendPaymentWithFreighter(user, destination, "1").catch((err) => err);
    window.removeEventListener(COSIGN_REQUIRED_EVENT, listener);

    expect(error.code).toBe(COSIGN_REQUIRED_CODE);
    expect(error.message).toMatch(/needs weight 2 \(medium threshold\); the connected key adds 1/);
    expect(error.cosign.unsignedXdr).toEqual(expect.any(String));
    expect(events).toHaveLength(1);
    expect(events[0].publicKey).toBe(user);
    expect(signTransactionMock).not.toHaveBeenCalled();
    expect(horizonServerMock.submitTransaction).not.toHaveBeenCalled();
    // The flow's own load is reused, not repeated. The destination is loaded
    // once for the SEP-29 memo-required check.
    const loaded = horizonServerMock.loadAccount.mock.calls.map(([id]) => id);
    expect(loaded.filter((id) => id === user)).toHaveLength(1);
    expect(loaded.filter((id) => id !== user)).toEqual([destination]);
  });

  it("stops before the wallet when the key is not a signer at all", async () => {
    const user = StellarSdk.Keypair.random().publicKey();
    const owner = StellarSdk.Keypair.random().publicKey();
    horizonServerMock.loadAccount.mockResolvedValue(accountRecord(owner, [[owner, 1]], [0, 0, 0]));

    await expect(submitEnvelopeWithFreighter(unsignedPayment(owner).toXDR(), user)).rejects.toMatchObject({
      code: NOT_A_SIGNER_CODE,
    });
    expect(signTransactionMock).not.toHaveBeenCalled();
  });

  it("stops a master key with weight zero", async () => {
    const user = StellarSdk.Keypair.random().publicKey();
    const cosigner = StellarSdk.Keypair.random().publicKey();
    horizonServerMock.loadAccount.mockResolvedValue(
      accountRecord(user, [[user, 0], [cosigner, 1]], [0, 0, 0])
    );
    await expect(submitEnvelopeWithFreighter(unsignedPayment(user).toXDR(), user)).rejects.toMatchObject({
      code: NOT_A_SIGNER_CODE,
    });
  });

  it("signs and submits when the key meets every threshold", async () => {
    const user = StellarSdk.Keypair.random().publicKey();
    horizonServerMock.loadAccount.mockResolvedValue(accountRecord(user, [[user, 2]], [1, 2, 2]));

    await expect(sendPaymentWithFreighter(user, destination, "1")).resolves.toEqual({ hash: "ok" });
    expect(signTransactionMock).toHaveBeenCalledTimes(1);
  });

  it("needs the signers of a per-operation source account too", async () => {
    const user = StellarSdk.Keypair.random().publicKey();
    const other = StellarSdk.Keypair.random().publicKey();
    horizonServerMock.loadAccount.mockImplementation(async (id) =>
      id === user ? accountRecord(user, [[user, 1]], [0, 0, 0]) : accountRecord(other, [[other, 1]], [0, 0, 0])
    );
    const tx = new StellarSdk.TransactionBuilder(new StellarSdk.Account(user, "100"), {
      fee: "100",
      networkPassphrase: getActiveNetwork().passphrase,
    })
      .addOperation(
        StellarSdk.Operation.payment({ source: other, destination, asset: StellarSdk.Asset.native(), amount: "1" })
      )
      .setTimeout(0)
      .build();

    await expect(assertConnectedKeyCanAuthorise(tx, user)).rejects.toMatchObject({
      code: COSIGN_REQUIRED_CODE,
      message: expect.stringContaining(other),
    });
  });

  it("signs for co-signing without submitting", async () => {
    const user = StellarSdk.Keypair.random().publicKey();
    const xdr = unsignedPayment(user).toXDR();
    const signed = await signForCosignWithFreighter(xdr, user);
    const passphrase = getActiveNetwork().passphrase;
    const signedTx = StellarSdk.TransactionBuilder.fromXDR(signed, passphrase);
    expect(signedTx.hash().toString("hex")).toBe(
      StellarSdk.TransactionBuilder.fromXDR(xdr, passphrase).hash().toString("hex")
    );
    expect(signedTx.signatures.length).toBeGreaterThan(0);
    expect(signTransactionMock).toHaveBeenCalledTimes(1);
    expect(horizonServerMock.submitTransaction).not.toHaveBeenCalled();
  });

  it("does not block when the account record carries no signer list", async () => {
    const user = StellarSdk.Keypair.random().publicKey();
    horizonServerMock.loadAccount.mockResolvedValue(new StellarSdk.Account(user, "100"));
    await expect(sendPaymentWithFreighter(user, destination, "1")).resolves.toEqual({ hash: "ok" });
  });
});
