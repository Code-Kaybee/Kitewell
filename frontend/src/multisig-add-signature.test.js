import { beforeEach, describe, expect, it, vi } from "vitest";

const { loadAccountMock, submitTransactionMock, signTransactionMock, getNetworkMock } =
  vi.hoisted(() => ({
    loadAccountMock: vi.fn(),
    submitTransactionMock: vi.fn(),
    signTransactionMock: vi.fn(),
    getNetworkMock: vi.fn(),
  }));

const freighterApi = {
  isConnected: vi.fn(),
  setAllowed: vi.fn(),
  getAddress: vi.fn(),
  getNetwork: getNetworkMock,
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
        return { loadAccount: loadAccountMock, submitTransaction: submitTransactionMock };
      }),
    },
  };
});

const StellarSdk = await import("@stellar/stellar-sdk");
const { getActiveNetwork } = await import("./network");
const {
  addSignatureToEnvelopeWithFreighter,
  inspectMultisigEnvelope,
  submitMultisigEnvelope,
} = await import("./multisigEnvelope");

const source = StellarSdk.Keypair.random();
const cosigner = StellarSdk.Keypair.random();
const outsider = StellarSdk.Keypair.random();

function account() {
  return {
    signers: [
      { key: source.publicKey(), weight: 1, type: "ed25519_public_key" },
      { key: cosigner.publicKey(), weight: 1, type: "ed25519_public_key" },
    ],
    thresholds: { low_threshold: 1, med_threshold: 2, high_threshold: 2 },
  };
}

function payment() {
  return StellarSdk.Operation.payment({
    destination: outsider.publicKey(),
    asset: StellarSdk.Asset.native(),
    amount: "1",
  });
}

function fixture(passphrase = getActiveNetwork().passphrase, operations = [payment()]) {
  const builder = new StellarSdk.TransactionBuilder(
    new StellarSdk.Account(source.publicKey(), "1"),
    { fee: "100", networkPassphrase: passphrase }
  );
  operations.forEach((operation) => builder.addOperation(operation));
  const tx = builder.setTimeout(0).build();
  tx.sign(source);
  return tx;
}

function sigKeys(tx) {
  return tx.signatures.map((s) => s.signature().toString("hex"));
}

beforeEach(() => {
  vi.clearAllMocks();
  const active = getActiveNetwork();
  getNetworkMock.mockResolvedValue({ network: active.id, networkPassphrase: active.passphrase });
  loadAccountMock.mockImplementation(async () => account());
  signTransactionMock.mockImplementation(async (xdr, { networkPassphrase }) => {
    // Freighter returns the tx with only its own signature appended.
    const tx = StellarSdk.TransactionBuilder.fromXDR(xdr, networkPassphrase);
    tx.signatures.length = 0;
    tx.sign(cosigner);
    return { signedTxXdr: tx.toXDR() };
  });
  submitTransactionMock.mockResolvedValue({ hash: "ok" });
});

describe("multi-sig envelope co-signing", () => {
  it("adds one signature and keeps the original signature", async () => {
    const tx = fixture();
    const originalSig = sigKeys(tx)[0];

    const before = await inspectMultisigEnvelope(tx.toXDR());
    expect(before.totalWeight).toBe(1);
    expect(before.meets).toEqual({ low: true, medium: false, high: false });

    const result = await addSignatureToEnvelopeWithFreighter(tx.toXDR(), cosigner.publicKey());
    const merged = StellarSdk.TransactionBuilder.fromXDR(result.xdr, getActiveNetwork().passphrase);

    expect(merged.signatures).toHaveLength(2);
    expect(sigKeys(merged)[0]).toBe(originalSig);
    expect(result.signers.every((s) => s.signed)).toBe(true);
    expect(result.meets.medium).toBe(true);
  });

  it("refuses an account that is not a signer", async () => {
    await expect(
      addSignatureToEnvelopeWithFreighter(fixture().toXDR(), outsider.publicKey())
    ).rejects.toThrow(/not a signer/);
    expect(signTransactionMock).not.toHaveBeenCalled();
  });

  it("refuses an account that already signed", async () => {
    await expect(
      addSignatureToEnvelopeWithFreighter(fixture().toXDR(), source.publicKey())
    ).rejects.toThrow(/already signed/);
  });

  it("refuses an envelope signed on another network", async () => {
    const other = fixture("Some Other Network ; 2026");
    await expect(inspectMultisigEnvelope(other.toXDR())).rejects.toThrow(/different network/);
  });

  it("refuses when Freighter is on another network", async () => {
    getNetworkMock.mockResolvedValue({ network: "X", networkPassphrase: "Some Other Network ; 2026" });
    await expect(
      addSignatureToEnvelopeWithFreighter(fixture().toXDR(), cosigner.publicKey())
    ).rejects.toThrow(/Switch either side/);
  });

  it("refuses to submit below the medium threshold", async () => {
    await expect(submitMultisigEnvelope(fixture().toXDR())).rejects.toThrow(
      /below its medium threshold \(2\)/
    );
    expect(submitTransactionMock).not.toHaveBeenCalled();
  });
});

