import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Each migrated classic flow must apply a non-default selected fee.
 * Horizon and Freighter are stubbed; the real SDK builds the envelopes.
 */

const {
  loadAccountMock,
  submitTransactionMock,
  signTransactionMock,
  ledgerCallMock,
  offerCallMock,
  offersCallMock,
} = vi.hoisted(() => ({
  loadAccountMock: vi.fn(),
  submitTransactionMock: vi.fn(),
  signTransactionMock: vi.fn(),
  ledgerCallMock: vi.fn(),
  offerCallMock: vi.fn(),
  offersCallMock: vi.fn(),
}));

vi.mock("@stellar/freighter-api", () => ({
  isConnected: vi.fn(),
  setAllowed: vi.fn(),
  getAddress: vi.fn(),
  getNetworkDetails: vi.fn(),
  getNetwork: vi.fn(async () => ({
    network: "TESTNET",
    networkPassphrase: "Test SDF Network ; September 2015",
  })),
  signTransaction: signTransactionMock,
  signAuthEntry: vi.fn(),
}));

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
              limit: () => ({ call: ledgerCallMock }),
            }),
          }),
          offers: () => ({
            forSeller: () => ({
              limit: () => ({
                order: () => ({ call: offersCallMock }),
              }),
            }),
            offer: () => ({ call: offerCallMock }),
          }),
        };
      }),
    },
  };
});

vi.mock("./api", () => ({
  fetchAccountViaApi: vi.fn(async () => {
    throw new Error("api offline");
  }),
  fetchPaymentsViaApi: vi.fn(),
}));

const StellarSdk = await import("@stellar/stellar-sdk");
const freighter = await import("./freighter");
const { endSponsorshipWithFreighter } = await import("./sponsorshipRevoke");
const { submitMultisigEnvelope } = await import("./multisigEnvelope");
const { saveFeeSetting } = await import("./feeSetting");
const { setActiveNetwork } = await import("./network");
const { resetSequenceCoordinator } = await import("./sequenceCoordinator");
const { createInflightStore, setInflightStore } = await import("./inflightStore");
const { isStuckTransaction, STUCK_TRANSACTION_WAIT_MS } = await import("./feeBumpPricing");
const { mapTransactionFee } = await import("./historyFee");

const SOURCE = StellarSdk.Keypair.random();
const DESTINATION = StellarSdk.Keypair.random();
const ISSUER = StellarSdk.Keypair.random();
const HOLDER = StellarSdk.Keypair.random();
const SPONSORED = StellarSdk.Keypair.random();
const NEW_ACCOUNT = StellarSdk.Keypair.random();
const SELECTED_FEE = "250";
const PASSPHRASE = "Test SDF Network ; September 2015";

const keypairs = new Map(
  [SOURCE, DESTINATION, ISSUER, HOLDER, SPONSORED, NEW_ACCOUNT].map((kp) => [
    kp.publicKey(),
    kp,
  ])
);

function memoryStorage() {
  const data = new Map();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
  };
}

function accountFor(publicKey, { credit = false } = {}) {
  const account = new StellarSdk.Account(publicKey, "7");
  account.balances = [{ asset_type: "native", balance: "10000.0000000" }];
  account.subentry_count = 0;
  account.signers = [
    { key: publicKey, weight: 1, type: "ed25519_public_key" },
  ];
  account.thresholds = { low_threshold: 1, med_threshold: 1, high_threshold: 1 };
  if (credit) {
    account.balances.push({
      asset_type: "credit_alphanum4",
      asset_code: "USDC",
      asset_issuer: ISSUER.publicKey(),
      balance: "100.0000000",
      limit: "1000.0000000",
    });
    account.subentry_count = 1;
  }
  return account;
}

function lastSubmitted() {
  const calls = submitTransactionMock.mock.calls;
  return calls[calls.length - 1][0];
}

function expectSelectedFee(transaction, operationCount = transaction.operations.length) {
  expect(Number(transaction.fee)).toBe(Number(SELECTED_FEE) * operationCount);
}

