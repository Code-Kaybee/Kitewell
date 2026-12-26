import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * CI-friendly tests for the sponsored account creation flow.
 * Freighter and Horizon are mocked; the real SDK builds the transaction.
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
  signAuthEntry: vi.fn(),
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
const {
  SPONSOR_SEQUENCE_CHANGED_CODE,
  buildSponsoredAccountCreationEnvelope,
  buildSponsoredOnboardingEnvelope,
  coSignSponsoredOnboardingDraft,
  collectSponsoredOnboardingSignature,
  createSponsoredOnboardingDraft,
  inspectSponsoredOnboardingSignatures,
  requiredSignersForOnboarding,
  sponsorAccountCreationWithFreighter,
  submitSponsoredOnboardingDraft,
  verifyTransactionSignature,
} = await import("./freighter");
const {
  onboardingReserveInStroops,
  onboardingReserveSummary,
  sponsorOnboardingBalance,
} = await import("./accountReserve");

const SPONSOR = StellarSdk.Keypair.random();
const NEW_ACCOUNT = StellarSdk.Keypair.random();
const OTHER_ACCOUNT = StellarSdk.Keypair.random();

function draftXdr({ newAccount = NEW_ACCOUNT, sequence = "5" } = {}) {
  return buildSponsoredAccountCreationEnvelope({
    sponsor: SPONSOR.publicKey(),
    newAccount: newAccount.publicKey(),
    sequence,
  }).toXDR();
}

beforeEach(() => {
  vi.clearAllMocks();
  loadAccountMock.mockResolvedValue(
    new StellarSdk.Account(SPONSOR.publicKey(), "5")
  );
});

describe("buildSponsoredAccountCreationEnvelope", () => {
  it("locks the three-operation order and the zero starting balance", () => {
    const transaction = buildSponsoredAccountCreationEnvelope({
      sponsor: SPONSOR.publicKey(),
      newAccount: NEW_ACCOUNT.publicKey(),
      sequence: "5",
    });

    expect(transaction.operations).toHaveLength(3);
    expect(transaction.operations[0].type).toBe(
      "beginSponsoringFutureReserves"
    );
    expect(transaction.operations[0].sponsoredId).toBe(NEW_ACCOUNT.publicKey());
    expect(transaction.operations[1].type).toBe("createAccount");
    expect(transaction.operations[1].destination).toBe(NEW_ACCOUNT.publicKey());
    // The SDK normalizes the amount, but the starting balance is zero.
    expect(Number(transaction.operations[1].startingBalance)).toBe(0);
    expect(transaction.operations[2].type).toBe("endSponsoringFutureReserves");
  });

  it("refuses to sponsor the connected account itself", () => {
    expect(() =>
      buildSponsoredAccountCreationEnvelope({
        sponsor: SPONSOR.publicKey(),
        newAccount: SPONSOR.publicKey(),
        sequence: "5",
      })
    ).toThrow(/itself is not allowed/);
  });
});

