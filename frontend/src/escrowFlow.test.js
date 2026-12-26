import { describe, expect, it, vi } from "vitest";
import * as StellarSdk from "@stellar/stellar-sdk";
import {
  buildEscrowClaimants,
  deriveBalanceIds,
  deriveBalanceIdsFromEnvelope,
  escrowShapeFromBalance,
  escrowSummaryText,
  incomingEscrows,
  loadEscrowRecords,
  mergeEscrowRecords,
  reclaimGate,
  reconcileEscrows,
  resolveEscrowState,
  saveEscrowRecords,
  verifyBalanceIdsOnHorizon,
} from "./escrowFlow";
import { predicateToHorizonJson } from "./claimPredicate";

const SENDER = StellarSdk.Keypair.random().publicKey();
const RECIPIENT = StellarSdk.Keypair.random().publicKey();
const DEADLINE = "1900000000";
const NOW = 1800000000;

const record = {
  balanceId: "00000000" + "ab".repeat(32),
  sender: SENDER,
  recipient: RECIPIENT,
  deadlineSec: DEADLINE,
  amount: "5.0000000",
  asset: "XLM",
};

function horizonBalance(overrides = {}) {
  const claimants = buildEscrowClaimants({
    sender: SENDER,
    recipient: RECIPIENT,
    deadlineSec: DEADLINE,
  }).map((c) => ({
    destination: c.destination,
    predicate: predicateToHorizonJson(c.predicate),
  }));
  return {
    id: record.balanceId,
    amount: "5.0000000",
    asset: "native",
    sponsor: SENDER,
    claimants,
    ...overrides,
  };
}

describe("escrow construction (#777)", () => {
  it("builds recipient-until / sender-after claimants", () => {
    const claimants = buildEscrowClaimants({
      sender: SENDER,
      recipient: RECIPIENT,
      deadlineSec: DEADLINE,
    });
    expect(claimants).toEqual([
      { destination: RECIPIENT, predicate: { type: "absBefore", time: DEADLINE } },
      {
        destination: SENDER,
        predicate: { type: "not", child: { type: "absBefore", time: DEADLINE } },
      },
    ]);
  });

  it("rejects sender == recipient", () => {
    expect(() =>
      buildEscrowClaimants({
        sender: SENDER,
        recipient: SENDER,
        deadlineSec: DEADLINE,
      })
    ).toThrow(/different accounts/);
  });

  it("recognises the escrow shape in a Horizon balance", () => {
    expect(escrowShapeFromBalance(horizonBalance())).toEqual({
      recipient: RECIPIENT,
      sender: SENDER,
      deadlineSec: DEADLINE,
    });
    expect(
      escrowShapeFromBalance(horizonBalance({ claimants: [] }))
    ).toBeNull();
  });
});

describe("balance id derivation (#777)", () => {
  function buildTx(count = 1) {
    const builder = new StellarSdk.TransactionBuilder(
      new StellarSdk.Account(SENDER, "7"),
      { fee: StellarSdk.BASE_FEE, networkPassphrase: StellarSdk.Networks.TESTNET }
    );
    for (let i = 0; i < count; i += 1) {
      builder.addOperation(
        StellarSdk.Operation.createClaimableBalance({
          asset: StellarSdk.Asset.native(),
          amount: "5",
          claimants: buildEscrowClaimants({
            sender: SENDER,
            recipient: RECIPIENT,
            deadlineSec: DEADLINE,
          }).map(
            (c) =>
              new StellarSdk.Claimant(
                c.destination,
                c.destination === RECIPIENT
                  ? StellarSdk.Claimant.predicateBeforeAbsoluteTime(DEADLINE)
                  : StellarSdk.Claimant.predicateNot(
                      StellarSdk.Claimant.predicateBeforeAbsoluteTime(DEADLINE)
                    )
              )
          ),
        })
      );
    }
    return builder.setTimeout(180).build();
  }

  it("derives one id per escrow operation, stable from the envelope", () => {
    const tx = buildTx(3);
    const ids = deriveBalanceIds(tx);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    expect(ids[0]).toMatch(/^[0-9a-f]{72}$/);
    expect(
      deriveBalanceIdsFromEnvelope(tx.toXDR(), StellarSdk.Networks.TESTNET)
    ).toEqual(ids);
  });

  it("verifies ids against Horizon without fabricating confirmation", async () => {
    const fetchBalance = vi
      .fn()
      .mockResolvedValueOnce({ id: "a" })
      .mockResolvedValueOnce(null);
    await expect(verifyBalanceIdsOnHorizon(["a", "b"], fetchBalance)).resolves.toEqual([
      { id: "a", verified: true, record: { id: "a" } },
      { id: "b", verified: false, record: null },
    ]);
  });
});