describe("threshold per envelope", () => {
  const passphrase = () => getActiveNetwork().passphrase;

  it("submits a low-threshold envelope (bump sequence) with one signature", async () => {
    const tx = fixture(passphrase(), [StellarSdk.Operation.bumpSequence({ bumpTo: "5" })]);
    const summary = await inspectMultisigEnvelope(tx.toXDR());
    expect(summary.required).toEqual({ level: "low", threshold: 1, met: true });
    expect(summary.meets.medium).toBe(false);

    await expect(submitMultisigEnvelope(tx.toXDR())).resolves.toEqual({ hash: "ok" });
    expect(submitTransactionMock).toHaveBeenCalledTimes(1);
  });

  it("submits a low-threshold allow-trust envelope with one signature", async () => {
    const tx = fixture(passphrase(), [
      StellarSdk.Operation.allowTrust({ trustor: outsider.publicKey(), assetCode: "USD", authorize: 1 }),
    ]);
    await expect(submitMultisigEnvelope(tx.toXDR())).resolves.toEqual({ hash: "ok" });
  });

  it("refuses a signer change that meets medium but not high", async () => {
    loadAccountMock.mockImplementation(async () => ({
      ...account(),
      thresholds: { low_threshold: 1, med_threshold: 2, high_threshold: 3 },
    }));
    const tx = fixture(passphrase(), [
      StellarSdk.Operation.setOptions({ signer: { ed25519PublicKey: outsider.publicKey(), weight: 1 } }),
    ]);
    tx.sign(cosigner);

    const summary = await inspectMultisigEnvelope(tx.toXDR());
    expect(summary.meets.medium).toBe(true);
    expect(summary.required).toEqual({ level: "high", threshold: 3, met: false });
    await expect(submitMultisigEnvelope(tx.toXDR())).rejects.toThrow(/below its high threshold \(3\)/);
    expect(submitTransactionMock).not.toHaveBeenCalled();
  });

  it("treats a home-domain-only set-options as medium", async () => {
    const tx = fixture(passphrase(), [StellarSdk.Operation.setOptions({ homeDomain: "example.com" })]);
    tx.sign(cosigner);
    const summary = await inspectMultisigEnvelope(tx.toXDR());
    expect(summary.required).toEqual({ level: "medium", threshold: 2, met: true });
    await expect(submitMultisigEnvelope(tx.toXDR())).resolves.toEqual({ hash: "ok" });
  });

  it("needs the signers of an operation's own source account", async () => {
    const other = StellarSdk.Keypair.random();
    loadAccountMock.mockImplementation(async (id) =>
      id === other.publicKey()
        ? {
            signers: [{ key: other.publicKey(), weight: 1, type: "ed25519_public_key" }],
            thresholds: { low_threshold: 0, med_threshold: 0, high_threshold: 0 },
          }
        : account()
    );
    const op = StellarSdk.Operation.payment({
      source: other.publicKey(),
      destination: outsider.publicKey(),
      asset: StellarSdk.Asset.native(),
      amount: "1",
    });
    const tx = fixture(passphrase(), [StellarSdk.Operation.bumpSequence({ bumpTo: "5" }), op]);

    await expect(submitMultisigEnvelope(tx.toXDR())).rejects.toThrow(
      new RegExp(`${other.publicKey()} has signature weight 0, below its medium threshold \\(1\\)`)
    );

    tx.sign(other);
    await expect(submitMultisigEnvelope(tx.toXDR())).resolves.toEqual({ hash: "ok" });
  });
});