describe("sponsorAccountCreationWithFreighter", () => {
  it("refuses a missing second signature without signing or submitting", async () => {
    await expect(
      sponsorAccountCreationWithFreighter(
        SPONSOR.publicKey(),
        NEW_ACCOUNT.publicKey(),
        ""
      )
    ).rejects.toThrow(/co-sign/);

    expect(loadAccountMock).not.toHaveBeenCalled();
    expect(signTransactionMock).not.toHaveBeenCalled();
    expect(submitTransactionMock).not.toHaveBeenCalled();
  });

  it("refuses an envelope without the new account's signature", async () => {
    await expect(
      sponsorAccountCreationWithFreighter(
        SPONSOR.publicKey(),
        NEW_ACCOUNT.publicKey(),
        draftXdr()
      )
    ).rejects.toThrow(/missing the new account's signature/);

    expect(signTransactionMock).not.toHaveBeenCalled();
    expect(submitTransactionMock).not.toHaveBeenCalled();
  });

  it("refuses a co-signed envelope for a different transaction", async () => {
    const otherDraft = StellarSdk.TransactionBuilder.fromXDR(
      draftXdr({ newAccount: OTHER_ACCOUNT }),
      StellarSdk.Networks.TESTNET
    );
    otherDraft.sign(NEW_ACCOUNT);

    await expect(
      sponsorAccountCreationWithFreighter(
        SPONSOR.publicKey(),
        NEW_ACCOUNT.publicKey(),
        otherDraft.toXDR()
      )
    ).rejects.toThrow(/does not match this sponsorship transaction/);

    expect(submitTransactionMock).not.toHaveBeenCalled();
  });

  it("submits only once the new account has co-signed", async () => {
    const coSigned = StellarSdk.TransactionBuilder.fromXDR(
      draftXdr(),
      StellarSdk.Networks.TESTNET
    );
    coSigned.sign(NEW_ACCOUNT);
    signTransactionMock.mockResolvedValue({
      signedTxXdr: coSigned.toXDR(),
    });
    submitTransactionMock.mockResolvedValue({
      hash: "a".repeat(64),
      successful: true,
    });

    const result = await sponsorAccountCreationWithFreighter(
      SPONSOR.publicKey(),
      NEW_ACCOUNT.publicKey(),
      coSigned.toXDR()
    );

    expect(signTransactionMock).toHaveBeenCalledTimes(1);
    expect(submitTransactionMock).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      hash: "a".repeat(64),
      newAccount: NEW_ACCOUNT.publicKey(),
      sponsor: SPONSOR.publicKey(),
      confirmed: true,
    });
  });
});

const ISSUER = StellarSdk.Keypair.random().publicKey();
const EXTRA_SIGNER = StellarSdk.Keypair.random().publicKey();

function sponsorAccount(balance = "10.0000000", sequence = "5", subentry = 0) {
  const account = new StellarSdk.Account(SPONSOR.publicKey(), sequence);
  account.balances = [
    { asset_type: "native", balance, selling_liabilities: "0", buying_liabilities: "0" },
  ];
  account.subentry_count = subentry;
  return account;
}

function onboardingBundle(overrides = {}) {
  return {
    newAccount: NEW_ACCOUNT.publicKey(),
    startingBalance: "1.5",
    trustlines: [
      { assetCode: "USDC", assetIssuer: ISSUER, limit: "1000" },
      { assetCode: "EURT", assetIssuer: ISSUER, limit: "250.5" },
    ],
    dataEntries: [{ name: "invoice", value: "paid" }],
    signers: [{ key: EXTRA_SIGNER, weight: 2 }],
    ...overrides,
  };
}

describe("account reserve pre-flight", () => {
  it("calculates the locked reserve for account, trustlines, data and signers", () => {
    const bundle = onboardingBundle();
    // account (2) + 2 trustlines + 1 data + 1 signer = 6 base reserves
    expect(onboardingReserveInStroops("5000000", bundle)).toBe(30000000n);
    const summary = onboardingReserveSummary({
      baseReserveInStroops: "5000000",
      ...bundle,
      feeInStroops: "800",
    });
    expect(summary).toMatchObject({
      subentryCount: 4,
      lockedReserveUnits: 6,
      lockedReserveInStroops: "30000000",
      lockedReserveXlm: "3.0000000",
      startingPaymentXlm: "1.5000000",
      feeXlm: "0.0000800",
      totalXlm: "4.5000800",
    });
  });

  it("checks the sponsor balance covers reserve, starting payment and fees", () => {
    const ok = sponsorOnboardingBalance({
      sponsorBalance: "10.0000000",
      sponsorSubentryCount: 0,
      baseReserveInStroops: "5000000",
      lockedReserveInStroops: "30000000",
      startingPayment: "1.5",
      feeInStroops: "800",
    });
    expect(ok.ok).toBe(true);
    expect(ok.requiredXlm).toBe("4.5000800");
    // 10 balance - 1 own minimum = 9 available.
    expect(ok.availableXlm).toBe("9.0000000");

    const short = sponsorOnboardingBalance({
      sponsorBalance: "5.0000000",
      sponsorSubentryCount: 0,
      baseReserveInStroops: "5000000",
      lockedReserveInStroops: "30000000",
      startingPayment: "1.5",
      feeInStroops: "800",
    });
    expect(short.ok).toBe(false);
    expect(short.shortfallXlm).toBe("0.5000800");
    expect(short.message).toMatch(/Insufficient XLM/);
  });
});

