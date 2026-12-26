import { afterEach, describe, expect, it, vi } from "vitest";
import * as StellarSdk from "@stellar/stellar-sdk";
import { installWalletStub, resetWalletAdapter } from "./walletTestUtils";
import {
  NO_RECLAIMABLE_ENTRIES_MESSAGE,
  buildReclaimSponsorshipsTransaction,
  buildRevokeSponsorshipTransaction,
  describeEndSponsorship,
  endSponsorshipWithFreighter,
  hasEndSponsorshipAction,
  identifySponsorshipEntry,
  planAccountSponsorshipReclaim,
  previewAccountSponsorshipReclaim,
  reclaimAccountSponsorshipsWithFreighter,
  revokeSponsorshipOperation,
} from "./sponsorshipRevoke";
import { groupOutgoingSponsorships } from "./outgoingSponsorships";

/**
 * Issue #668: one row of the sponsorship list ends that sponsorship with a
 * single revoke-sponsorship operation, and the confirmation names the
 * sponsored account and the entry.
 */

const SPONSOR_KEYPAIR = StellarSdk.Keypair.random();
const SPONSOR = SPONSOR_KEYPAIR.publicKey();

afterEach(() => resetWalletAdapter());
const SPONSORED = StellarSdk.Keypair.random().publicKey();
const ISSUER = StellarSdk.Keypair.random().publicKey();

/** A fixture trustline sponsorship row, as the list describes one. */
const TRUSTLINE_ROW = {
  sponsoredAccount: SPONSORED,
  entryType: "trustline",
  assetCode: "usdc",
  assetIssuer: ISSUER,
};

describe("identifySponsorshipEntry", () => {
  it("identifies a trustline sponsorship row", () => {
    expect(identifySponsorshipEntry(TRUSTLINE_ROW)).toMatchObject({
      entryType: "trustline",
      sponsoredAccount: SPONSORED,
      assetCode: "USDC",
      assetIssuer: ISSUER,
    });
  });

  it("refuses rows whose entry cannot be identified", () => {
    expect(identifySponsorshipEntry()).toBeNull();
    expect(
      identifySponsorshipEntry({ ...TRUSTLINE_ROW, sponsoredAccount: "G-not-a-key" })
    ).toBeNull();
    expect(identifySponsorshipEntry({ ...TRUSTLINE_ROW, entryType: "offer" })).toBeNull();
    expect(identifySponsorshipEntry({ ...TRUSTLINE_ROW, assetCode: "" })).toBeNull();
    expect(identifySponsorshipEntry({ ...TRUSTLINE_ROW, assetIssuer: "unknown" })).toBeNull();

    expect(hasEndSponsorshipAction(TRUSTLINE_ROW)).toBe(true);
    expect(hasEndSponsorshipAction({ ...TRUSTLINE_ROW, entryType: "offer" })).toBe(false);
  });
});

describe("describeEndSponsorship", () => {
  it("names the sponsored account and the entry in the confirmation", () => {
    const confirmation = describeEndSponsorship(TRUSTLINE_ROW);

    expect(confirmation.sponsoredAccount).toBe(SPONSORED);
    expect(confirmation.entryLabel).toBe(`USDC:${ISSUER} trustline`);
    expect(confirmation.message).toContain(SPONSORED);
    expect(confirmation.message).toContain(`USDC:${ISSUER}`);
    expect(confirmation.message).toContain("one revoke-sponsorship operation");
  });

  it("has no confirmation for an unidentifiable row", () => {
    expect(describeEndSponsorship({ entryType: "offer" })).toBeNull();
  });
});