beforeEach(() => {
  setActiveNetwork("TESTNET");
  resetSequenceCoordinator();
  vi.stubGlobal("localStorage", memoryStorage());
  setInflightStore(createInflightStore({ storage: globalThis.localStorage }));
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({}) })));
  saveFeeSetting({ source: "custom", stroops: SELECTED_FEE });
  vi.clearAllMocks();
  loadAccountMock.mockImplementation(async (publicKey) => {
    if (publicKey === NEW_ACCOUNT.publicKey()) {
      const error = new Error("not found");
      error.response = { status: 404 };
      throw error;
    }
    return accountFor(publicKey, { credit: publicKey === HOLDER.publicKey() });
  });
  submitTransactionMock.mockImplementation(async (transaction) => ({
    hash: transaction.hash().toString("hex"),
  }));
  signTransactionMock.mockImplementation(async (xdr, options = {}) => {
    const transaction = StellarSdk.TransactionBuilder.fromXDR(xdr, PASSPHRASE);
    const keypair = keypairs.get(options.address);
    if (keypair) transaction.sign(keypair);
    return { signedTxXdr: transaction.toXDR() };
  });
  ledgerCallMock.mockResolvedValue({
    records: [{ base_reserve_in_stroops: "5000000" }],
  });
  offersCallMock.mockResolvedValue({ records: [] });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("migrated classic flows honour the selected fee", () => {
  const flows = [
    [
      "createClaimableBalanceWithFreighter",
      () =>
        freighter.createClaimableBalanceWithFreighter({
          publicKey: SOURCE.publicKey(),
          claimant: DESTINATION.publicKey(),
          amount: "1",
          asset: { isNative: true },
        }),
    ],
    [
      "claimClaimableBalanceWithFreighter",
      () =>
        freighter.claimClaimableBalanceWithFreighter(
          SOURCE.publicKey(),
          "0".repeat(72)
        ),
    ],
    [
      "clawbackClaimableBalanceWithFreighter",
      () =>
        freighter.clawbackClaimableBalanceWithFreighter(
          SOURCE.publicKey(),
          "0".repeat(72)
        ),
    ],
    [
      "submitComposedOperations",
      () =>
        freighter.submitComposedOperations(SOURCE.publicKey(), [
          {
            type: "payment",
            destination: DESTINATION.publicKey(),
            amount: "1",
            asset: { isNative: true },
          },
        ]),
    ],
    [
      "createAccountWithFreighter",
      () =>
        freighter.createAccountWithFreighter(
          SOURCE.publicKey(),
          NEW_ACCOUNT.publicKey(),
          "2"
        ),
    ],
    [
      "sendPaymentWithFreighter",
      () =>
        freighter.sendPaymentWithFreighter(
          SOURCE.publicKey(),
          DESTINATION.publicKey(),
          "1"
        ),
    ],
    [
      "pathPaymentWithFreighter",
      () =>
        freighter.pathPaymentWithFreighter({
          publicKey: SOURCE.publicKey(),
          destination: DESTINATION.publicKey(),
          mode: "strictSend",
          sendAsset: { isNative: true },
          destAsset: { isNative: true },
          amount: "1",
          destMin: "0.5",
        }),
    ],
    [
      "changeOfferPriceWithFreighter",
      async () => {
        const offer = {
          id: "12345",
          seller: SOURCE.publicKey(),
          selling: {
            asset_type: "credit_alphanum4",
            asset_code: "USD",
            asset_issuer: ISSUER.publicKey(),
          },
          buying: { asset_type: "native" },
          amount: "3.5000000",
          price: "2.0000000",
        };
        offerCallMock.mockResolvedValue(offer);
        return freighter.changeOfferPriceWithFreighter(
          SOURCE.publicKey(),
          offer,
          "2.25"
        );
      },
    ],
    [
      "changeTrustWithFreighter",
      () =>
        freighter.changeTrustWithFreighter(
          SOURCE.publicKey(),
          "USDC",
          ISSUER.publicKey(),
          "100"
        ),
    ],
    [
      "revokeTrustlineSponsorshipWithFreighter",
      () =>
        freighter.revokeTrustlineSponsorshipWithFreighter(
          SOURCE.publicKey(),
          "USDC",
          ISSUER.publicKey()
        ),
    ],
    [
      "manageDataWithFreighter",
      () => freighter.manageDataWithFreighter(SOURCE.publicKey(), "invoice", "42"),
    ],
    [
      "mergeAccountWithFreighter",
      () =>
        freighter.mergeAccountWithFreighter(
          SOURCE.publicKey(),
          DESTINATION.publicKey(),
          DESTINATION.publicKey()
        ),
    ],
    [
      "setAccountOptionsWithFreighter",
      () =>
        freighter.setAccountOptionsWithFreighter(SOURCE.publicKey(), {
          homeDomain: "example.com",
        }),
    ],
    [
      "clawbackWithFreighter",
      () =>
        freighter.clawbackWithFreighter(
          ISSUER.publicKey(),
          HOLDER.publicKey(),
          "USDC",
          ISSUER.publicKey(),
          "10"
        ),
    ],
    [
      "sponsorTrustlineWithFreighter",
      () =>
        freighter.sponsorTrustlineWithFreighter({
          publicKey: SOURCE.publicKey(),
          sponsoredAccount: SPONSORED.publicKey(),
          assetCode: "USDC",
          assetIssuer: ISSUER.publicKey(),
          limit: "100",
        }),
      3,
    ],
    [
      "allowTrustWithFreighter",
      () =>
        freighter.allowTrustWithFreighter(ISSUER.publicKey(), {
          holder: HOLDER.publicKey(),
          assetCode: "USDC",
          assetIssuer: ISSUER.publicKey(),
          authorize: true,
        }),
    ],
  ];

  it.each(flows)("%s uses the selected fee", async (_name, run, operationCount) => {
    await run();
    expectSelectedFee(lastSubmitted(), operationCount);
  });

  it("buildUnsignedEnvelope uses the selected fee", async () => {
    const xdr = await freighter.buildUnsignedEnvelope(SOURCE.publicKey(), [
      StellarSdk.Operation.payment({
        destination: DESTINATION.publicKey(),
        asset: StellarSdk.Asset.native(),
        amount: "1",
      }),
    ]);
    const transaction = StellarSdk.TransactionBuilder.fromXDR(xdr, PASSPHRASE);
    expectSelectedFee(transaction);
  });

  it("preparePaymentWithFreighter uses the selected fee", async () => {
    const prepared = await freighter.preparePaymentWithFreighter(
      SOURCE.publicKey(),
      DESTINATION.publicKey(),
      "1"
    );
    expectSelectedFee(prepared.transaction);
  });

  it("buildSponsoredAccountCreationEnvelope uses the selected fee", () => {
    const transaction = freighter.buildSponsoredAccountCreationEnvelope({
      sponsor: SOURCE.publicKey(),
      newAccount: NEW_ACCOUNT.publicKey(),
      sequence: "7",
    });
    expectSelectedFee(transaction, 3);
  });

  it("submitEnvelopeWithFreighter submits an envelope built with the selected fee", async () => {
    const xdr = await freighter.buildPaymentEnvelope(
      SOURCE.publicKey(),
      DESTINATION.publicKey(),
      "1"
    );
    await freighter.submitEnvelopeWithFreighter(xdr, SOURCE.publicKey());
    expectSelectedFee(lastSubmitted());
  });

  it("confirmPaymentWithFreighter submits the prepared selected fee", async () => {
    const prepared = await freighter.preparePaymentWithFreighter(
      SOURCE.publicKey(),
      DESTINATION.publicKey(),
      "1"
    );
    await freighter.confirmPaymentWithFreighter(prepared, SOURCE.publicKey());
    expectSelectedFee(lastSubmitted());
  });

  it("sponsorAccountCreationWithFreighter submits the selected fee", async () => {
    const draft = freighter.buildSponsoredAccountCreationEnvelope({
      sponsor: SOURCE.publicKey(),
      newAccount: NEW_ACCOUNT.publicKey(),
      sequence: "7",
    });
    draft.sign(NEW_ACCOUNT);
    await freighter.sponsorAccountCreationWithFreighter(
      SOURCE.publicKey(),
      NEW_ACCOUNT.publicKey(),
      draft.toXDR()
    );
    expectSelectedFee(lastSubmitted(), 3);
  });

  it("feeBumpInnerEnvelopeWithFreighter applies the fee on the outer transaction", async () => {
    const inner = await freighter.buildUnsignedEnvelope(SOURCE.publicKey(), [
      StellarSdk.Operation.payment({
        destination: DESTINATION.publicKey(),
        asset: StellarSdk.Asset.native(),
        amount: "1",
      }),
    ]);
    const signedInner = StellarSdk.TransactionBuilder.fromXDR(inner, PASSPHRASE);
    signedInner.sign(SOURCE);
    await freighter.feeBumpInnerEnvelopeWithFreighter(
      SOURCE.publicKey(),
      signedInner.toXDR(),
      SELECTED_FEE
    );
    expectSelectedFee(lastSubmitted(), 2);
  });

  it("detects a stuck submission, speeds it up, and links its inner and outer hashes", async () => {
    const createdAt = Date.now() - STUCK_TRANSACTION_WAIT_MS - 1;
    const store = createInflightStore({
      storage: globalThis.localStorage,
      now: () => createdAt,
    });
    store.setKeepEnvelopes(true);
    setInflightStore(store);

    const xdr = await freighter.buildUnsignedEnvelope(SOURCE.publicKey(), [
      StellarSdk.Operation.payment({
        destination: DESTINATION.publicKey(),
        asset: StellarSdk.Asset.native(),
        amount: "1",
      }),
    ]);
    const inner = StellarSdk.TransactionBuilder.fromXDR(xdr, PASSPHRASE);
    inner.sign(SOURCE);
    const innerHash = Buffer.from(inner.hash()).toString("hex");
    store.recordBeforeSend({
      hash: innerHash,
      networkPassphrase: PASSPHRASE,
      networkId: "TESTNET",
      sourceAccount: SOURCE.publicKey(),
      label: "payment",
      operationKinds: ["payment"],
      envelopeXdr: inner.toXDR(),
    });
    const tracked = store.visible({
      sourceAccount: SOURCE.publicKey(),
      networkPassphrase: PASSPHRASE,
    })[0];

    expect(isStuckTransaction(tracked, createdAt + STUCK_TRANSACTION_WAIT_MS)).toBe(true);
    const result = await freighter.speedUpTransactionWithFreighter(
      SOURCE.publicKey(),
      tracked.envelopeXdr,
      { p99: "400" }
    );

    expect(result).toMatchObject({
      innerHash,
      outerHash: result.hash,
      feePerOperation: "400",
    });
    expect(lastSubmitted()).toBeInstanceOf(StellarSdk.FeeBumpTransaction);
    expect(lastSubmitted().fee).toBe("800");
    expect(
      store.visible({
        sourceAccount: SOURCE.publicKey(),
        networkPassphrase: PASSPHRASE,
      }).find((record) => record.hash === innerHash).linkedOuterHash
    ).toBe(result.outerHash);
    expect(
      mapTransactionFee({
        hash: result.outerHash,
        fee_charged: "800",
        operation_count: 1,
        fee_bump_transaction: { hash: result.outerHash },
        inner_transaction: { hash: result.innerHash },
      })
    ).toMatchObject({ outer_hash: result.outerHash, inner_hash: innerHash });

    const firstBump = store.listAll().find((record) => record.hash === result.outerHash);
    const secondResult = await freighter.speedUpTransactionWithFreighter(
      SOURCE.publicKey(),
      firstBump.envelopeXdr,
      { p99: "400" }
    );
    expect(secondResult.feePerOperation).toBe("401");
    expect(lastSubmitted().fee).toBe("802");
  });

  it("rejects a sub-minimum fee before opening Freighter", async () => {
    const xdr = await freighter.buildUnsignedEnvelope(SOURCE.publicKey(), [
      StellarSdk.Operation.payment({
        destination: DESTINATION.publicKey(),
        asset: StellarSdk.Asset.native(),
        amount: "1",
      }),
    ]);
    const inner = StellarSdk.TransactionBuilder.fromXDR(xdr, PASSPHRASE);
    inner.sign(SOURCE);

    await expect(
      freighter.feeBumpInnerEnvelopeWithFreighter(
        SOURCE.publicKey(),
        inner.toXDR(),
        "249"
      )
    ).rejects.toThrow(/at least 250 stroops/i);
    expect(signTransactionMock).not.toHaveBeenCalled();
  });

  it("reports the inner action as successful when Horizon says it was already applied", async () => {
    const xdr = await freighter.buildUnsignedEnvelope(SOURCE.publicKey(), [
      StellarSdk.Operation.payment({
        destination: DESTINATION.publicKey(),
        asset: StellarSdk.Asset.native(),
        amount: "1",
      }),
    ]);
    const inner = StellarSdk.TransactionBuilder.fromXDR(xdr, PASSPHRASE);
    inner.sign(SOURCE);
    const innerHash = Buffer.from(inner.hash()).toString("hex");
    const error = new Error("The inner transaction has already succeeded.");
    error.response = {
      data: {
        extras: {
          result_codes: {
            transaction: "tx_fee_bump_inner_success",
            operations: [],
          },
        },
      },
    };
    submitTransactionMock.mockRejectedValueOnce(error);

    await expect(
      freighter.feeBumpInnerEnvelopeWithFreighter(
        SOURCE.publicKey(),
        inner.toXDR(),
        "300"
      )
    ).resolves.toMatchObject({ alreadyApplied: true, hash: innerHash });
  });

  it("checks the fee source balance before opening Freighter", async () => {
    const xdr = await freighter.buildUnsignedEnvelope(SOURCE.publicKey(), [
      StellarSdk.Operation.payment({
        destination: DESTINATION.publicKey(),
        asset: StellarSdk.Asset.native(),
        amount: "1",
      }),
    ]);
    const inner = StellarSdk.TransactionBuilder.fromXDR(xdr, PASSPHRASE);
    inner.sign(SOURCE);
    const poorAccount = accountFor(SOURCE.publicKey());
    poorAccount.balances[0].balance = "0.0000001";
    loadAccountMock.mockResolvedValueOnce(poorAccount);

    await expect(
      freighter.feeBumpInnerEnvelopeWithFreighter(
        SOURCE.publicKey(),
        inner.toXDR(),
        "250"
      )
    ).rejects.toThrow(/insufficient XLM balance/i);
    expect(signTransactionMock).not.toHaveBeenCalled();
  });

  it("uses the base fee for a zero-fee inner and permits a cross-source fee payer", async () => {
    const zeroFeeInner = new StellarSdk.TransactionBuilder(
      new StellarSdk.Account(SOURCE.publicKey(), "7"),
      { fee: "0", networkPassphrase: PASSPHRASE }
    )
      .addOperation(
        StellarSdk.Operation.payment({
          destination: DESTINATION.publicKey(),
          asset: StellarSdk.Asset.native(),
          amount: "1",
        })
      )
      .setTimeout(30)
      .build();
    zeroFeeInner.sign(SOURCE);

    const result = await freighter.feeBumpInnerEnvelopeWithFreighter(
      DESTINATION.publicKey(),
      zeroFeeInner.toXDR(),
      "100"
    );

    expect(result.feePerOperation).toBe("100");
    expect(lastSubmitted()).toBeInstanceOf(StellarSdk.FeeBumpTransaction);
    expect(lastSubmitted().fee).toBe("200");
    expect(lastSubmitted().innerTransaction.source).toBe(SOURCE.publicKey());
  });

  it("rejects an expired inner time bound before signing", async () => {
    const inner = new StellarSdk.TransactionBuilder(
      new StellarSdk.Account(SOURCE.publicKey(), "7"),
      { fee: SELECTED_FEE, networkPassphrase: PASSPHRASE }
    )
      .addOperation(
        StellarSdk.Operation.payment({
          destination: DESTINATION.publicKey(),
          asset: StellarSdk.Asset.native(),
          amount: "1",
        })
      )
      .setTimebounds(0, Math.floor(Date.now() / 1000) - 1)
      .build();
    inner.sign(SOURCE);
    loadAccountMock.mockClear();

    await expect(
      freighter.feeBumpInnerEnvelopeWithFreighter(
        SOURCE.publicKey(),
        inner.toXDR(),
        SELECTED_FEE
      )
    ).rejects.toThrow(/time bounds have expired/i);
    expect(signTransactionMock).not.toHaveBeenCalled();
    expect(loadAccountMock).not.toHaveBeenCalled();
  });

  it("endSponsorshipWithFreighter uses the selected fee", async () => {
    const server = {
      loadAccount: vi.fn(async () => accountFor(SOURCE.publicKey())),
      submitTransaction: submitTransactionMock,
    };
    await endSponsorshipWithFreighter(
      SOURCE.publicKey(),
      {
        sponsoredAccount: SPONSORED.publicKey(),
        entryType: "trustline",
        assetCode: "USDC",
        assetIssuer: ISSUER.publicKey(),
      },
      {
        server,
        sign: signTransactionMock,
      }
    );
    expectSelectedFee(lastSubmitted());
  });

  it("submitMultisigEnvelope submits an envelope built with the selected fee", async () => {
    const transaction = StellarSdk.TransactionBuilder.fromXDR(
      await freighter.buildPaymentEnvelope(
        SOURCE.publicKey(),
        DESTINATION.publicKey(),
        "1"
      ),
      PASSPHRASE
    );
    transaction.sign(SOURCE);
    await submitMultisigEnvelope(transaction.toXDR());
    expectSelectedFee(lastSubmitted());
  });
});