describe("buildSponsoredOnboardingEnvelope", () => {
  it("builds one transaction with every bundle operation and correct sources", () => {
    const transaction = buildSponsoredOnboardingEnvelope({
      sponsor: SPONSOR.publicKey(),
      ...onboardingBundle(),
      sequence: "5",
    });

    expect(transaction.operations.map((operation) => operation.type)).toEqual([
      "beginSponsoringFutureReserves",
      "createAccount",
      "payment",
      "changeTrust",
      "changeTrust",
      "manageData",
      "setOptions",
      "endSponsoringFutureReserves",
    ]);
    const [begin, create, payment, trustA, trustB, data, signer, end] =
      transaction.operations;
    expect(begin.source).toBe(SPONSOR.publicKey());
    expect(begin.sponsoredId).toBe(NEW_ACCOUNT.publicKey());
    expect(create.source).toBe(SPONSOR.publicKey());
    expect(create.destination).toBe(NEW_ACCOUNT.publicKey());
    expect(Number(create.startingBalance)).toBe(0);
    expect(payment.source).toBe(SPONSOR.publicKey());
    expect(payment.destination).toBe(NEW_ACCOUNT.publicKey());
    expect(Number(payment.amount)).toBe(1.5);
    expect(trustA.source).toBe(NEW_ACCOUNT.publicKey());
    expect(trustA.line.getCode()).toBe("USDC");
    expect(trustA.line.getIssuer()).toBe(ISSUER);
    expect(trustA.limit).toBe("1000.0000000");
    expect(trustB.source).toBe(NEW_ACCOUNT.publicKey());
    expect(trustB.limit).toBe("250.5000000");
    expect(data.source).toBe(NEW_ACCOUNT.publicKey());
    expect(data.name).toBe("invoice");
    expect(Buffer.from(data.value).toString("utf8")).toBe("paid");
    expect(signer.source).toBe(NEW_ACCOUNT.publicKey());
    expect(signer.signer.ed25519PublicKey).toBe(EXTRA_SIGNER);
    expect(signer.signer.weight).toBe(2);
    expect(end.source).toBe(NEW_ACCOUNT.publicKey());
    expect(transaction.source).toBe(SPONSOR.publicKey());
    expect(transaction.signatures).toHaveLength(0);
  });

  it("omits the starting payment and extras when they are not requested", () => {
    const transaction = buildSponsoredOnboardingEnvelope({
      sponsor: SPONSOR.publicKey(),
      newAccount: NEW_ACCOUNT.publicKey(),
      sequence: "5",
    });
    expect(transaction.operations.map((operation) => operation.type)).toEqual([
      "beginSponsoringFutureReserves",
      "createAccount",
      "endSponsoringFutureReserves",
    ]);
  });

  it("refuses a bundle whose operations exceed one transaction", () => {
    const trustlines = Array.from({ length: 98 }, (_, index) => ({
      assetCode: `A${index}`.slice(0, 12),
      assetIssuer: ISSUER,
      limit: "1000",
    }));
    expect(() =>
      buildSponsoredOnboardingEnvelope({
        sponsor: SPONSOR.publicKey(),
        newAccount: NEW_ACCOUNT.publicKey(),
        sequence: "5",
        trustlines,
      })
    ).toThrow(/at most 100 operations/);
  });
});

