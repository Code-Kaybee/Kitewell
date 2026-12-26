import { beforeEach, describe, expect, it, vi } from "vitest";

const { loadAccountMock, submitTransactionMock, signTransactionMock, claimableCallMock } =
  vi.hoisted(() => ({
    loadAccountMock: vi.fn(),
    submitTransactionMock: vi.fn(),
    signTransactionMock: vi.fn(),
    claimableCallMock: vi.fn(),
  }));

const freighterApi = {
  isConnected: vi.fn(),
  setAllowed: vi.fn(),
  getAddress: vi.fn(),
  getNetwork: vi.fn().mockResolvedValue({
    network: "TESTNET",
    networkPassphrase: "Test SDF Network ; September 2015",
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
          claimableBalances: () => ({
            forSponsor: () => ({
              limit: () => ({ call: claimableCallMock }),
            }),
            claimant: () => ({
              limit: () => ({
                order: () => ({ call: claimableCallMock }),
                call: claimableCallMock,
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
  createClaimableBalanceWithFreighter,
  claimClaimableBalanceWithFreighter,
  buildClaimPredicate,
  createEscrowsWithFreighter,
  claimWithOptionalTrustlineWithFreighter,
} = await import("./freighter");
const { getClaimableBalances } = await import("./stellar");

const SOURCE = StellarSdk.Keypair.random().publicKey();
const CLAIMANT = StellarSdk.Keypair.random().publicKey();
const ISSUER = StellarSdk.Keypair.random().publicKey();

beforeEach(() => {
  vi.clearAllMocks();
  loadAccountMock.mockResolvedValue(new StellarSdk.Account(SOURCE, "7"));
  submitTransactionMock.mockResolvedValue({
    hash: "claimablehash",
    ledger: 123,
  });
  signTransactionMock.mockImplementation(async (xdr) => ({ signedTxXdr: xdr }));
  claimableCallMock.mockResolvedValue({
    records: [
      {
        id: "0".repeat(72),
        amount: "5.0000000",
        asset: "",
        sponsor: SOURCE,
        claimants: [],
      },
    ],
  });
});

describe("claimable balance operations", () => {
  it("builds a native create claimable balance operation", async () => {
    await createClaimableBalanceWithFreighter({
      publicKey: SOURCE,
      claimant: CLAIMANT,
      amount: "5",
      asset: { isNative: true },
    });

    const tx = submitTransactionMock.mock.calls[0][0];
    expect(tx.operations).toHaveLength(1);
    expect(tx.operations[0].type).toBe("createClaimableBalance");
    expect(tx.operations[0].asset.isNative()).toBe(true);
    expect(tx.operations[0].amount).toBe("5.0000000");
    expect(tx.operations[0].claimants).toHaveLength(1);
    expect(tx.operations[0].claimants[0].destination).toBe(CLAIMANT);
  });

  it("builds a credit asset create operation and predicate", async () => {
    await createClaimableBalanceWithFreighter({
      publicKey: SOURCE,
      claimant: CLAIMANT,
      amount: "2.25",
      asset: { isNative: false, code: "USDC", issuer: ISSUER },
      predicateMode: "notAfter",
      ledgerTime: "1900000000",
    });

    const op = submitTransactionMock.mock.calls[0][0].operations[0];
    expect(op.asset.isNative()).toBe(false);
    expect(op.asset.getCode()).toBe("USDC");
    expect(op.asset.getIssuer()).toBe(ISSUER);
    expect(op.amount).toBe("2.2500000");
  });

  it("builds not-before and not-after predicates", () => {
    const notBefore = buildClaimPredicate("notBefore", "1900000000");
    expect(notBefore.switch().name).toBe("claimPredicateNot");

    const notAfter = buildClaimPredicate("notAfter", "1900000000");
    expect(notAfter.switch().name).toBe("claimPredicateBeforeAbsoluteTime");
  });

  it("refuses a credit asset the caller does not hold before Freighter", async () => {
    await expect(
      createClaimableBalanceWithFreighter({
        publicKey: SOURCE,
        claimant: CLAIMANT,
        amount: "1",
        asset: null,
      })
    ).rejects.toThrow("Choose an asset");

    expect(signTransactionMock).not.toHaveBeenCalled();
    expect(submitTransactionMock).not.toHaveBeenCalled();
  });

  it("builds a claim operation with the balance id", async () => {
    const balanceId = `00000000${"ab".repeat(32)}`;
    await claimClaimableBalanceWithFreighter(SOURCE, balanceId);

    const op = submitTransactionMock.mock.calls[0][0].operations[0];
    expect(op.type).toBe("claimClaimableBalance");
    expect(op.balanceId).toBe(balanceId);
  });

  it("lists balances claimable by the connected account", async () => {
    await expect(getClaimableBalances(SOURCE)).resolves.toEqual([
      expect.objectContaining({
        id: "0".repeat(72),
        code: "XLM",
        amount: "5.0000000",
      }),
    ]);
  });
});

describe("multi-claimant creation (#776)", () => {
  it("creates with several claimants and nested predicates", async () => {
    const other = StellarSdk.Keypair.random().publicKey();
    await createClaimableBalanceWithFreighter({
      publicKey: SOURCE,
      amount: "5",
      asset: { isNative: true },
      claimants: [
        {
          destination: CLAIMANT,
          predicate: {
            type: "and",
            children: [
              { type: "not", child: { type: "absBefore", time: "1800000000" } },
              { type: "absBefore", time: "1900000000" },
            ],
          },
        },
        {
          destination: other,
          predicate: { type: "not", child: { type: "relBefore", seconds: "3600" } },
        },
        { destination: SOURCE, predicate: { type: "unconditional" } },
      ],
    });
    const op = submitTransactionMock.mock.calls[0][0].operations[0];
    expect(op.claimants).toHaveLength(3);
    expect(op.claimants[0].destination).toBe(CLAIMANT);
    expect(op.claimants[2].destination).toBe(SOURCE);
  });

  it("rejects duplicates and more than the protocol maximum", async () => {
    await expect(
      createClaimableBalanceWithFreighter({
        publicKey: SOURCE,
        amount: "5",
        asset: { isNative: true },
        claimants: [
          { destination: CLAIMANT, predicate: { type: "unconditional" } },
          { destination: CLAIMANT, predicate: { type: "unconditional" } },
        ],
      })
    ).rejects.toThrow(/Duplicate claimant/);

    const many = Array.from({ length: 11 }, () => ({
      destination: StellarSdk.Keypair.random().publicKey(),
      predicate: { type: "unconditional" },
    }));
    await expect(
      createClaimableBalanceWithFreighter({
        publicKey: SOURCE,
        amount: "5",
        asset: { isNative: true },
        claimants: many,
      })
    ).rejects.toThrow(/at most 10 claimants/);
    expect(signTransactionMock).not.toHaveBeenCalled();
  });
});

describe("escrow transactions (#777)", () => {
  it("creates several escrows in one transaction with derived ids", async () => {
    const recipient = StellarSdk.Keypair.random().publicKey();
    const { balanceIds } = await createEscrowsWithFreighter({
      publicKey: SOURCE,
      escrows: [
        { recipient, amount: "5", asset: { isNative: true }, deadlineSec: "1900000000" },
        { recipient, amount: "2", asset: { isNative: true }, deadlineSec: "1900000000" },
      ],
    });
    const tx = submitTransactionMock.mock.calls[0][0];
    expect(tx.operations).toHaveLength(2);
    expect(tx.operations[0].claimants).toHaveLength(2);
    expect(balanceIds).toHaveLength(2);
    expect(balanceIds[0]).toBe(tx.getClaimableBalanceId(0));
    expect(balanceIds[1]).toBe(tx.getClaimableBalanceId(1));
  });

  it("adds the missing trustline in the same transaction as the claim", async () => {
    const balanceId = `00000000${"cd".repeat(32)}`;
    await claimWithOptionalTrustlineWithFreighter(SOURCE, balanceId, {
      isNative: false,
      code: "USDC",
      issuer: ISSUER,
    });
    const tx = submitTransactionMock.mock.calls[0][0];
    expect(tx.operations.map((op) => op.type)).toEqual([
      "changeTrust",
      "claimClaimableBalance",
    ]);
  });
});