describe("buildRevokeSponsorshipTransaction", () => {
  it("builds exactly one revoke operation for a fixture trustline sponsorship", () => {
    const transaction = buildRevokeSponsorshipTransaction({
      sponsor: SPONSOR,
      row: TRUSTLINE_ROW,
      sequence: "7",
    });

    expect(transaction.operations).toHaveLength(1);
    expect(transaction.source).toBe(SPONSOR);

    const [operation] = transaction.operations;
    expect(operation.type).toBe("revokeTrustlineSponsorship");
    expect(operation.account).toBe(SPONSORED);
    expect(operation.asset).toEqual({ code: "USDC", issuer: ISSUER });
  });

  it("refuses an unidentifiable row instead of guessing an entry", () => {
    expect(() =>
      buildRevokeSponsorshipTransaction({
        sponsor: SPONSOR,
        row: { sponsoredAccount: SPONSORED, entryType: "offer", offerId: "9" },
      })
    ).toThrow(/cannot be identified/);
  });

  it("does not sign while building", () => {
    const transaction = buildRevokeSponsorshipTransaction({
      sponsor: SPONSOR,
      row: TRUSTLINE_ROW,
    });

    expect(transaction.signatures).toHaveLength(0);
  });
});

describe("endSponsorshipWithFreighter", () => {
  function horizonStub() {
    return {
      loadAccount: vi
        .fn()
        .mockResolvedValue(new StellarSdk.Account(SPONSOR, "7")),
      submitTransaction: vi.fn().mockImplementation(async (transaction) => ({
        hash: transaction.hash().toString("hex"),
      })),
    };
  }

  it("signs the revoke transaction and submits it once", async () => {
    const server = horizonStub();
    const sign = vi.fn(async (xdr) => {
      const transaction = StellarSdk.TransactionBuilder.fromXDR(
        xdr,
        StellarSdk.Networks.TESTNET
      );
      transaction.sign(SPONSOR_KEYPAIR);
      return { signedTxXdr: transaction.toXDR() };
    });
    installWalletStub({ signTransaction: sign });

    const result = await endSponsorshipWithFreighter(SPONSOR, TRUSTLINE_ROW, {
      server,
    });

    expect(sign).toHaveBeenCalledTimes(1);
    expect(server.submitTransaction).toHaveBeenCalledTimes(1);
    const submitted = server.submitTransaction.mock.calls[0][0];
    expect(submitted.operations).toHaveLength(1);
    expect(submitted.operations[0].type).toBe("revokeTrustlineSponsorship");
    expect(result).toMatchObject({
      sponsoredAccount: SPONSORED,
      entryLabel: `USDC:${ISSUER}`,
    });
    expect(result.hash).toHaveLength(64);
  });

  it("cancelling in Freighter signs nothing further and submits nothing", async () => {
    const server = horizonStub();
    const sign = vi.fn().mockResolvedValue({ error: { message: "User declined." } });
    installWalletStub({ signTransaction: sign });

    await expect(
      endSponsorshipWithFreighter(SPONSOR, TRUSTLINE_ROW, { server })
    ).rejects.toThrow("User declined.");

    expect(server.submitTransaction).not.toHaveBeenCalled();
  });

  it("refuses an unidentifiable row before loading the account or signing", async () => {
    const server = horizonStub();
    const sign = vi.fn();
    installWalletStub({ signTransaction: sign });

    await expect(
      endSponsorshipWithFreighter(SPONSOR, { entryType: "offer" }, { server })
    ).rejects.toThrow(/cannot be identified/);

    expect(server.loadAccount).not.toHaveBeenCalled();
    expect(sign).not.toHaveBeenCalled();
    expect(server.submitTransaction).not.toHaveBeenCalled();
  });
});

const SIGNER = StellarSdk.Keypair.random().publicKey();
const ACCOUNT_ROW = { sponsoredAccount: SPONSORED, entryType: "account" };
const DATA_ROW = {
  sponsoredAccount: SPONSORED,
  entryType: "data",
  name: "invoice",
};
const SIGNER_ROW = {
  sponsoredAccount: SPONSORED,
  entryType: "signer",
  signerKey: SIGNER,
};