describe("escrow state resolution (#777)", () => {
  it("awaiting before deadline, reclaimable at/after it", () => {
    expect(
      resolveEscrowState(record, { activeBalance: horizonBalance(), nowSec: NOW })
    ).toMatchObject({ state: "awaiting-claim", reclaimable: false });
    expect(
      resolveEscrowState(record, {
        activeBalance: horizonBalance(),
        nowSec: Number(DEADLINE),
      })
    ).toMatchObject({ state: "reclaimable", reclaimable: true });
  });

  it("claimed / reclaimed / clawed-back come from history", () => {
    const claimBy = (source) => [
      {
        type: "claim_claimable_balance",
        source_account: source,
        transaction_hash: "abc",
        balance_id: record.balanceId,
      },
    ];
    expect(
      resolveEscrowState(record, { activeBalance: null, historyOps: claimBy(RECIPIENT), nowSec: NOW })
    ).toMatchObject({ state: "claimed", claimingTx: "abc" });
    expect(
      resolveEscrowState(record, { activeBalance: null, historyOps: claimBy(SENDER), nowSec: NOW })
    ).toMatchObject({ state: "reclaimed" });
    expect(
      resolveEscrowState(record, {
        activeBalance: null,
        historyOps: [{ type: "clawback_claimable_balance", transaction_hash: "def" }],
        nowSec: NOW,
      })
    ).toMatchObject({ state: "clawed-back", claimingTx: "def" });
    expect(
      resolveEscrowState(record, { activeBalance: null, historyOps: [], nowSec: NOW }).state
    ).toBe("unknown");
  });

  it("reclaim gate counts down and flags the near-deadline window", () => {
    expect(reclaimGate(record, NOW)).toMatchObject({
      canReclaim: false,
      secondsUntilReclaim: Number(DEADLINE) - NOW,
      nearDeadline: false,
    });
    expect(reclaimGate(record, Number(DEADLINE) - 30).nearDeadline).toBe(true);
    expect(reclaimGate(record, Number(DEADLINE)).canReclaim).toBe(true);
  });

  it("reconciles stored records and discovers escrows created elsewhere", () => {
    const reconciled = reconcileEscrows({
      records: [],
      activeBalances: [horizonBalance()],
      account: SENDER,
      nowSec: NOW,
    });
    expect(reconciled).toHaveLength(1);
    expect(reconciled[0]).toMatchObject({
      balanceId: record.balanceId,
      state: "awaiting-claim",
      discovered: true,
    });
  });

  it("lists incoming escrows with time left", () => {
    const incoming = incomingEscrows([horizonBalance()], RECIPIENT, NOW);
    expect(incoming).toHaveLength(1);
    expect(incoming[0]).toMatchObject({
      sender: SENDER,
      claimable: true,
      secondsLeft: Number(DEADLINE) - NOW,
    });
    expect(incomingEscrows([horizonBalance()], SENDER, NOW)).toEqual([]);
  });
});

describe("escrow storage (#777)", () => {
  it("scopes records per network and account and merges by id", () => {
    const store = new Map();
    const storage = {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, v),
    };
    saveEscrowRecords("TESTNET", SENDER, [record], storage);
    expect(loadEscrowRecords("TESTNET", SENDER, storage)).toEqual([record]);
    expect(loadEscrowRecords("TESTNET", RECIPIENT, storage)).toEqual([]);
    expect(loadEscrowRecords("FUTURENET", SENDER, storage)).toEqual([]);
    expect(mergeEscrowRecords([record], [record])).toHaveLength(1);
  });

  it("shareable summary contains id, asset, amount, deadline, network", () => {
    const text = escrowSummaryText(record, "TESTNET");
    expect(text).toContain(record.balanceId);
    expect(text).toContain("5.0000000");
    expect(text).toContain("TESTNET");
  });
});