describe("sponsored onboarding draft, signatures and sequence guard", () => {
  beforeEach(() => {
    signTransactionMock.mockImplementation(async (xdr) => ({ signedTxXdr: xdr }));
    submitTransactionMock.mockResolvedValue({
      hash: "b".repeat(64),
      successful: true,
    });
  });

  it("derives the required signers and refuses an underfunded sponsor before signing", async () => {
    expect(
      requiredSignersForOnboarding({
        sponsor: SPONSOR.publicKey(),
        newAccount: NEW_ACCOUNT.publicKey(),
      })
    ).toEqual([SPONSOR.publicKey(), NEW_ACCOUNT.publicKey()]);

    loadAccountMock.mockResolvedValue(sponsorAccount("4.0000000", "5"));
    await expect(
      createSponsoredOnboardingDraft(
        SPONSOR.publicKey(),
        onboardingBundle()
      )
    ).rejects.toThrow(/Insufficient XLM/);
    expect(signTransactionMock).not.toHaveBeenCalled();
    expect(submitTransactionMock).not.toHaveBeenCalled();
  });

  it("creates a draft with reserve totals, required signers and no collected signatures", async () => {
    loadAccountMock.mockResolvedValue(sponsorAccount("10.0000000", "5"));
    const draft = await createSponsoredOnboardingDraft(
      SPONSOR.publicKey(),
      onboardingBundle()
    );

    expect(draft).toMatchObject({
      sponsor: SPONSOR.publicKey(),
      newAccount: NEW_ACCOUNT.publicKey(),
      sequence: "5",
      sponsorSequence: "5",
      requiredSigners: [SPONSOR.publicKey(), NEW_ACCOUNT.publicKey()],
      collectedSigners: [],
      missingSigners: [SPONSOR.publicKey(), NEW_ACCOUNT.publicKey()],
      operationCount: 8,
    });
    expect(draft.reserve.lockedReserveXlm).toBe("3.0000000");
    expect(draft.reserve.totalXlm).toBe("4.5000800");
    expect(draft.preflight.ok).toBe(true);
    expect(draft.xdr).toBeTruthy();
    expect(draft.hash).toHaveLength(64);
  });

  it("tracks a pasted signature and refuses a hash mismatch or invalid signature", async () => {
    loadAccountMock.mockResolvedValue(sponsorAccount("10.0000000", "5"));
    const bundle = onboardingBundle();
    const draft = await createSponsoredOnboardingDraft(SPONSOR.publicKey(), bundle);
    const signedByNew = StellarSdk.TransactionBuilder.fromXDR(
      draft.xdr,
      StellarSdk.Networks.TESTNET
    );
    signedByNew.sign(NEW_ACCOUNT);

    const collected = collectSponsoredOnboardingSignature(
      draft,
      signedByNew.toXDR()
    );
    expect(collected.collectedSigners).toEqual([NEW_ACCOUNT.publicKey()]);
    expect(collected.missingSigners).toEqual([SPONSOR.publicKey()]);
    const inspection = inspectSponsoredOnboardingSignatures(
      collected,
      collected.xdr
    );
    expect(inspection.valid).toBe(false);
    expect(inspection.missingSigners).toEqual([SPONSOR.publicKey()]);

    const otherDraft = buildSponsoredOnboardingEnvelope({
      sponsor: SPONSOR.publicKey(),
      ...bundle,
      sequence: "6",
    });
    otherDraft.sign(NEW_ACCOUNT);
    expect(() =>
      collectSponsoredOnboardingSignature(draft, otherDraft.toXDR())
    ).toThrow(/does not match this sponsorship transaction/);

    const unknownSigned = StellarSdk.TransactionBuilder.fromXDR(
      draft.xdr,
      StellarSdk.Networks.TESTNET
    );
    unknownSigned.sign(OTHER_ACCOUNT);
    expect(() =>
      collectSponsoredOnboardingSignature(draft, unknownSigned.toXDR())
    ).toThrow(/required sponsorship signature/);
    expect(verifyTransactionSignature(unknownSigned, NEW_ACCOUNT.publicKey())).toBe(
      false
    );
  });

  it("co-signs in the wallet with the new account and then the sponsor", async () => {
    loadAccountMock.mockResolvedValue(sponsorAccount("10.0000000", "5"));
    const draft = await createSponsoredOnboardingDraft(
      SPONSOR.publicKey(),
      onboardingBundle()
    );

    const afterNew = await coSignSponsoredOnboardingDraft(
      draft,
      NEW_ACCOUNT.publicKey()
    );
    expect(afterNew.collectedSigners).toEqual([NEW_ACCOUNT.publicKey()]);
    expect(afterNew.missingSigners).toEqual([SPONSOR.publicKey()]);

    const afterSponsor = await coSignSponsoredOnboardingDraft(
      afterNew,
      SPONSOR.publicKey()
    );
    expect(afterSponsor.collectedSigners).toEqual([
      SPONSOR.publicKey(),
      NEW_ACCOUNT.publicKey(),
    ]);
    expect(afterSponsor.missingSigners).toEqual([]);
    const signedTransaction = StellarSdk.TransactionBuilder.fromXDR(
      afterSponsor.xdr,
      StellarSdk.Networks.TESTNET
    );
    expect(verifyTransactionSignature(signedTransaction, SPONSOR.publicKey())).toBe(
      true
    );
    expect(
      verifyTransactionSignature(signedTransaction, NEW_ACCOUNT.publicKey())
    ).toBe(true);
  });

  it("refuses submission until both signatures verify and submits once they do", async () => {
    loadAccountMock.mockResolvedValue(sponsorAccount("10.0000000", "5"));
    const draft = await createSponsoredOnboardingDraft(
      SPONSOR.publicKey(),
      onboardingBundle()
    );

    await expect(submitSponsoredOnboardingDraft(draft)).rejects.toThrow(
      /missing the new account's signature/
    );
    expect(signTransactionMock).not.toHaveBeenCalled();
    expect(submitTransactionMock).not.toHaveBeenCalled();

    const signedByNew = StellarSdk.TransactionBuilder.fromXDR(
      draft.xdr,
      StellarSdk.Networks.TESTNET
    );
    signedByNew.sign(NEW_ACCOUNT);
    const result = await submitSponsoredOnboardingDraft(draft, {
      signedXdr: signedByNew.toXDR(),
    });
    expect(result).toMatchObject({
      hash: "b".repeat(64),
      sponsor: SPONSOR.publicKey(),
      newAccount: NEW_ACCOUNT.publicKey(),
      confirmed: true,
      collectedSigners: [SPONSOR.publicKey(), NEW_ACCOUNT.publicKey()],
    });
    expect(signTransactionMock).toHaveBeenCalledTimes(1);
    expect(submitTransactionMock).toHaveBeenCalledTimes(1);
    const submitted = submitTransactionMock.mock.calls[0][0];
    expect(verifyTransactionSignature(submitted, SPONSOR.publicKey())).toBe(true);
    expect(verifyTransactionSignature(submitted, NEW_ACCOUNT.publicKey())).toBe(
      true
    );
  });

  it("invalidates collected signatures and refuses submission when the sponsor sequence changes", async () => {
    loadAccountMock
      .mockResolvedValueOnce(sponsorAccount("10.0000000", "5"))
      .mockResolvedValue(sponsorAccount("10.0000000", "6"));
    const draft = await createSponsoredOnboardingDraft(
      SPONSOR.publicKey(),
      onboardingBundle()
    );
    const signedByNew = StellarSdk.TransactionBuilder.fromXDR(
      draft.xdr,
      StellarSdk.Networks.TESTNET
    );
    signedByNew.sign(NEW_ACCOUNT);
    const collected = collectSponsoredOnboardingSignature(
      draft,
      signedByNew.toXDR()
    );

    await expect(
      submitSponsoredOnboardingDraft(collected, { signedXdr: collected.xdr })
    ).rejects.toMatchObject({
      code: SPONSOR_SEQUENCE_CHANGED_CODE,
      invalidatedSignatures: true,
      expectedSequence: "5",
      currentSequence: "6",
    });
    expect(signTransactionMock).not.toHaveBeenCalled();
    expect(submitTransactionMock).not.toHaveBeenCalled();
  });
});