function groupedOperations() {
  return [
    {
      id: "1",
      transaction_hash: "tx-one",
      type: "begin_sponsoring_future_reserves",
      source_account: SPONSOR,
      sponsored_id: SPONSORED,
    },
    {
      id: "2",
      transaction_hash: "tx-one",
      type: "create_account",
      source_account: SPONSOR,
      account: SPONSORED,
      starting_balance: "0.0000000",
    },
    {
      id: "3",
      transaction_hash: "tx-two",
      type: "begin_sponsoring_future_reserves",
      source_account: SPONSOR,
      sponsored_id: SPONSORED,
    },
    {
      id: "4",
      transaction_hash: "tx-two",
      type: "change_trust",
      source_account: SPONSORED,
      trustor: SPONSORED,
      asset_code: "USDC",
      asset_issuer: ISSUER,
      limit: "1000.0000000",
    },
    {
      id: "5",
      transaction_hash: "tx-two",
      type: "manage_data",
      source_account: SPONSORED,
      name: "invoice",
    },
    {
      id: "6",
      transaction_hash: "tx-two",
      type: "set_options",
      source_account: SPONSORED,
      signer_key: SIGNER,
      signer_weight: 1,
    },
    {
      id: "7",
      transaction_hash: "tx-two",
      type: "end_sponsoring_future_reserves",
      source_account: SPONSORED,
    },
  ];
}

describe("grouped outgoing sponsorships and locked reserve totals", () => {
  it("groups every sponsored entry under one account with its locked reserve", () => {
    const groups = groupOutgoingSponsorships(groupedOperations(), SPONSOR);

    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      sponsoredAccount: SPONSORED,
      entryCount: 4,
      // account (2) + trustline (1) + data (1) + signer (1) = 5 base reserves
      lockedReserveUnits: 5,
      lockedReserveInStroops: "25000000",
      lockedReserveXlm: "2.5000000",
      totalLockedReserveInStroops: "25000000",
      totalLockedReserveXlm: "2.5000000",
    });
    expect(groups[0].entries.map((entry) => entry.operationType)).toEqual([
      "create_account",
      "change_trust",
      "manage_data",
      "set_options",
    ]);
  });

  it("keeps separate sponsored accounts in separate groups", () => {
    const second = StellarSdk.Keypair.random().publicKey();
    const operations = [
      ...groupedOperations(),
      {
        id: "8",
        transaction_hash: "tx-three",
        type: "begin_sponsoring_future_reserves",
        source_account: SPONSOR,
        sponsored_id: second,
      },
      {
        id: "9",
        transaction_hash: "tx-three",
        type: "change_trust",
        source_account: second,
        trustor: second,
        asset_code: "EURT",
        asset_issuer: ISSUER,
      },
    ];
    const groups = groupOutgoingSponsorships(operations, SPONSOR, {
      baseReserveInStroops: "5000000",
    });
    expect(groups).toHaveLength(2);
    expect(groups[1]).toMatchObject({
      sponsoredAccount: second,
      entryCount: 1,
      lockedReserveUnits: 1,
      lockedReserveXlm: "0.5000000",
    });
  });
});

describe("identify and revoke account, data and signer sponsorships", () => {
  it("supports account, data and signer entries with their revoke operations", () => {
    expect(identifySponsorshipEntry(ACCOUNT_ROW)).toMatchObject({
      entryType: "account",
      operationType: "create_account",
    });
    expect(identifySponsorshipEntry(DATA_ROW)).toMatchObject({
      entryType: "data",
      name: "invoice",
    });
    expect(identifySponsorshipEntry(SIGNER_ROW)).toMatchObject({
      entryType: "signer",
      signerKey: SIGNER,
    });
    // Operation builders return raw XDR; decode them inside a transaction.
    expect(
      buildRevokeSponsorshipTransaction({ sponsor: SPONSOR, row: ACCOUNT_ROW })
        .operations[0]
    ).toMatchObject({
      type: "revokeAccountSponsorship",
      account: SPONSORED,
    });
    expect(
      buildRevokeSponsorshipTransaction({ sponsor: SPONSOR, row: DATA_ROW })
        .operations[0]
    ).toMatchObject({
      type: "revokeDataSponsorship",
      account: SPONSORED,
      name: "invoice",
    });
    expect(
      buildRevokeSponsorshipTransaction({ sponsor: SPONSOR, row: SIGNER_ROW })
        .operations[0]
    ).toMatchObject({
      type: "revokeSignerSponsorship",
      account: SPONSORED,
    });
    expect(typeof revokeSponsorshipOperation).toBe("function");
  });
});

describe("planAccountSponsorshipReclaim and grouped reclaim transaction", () => {
  it("excludes entries the sponsored account cannot cover with a per-entry reason", () => {
    const plan = planAccountSponsorshipReclaim({
      sponsoredAccount: SPONSORED,
      entries: [ACCOUNT_ROW, TRUSTLINE_ROW, DATA_ROW, SIGNER_ROW],
      // account needs 1.0 XLM, each subentry 0.5 XLM.
      ownerBalance: "2.0000000",
      baseReserveInStroops: "5000000",
    });

    expect(plan.entries.map((entry) => entry.status)).toEqual([
      "reclaimable",
      "reclaimable",
      "reclaimable",
      "excluded",
    ]);
    expect(plan.reclaimable).toHaveLength(3);
    expect(plan.excluded).toHaveLength(1);
    expect(plan.excluded[0]).toMatchObject({
      entryType: "signer",
      signerKey: SIGNER,
      reason: expect.stringMatching(/cannot cover its own reserve/),
    });
    expect(plan.excluded[0].reason).toContain("0.5000000 XLM");
    expect(plan.excluded[0].reason).toContain("0.0000000 XLM is available");
    // Only the reserve actually taken over by reclaimable entries is counted.
    expect(plan.totalReserveXlm).toBe("2.0000000");
  });

  it("builds one transaction with only the reclaimable operations", () => {
    const transaction = buildReclaimSponsorshipsTransaction({
      sponsor: SPONSOR,
      sponsoredAccount: SPONSORED,
      entries: [ACCOUNT_ROW, TRUSTLINE_ROW, DATA_ROW, SIGNER_ROW],
      ownerBalance: "2.0000000",
      baseReserveInStroops: "5000000",
      sequence: "9",
    });

    expect(transaction.operations.map((operation) => operation.type)).toEqual([
      "revokeAccountSponsorship",
      "revokeTrustlineSponsorship",
      "revokeDataSponsorship",
    ]);
    expect(transaction.source).toBe(SPONSOR);
    expect(transaction.signatures).toHaveLength(0);
    expect(transaction.excludedEntries).toHaveLength(1);
    expect(transaction.excludedEntries[0].entryType).toBe("signer");
    expect(transaction.reclaimPlan.reclaimableCount).toBe(3);
  });

  it("accepts grouped entries whose signer label is Other entry", () => {
    const [group] = groupOutgoingSponsorships(groupedOperations(), SPONSOR);
    const plan = planAccountSponsorshipReclaim({
      sponsoredAccount: SPONSORED,
      entries: group.entries,
      ownerBalance: "3.0000000",
      baseReserveInStroops: "5000000",
    });
    expect(plan.entries.map((entry) => entry.entryType)).toEqual([
      "account",
      "trustline",
      "data",
      "signer",
    ]);
    expect(plan.reclaimable).toHaveLength(4);
  });

  it("excludes entries beyond the one-transaction operation limit", () => {
    const entries = Array.from({ length: 102 }, () => ({ ...TRUSTLINE_ROW }));
    const plan = planAccountSponsorshipReclaim({
      sponsoredAccount: SPONSORED,
      entries,
      ownerBalance: "1000.0000000",
      baseReserveInStroops: "5000000",
    });
    expect(plan.reclaimable).toHaveLength(100);
    expect(plan.excluded).toHaveLength(2);
    expect(plan.excluded[0].reason).toMatch(/at most 100 operations/);
  });

  it("refuses to build when no entry is reclaimable", () => {
    expect(() =>
      buildReclaimSponsorshipsTransaction({
        sponsor: SPONSOR,
        sponsoredAccount: SPONSORED,
        entries: [TRUSTLINE_ROW],
        ownerBalance: "0.1000000",
        baseReserveInStroops: "5000000",
      })
    ).toThrow(NO_RECLAIMABLE_ENTRIES_MESSAGE);
  });
});

describe("reclaimAccountSponsorshipsWithFreighter", () => {
  function accountWithBalance(balance, sequence = "7") {
    const account = new StellarSdk.Account(SPONSORED, sequence);
    account.balances = [
      {
        asset_type: "native",
        balance,
        selling_liabilities: "0",
        buying_liabilities: "0",
      },
    ];
    account.subentry_count = 0;
    return account;
  }

  it("submits one transaction and reports revoked and excluded entries", async () => {
    const ownerAccount = accountWithBalance("0.6000000", "3");
    const sponsorAccount = new StellarSdk.Account(SPONSOR, "11");
    sponsorAccount.balances = [
      {
        asset_type: "native",
        balance: "10.0000000",
        selling_liabilities: "0",
        buying_liabilities: "0",
      },
    ];
    sponsorAccount.subentry_count = 0;
    const server = {
      loadAccount: vi.fn(async (id) =>
        id === SPONSORED ? ownerAccount : sponsorAccount
      ),
      submitTransaction: vi.fn(async (transaction) => ({
        hash: transaction.hash().toString("hex"),
        successful: true,
      })),
    };
    const sign = vi.fn(async (xdr) => {
      const transaction = StellarSdk.TransactionBuilder.fromXDR(
        xdr,
        StellarSdk.Networks.TESTNET
      );
      transaction.sign(SPONSOR_KEYPAIR);
      return { signedTxXdr: transaction.toXDR() };
    });
    installWalletStub({ signTransaction: sign });

    const result = await reclaimAccountSponsorshipsWithFreighter(
      SPONSOR,
      SPONSORED,
      [TRUSTLINE_ROW, DATA_ROW],
      { server, baseReserveInStroops: "5000000" }
    );

    // 0.6 XLM covers one 0.5 XLM subentry, not both.
    expect(result.submitted).toBe(true);
    expect(result.hash).toHaveLength(64);
    expect(result.entries.map((entry) => entry.status)).toEqual([
      "revoked",
      "excluded",
    ]);
    expect(result.entries[0]).toMatchObject({
      revoked: true,
      hash: result.hash,
      entryType: "trustline",
    });
    expect(result.entries[1]).toMatchObject({
      revoked: false,
      status: "excluded",
      entryType: "data",
      reason: expect.stringMatching(/cannot cover its own reserve/),
    });
    expect(sign).toHaveBeenCalledTimes(1);
    expect(server.submitTransaction).toHaveBeenCalledTimes(1);
    const submitted = server.submitTransaction.mock.calls[0][0];
    expect(submitted.operations).toHaveLength(1);
    expect(submitted.operations[0].type).toBe("revokeTrustlineSponsorship");
    expect(submitted.source).toBe(SPONSOR);
  });

  it("reports every excluded entry without signing or submitting when the owner cannot cover any", async () => {
    const ownerAccount = accountWithBalance("0.1000000", "3");
    const server = {
      loadAccount: vi.fn(async () => ownerAccount),
      submitTransaction: vi.fn(),
    };
    const sign = vi.fn();
    installWalletStub({ signTransaction: sign });

    const result = await reclaimAccountSponsorshipsWithFreighter(
      SPONSOR,
      SPONSORED,
      [TRUSTLINE_ROW, DATA_ROW],
      { server, baseReserveInStroops: "5000000" }
    );

    expect(result).toMatchObject({
      submitted: false,
      hash: null,
      reclaimable: [],
    });
    expect(result.entries).toHaveLength(2);
    expect(result.entries.every((entry) => entry.status === "excluded")).toBe(
      true
    );
    expect(sign).not.toHaveBeenCalled();
    expect(server.submitTransaction).not.toHaveBeenCalled();
  });

  it("previews the reclaim plan without signing or submitting", async () => {
    const ownerAccount = accountWithBalance("0.6000000", "3");
    const loadAccount = vi.fn(async () => ownerAccount);
    const result = await previewAccountSponsorshipReclaim(
      SPONSOR,
      SPONSORED,
      [TRUSTLINE_ROW, DATA_ROW],
      {
        server: { loadAccount },
        baseReserveInStroops: "5000000",
      }
    );
    expect(result.reclaimable).toHaveLength(1);
    expect(result.excluded).toHaveLength(1);
    expect(result.excluded[0].entryType).toBe("data");
  });
});
