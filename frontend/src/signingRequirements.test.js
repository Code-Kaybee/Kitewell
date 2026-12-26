import { afterEach, describe, expect, it, vi } from "vitest";
import * as StellarSdk from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import {
  OPERATION_THRESHOLDS,
  baseAccount,
  deriveSigningRequirements,
  describeShortfall,
  evaluateSigningRequirements,
  normalizeAccountAuth,
  operationThresholdLevel,
  requiredAccountIds,
  verifiedSignerKeys,
} from "./signingRequirements";

const PASSPHRASE = StellarSdk.Networks.TESTNET;
const source = StellarSdk.Keypair.random();
const cosigner = StellarSdk.Keypair.random();
const other = StellarSdk.Keypair.random();
const dest = StellarSdk.Keypair.random().publicKey();
const issuer = StellarSdk.Keypair.random().publicKey();
const USD = new StellarSdk.Asset("USD", issuer);
const XLM = StellarSdk.Asset.native();
const BALANCE_ID = `00000000${"ab".repeat(32)}`;
const POOL_ID = "cd".repeat(32);
const CONTRACT_ID = "CCWLNS5HECRJ2GM3Q6JZZDV334ZXYO6EKZLFPLQRXO6SUDAKMS4U3E3X";

const Op = StellarSdk.Operation;

/** One operation per classic type (and per set-options variant), with its protocol level. */
const CASES = [
  ["createAccount", "medium", () => Op.createAccount({ destination: dest, startingBalance: "1" })],
  ["payment", "medium", () => Op.payment({ destination: dest, asset: XLM, amount: "1" })],
  ["pathPaymentStrictReceive", "medium", () =>
    Op.pathPaymentStrictReceive({ sendAsset: XLM, sendMax: "1", destination: dest, destAsset: USD, destAmount: "1", path: [] })],
  ["pathPaymentStrictSend", "medium", () =>
    Op.pathPaymentStrictSend({ sendAsset: XLM, sendAmount: "1", destination: dest, destAsset: USD, destMin: "1", path: [] })],
  ["manageSellOffer", "medium", () => Op.manageSellOffer({ selling: XLM, buying: USD, amount: "1", price: "1" })],
  ["manageBuyOffer", "medium", () => Op.manageBuyOffer({ selling: XLM, buying: USD, buyAmount: "1", price: "1" })],
  ["createPassiveSellOffer", "medium", () =>
    Op.createPassiveSellOffer({ selling: XLM, buying: USD, amount: "1", price: "1" })],
  ["setOptions", "medium", () => Op.setOptions({ homeDomain: "example.com" })],
  ["setOptions", "medium", () => Op.setOptions({ setFlags: 1 })],
  ["setOptions", "high", () => Op.setOptions({ masterWeight: 0 })],
  ["setOptions", "high", () => Op.setOptions({ lowThreshold: 1 })],
  ["setOptions", "high", () => Op.setOptions({ medThreshold: 1 })],
  ["setOptions", "high", () => Op.setOptions({ highThreshold: 1 })],
  ["setOptions", "high", () => Op.setOptions({ signer: { ed25519PublicKey: dest, weight: 1 } })],
  ["changeTrust", "medium", () => Op.changeTrust({ asset: USD })],
  ["allowTrust", "low", () => Op.allowTrust({ trustor: dest, assetCode: "USD", authorize: 1 })],
  ["accountMerge", "high", () => Op.accountMerge({ destination: dest })],
  ["inflation", "low", () => Op.inflation()],
  ["manageData", "medium", () => Op.manageData({ name: "k", value: "v" })],
  ["bumpSequence", "low", () => Op.bumpSequence({ bumpTo: "10" })],
  ["createClaimableBalance", "medium", () =>
    Op.createClaimableBalance({ asset: XLM, amount: "1", claimants: [new StellarSdk.Claimant(dest)] })],
  ["claimClaimableBalance", "low", () => Op.claimClaimableBalance({ balanceId: BALANCE_ID })],
  ["beginSponsoringFutureReserves", "medium", () => Op.beginSponsoringFutureReserves({ sponsoredId: dest })],
  ["endSponsoringFutureReserves", "medium", () => Op.endSponsoringFutureReserves({})],
  ["revokeAccountSponsorship", "medium", () => Op.revokeAccountSponsorship({ account: dest })],
  ["revokeTrustlineSponsorship", "medium", () => Op.revokeTrustlineSponsorship({ account: dest, asset: USD })],
  ["revokeOfferSponsorship", "medium", () => Op.revokeOfferSponsorship({ seller: dest, offerId: "1" })],
  ["revokeDataSponsorship", "medium", () => Op.revokeDataSponsorship({ account: dest, name: "k" })],
  ["revokeClaimableBalanceSponsorship", "medium", () => Op.revokeClaimableBalanceSponsorship({ balanceId: BALANCE_ID })],
  ["revokeLiquidityPoolSponsorship", "medium", () => Op.revokeLiquidityPoolSponsorship({ liquidityPoolId: POOL_ID })],
  ["revokeSignerSponsorship", "medium", () =>
    Op.revokeSignerSponsorship({ account: dest, signer: { ed25519PublicKey: issuer } })],
  ["clawback", "medium", () => Op.clawback({ asset: USD, from: dest, amount: "1" })],
  ["clawbackClaimableBalance", "medium", () => Op.clawbackClaimableBalance({ balanceId: BALANCE_ID })],
  ["setTrustLineFlags", "low", () => Op.setTrustLineFlags({ trustor: dest, asset: USD, flags: { authorized: true } })],
  ["liquidityPoolDeposit", "medium", () =>
    Op.liquidityPoolDeposit({ liquidityPoolId: POOL_ID, maxAmountA: "1", maxAmountB: "1", minPrice: "1", maxPrice: "1" })],
  ["liquidityPoolWithdraw", "medium", () =>
    Op.liquidityPoolWithdraw({ liquidityPoolId: POOL_ID, amount: "1", minAmountA: "0", minAmountB: "0" })],
  ["invokeHostFunction", "medium", () => Op.invokeContractFunction({ contract: CONTRACT_ID, function: "f", args: [] })],
  ["extendFootprintTtl", "low", () => Op.extendFootprintTtl({ extendTo: 100 })],
  ["restoreFootprint", "low", () => Op.restoreFootprint({})],
];

function build(operations, { from = source.publicKey(), sequence = "1" } = {}) {
  const builder = new StellarSdk.TransactionBuilder(new StellarSdk.Account(from, sequence), {
    fee: "100",
    networkPassphrase: PASSPHRASE,
  });
  operations.forEach((operation) => builder.addOperation(operation));
  return builder.setTimeout(0).build();
}

function record(signers, thresholds = [1, 2, 3]) {
  return {
    signers: signers.map(([key, weight, type = "ed25519_public_key"]) => ({ key, weight, type })),
    thresholds: { low_threshold: thresholds[0], med_threshold: thresholds[1], high_threshold: thresholds[2] },
  };
}

afterEach(() => vi.restoreAllMocks());

describe("operation threshold levels", () => {
  it.each(CASES.map(([type, level, make], i) => [i, type, level, make]))(
    "case %i: %s needs %s",
    (_i, type, level, make) => {
      const tx = build([make()]);
      const [operation] = tx.operations;
      expect(operation.type).toBe(type);
      expect(operationThresholdLevel(operation)).toBe(level);

      const req = deriveSigningRequirements(tx);
      expect(req.accounts).toEqual([
        { account: source.publicKey(), level, operations: [0], createdInTransaction: false },
      ]);
    }
  );

  it("covers every operation type in the table, and nothing else", () => {
    expect(new Set(CASES.map(([type]) => type))).toEqual(new Set(Object.keys(OPERATION_THRESHOLDS)));
  });

  it("groups types by the protocol's categories", () => {
    const byLevel = (level) =>
      Object.entries(OPERATION_THRESHOLDS)
        .filter(([, value]) => value === level)
        .map(([type]) => type)
        .sort();
    expect(byLevel("low")).toEqual(
      ["allowTrust", "bumpSequence", "claimClaimableBalance", "extendFootprintTtl", "inflation", "restoreFootprint", "setTrustLineFlags"].sort()
    );
    expect(byLevel("high")).toEqual(["accountMerge"]);
  });

  it("refuses an unknown operation type", () => {
    expect(() => operationThresholdLevel({ type: "teleport" })).toThrow(/Unknown operation type/);
  });
});

describe("deriveSigningRequirements", () => {
  it("takes the highest level per account and adds per-operation sources", () => {
    const tx = build([
      Op.bumpSequence({ bumpTo: "10" }),
      Op.payment({ source: other.publicKey(), destination: dest, asset: XLM, amount: "1" }),
      Op.setOptions({ signer: { ed25519PublicKey: dest, weight: 1 } }),
      Op.allowTrust({ source: other.publicKey(), trustor: dest, assetCode: "USD", authorize: 1 }),
    ]);
    const req = deriveSigningRequirements(tx);
    expect(req.accounts).toEqual([
      { account: source.publicKey(), level: "high", operations: [0, 2], createdInTransaction: false },
      { account: other.publicKey(), level: "medium", operations: [1, 3], createdInTransaction: false },
    ]);
  });

  it("needs the low threshold from a transaction source with no operations of its own", () => {
    const tx = build([Op.payment({ source: other.publicKey(), destination: dest, asset: XLM, amount: "1" })]);
    expect(deriveSigningRequirements(tx).accounts[0]).toMatchObject({
      account: source.publicKey(),
      level: "low",
      operations: [],
    });
  });

  it("resolves a muxed source to its base account", () => {
    const muxed = new StellarSdk.MuxedAccount(new StellarSdk.Account(other.publicKey(), "0"), "7").accountId();
    expect(baseAccount(muxed)).toBe(other.publicKey());
    const tx = build([Op.payment({ source: muxed, destination: dest, asset: XLM, amount: "1" })]);
    expect(requiredAccountIds(deriveSigningRequirements(tx))).toEqual([source.publicKey(), other.publicKey()]);
  });

  it("marks an operation source created earlier in the same transaction", () => {
    const fresh = StellarSdk.Keypair.random().publicKey();
    const tx = build([
      Op.createAccount({ destination: fresh, startingBalance: "2" }),
      Op.setOptions({ source: fresh, homeDomain: "example.com" }),
    ]);
    expect(deriveSigningRequirements(tx).accounts[1]).toEqual({
      account: fresh,
      level: "medium",
      operations: [1],
      createdInTransaction: true,
    });
  });

  it("evaluates a fee bump's fee source at low and the inner transaction separately", () => {
    const inner = build([Op.accountMerge({ destination: dest })]);
    const bump = StellarSdk.TransactionBuilder.buildFeeBumpTransaction(other, "200", inner, PASSPHRASE);
    const req = deriveSigningRequirements(bump);
    expect(req.isFeeBump).toBe(true);
    expect(req.feeBump).toEqual({ feeSource: other.publicKey(), level: "low" });
    expect(req.accounts).toEqual([
      { account: other.publicKey(), level: "low", operations: [], createdInTransaction: false },
    ]);
    expect(req.inner.accounts[0]).toMatchObject({ account: source.publicKey(), level: "high" });
  });
});

describe("evaluateSigningRequirements", () => {
  it("reports weight from the connected key against the level needed", () => {
    const tx = build([Op.setOptions({ signer: { ed25519PublicKey: dest, weight: 1 } })]);
    const records = { [source.publicKey()]: record([[source.publicKey(), 2], [cosigner.publicKey(), 1]]) };
    const result = evaluateSigningRequirements(deriveSigningRequirements(tx), records, {
      connectedKey: source.publicKey(),
    });
    expect(result.accounts[0]).toMatchObject({
      level: "high",
      threshold: 3,
      needed: 3,
      connectedWeight: 2,
      needsMoreSignatures: true,
    });
    expect(result.connectedIsSigner).toBe(true);
    expect(result.connectedCanAuthorise).toBe(false);
    expect(describeShortfall(result)).toEqual([
      `${source.publicKey()} needs weight 3 (high threshold); the connected key adds 2.`,
    ]);

    const payment = build([Op.payment({ destination: dest, asset: XLM, amount: "1" })]);
    expect(
      evaluateSigningRequirements(deriveSigningRequirements(payment), records, { connectedKey: source.publicKey() })
        .connectedCanAuthorise
    ).toBe(true);
  });

  it("treats a zero threshold as one signature from a signer with weight", () => {
    const tx = build([Op.payment({ destination: dest, asset: XLM, amount: "1" })]);
    const records = { [source.publicKey()]: record([[source.publicKey(), 1]], [0, 0, 0]) };
    const req = deriveSigningRequirements(tx);

    expect(evaluateSigningRequirements(req, records).accounts[0]).toMatchObject({ threshold: 0, needed: 1, met: false });
    tx.sign(source);
    expect(evaluateSigningRequirements(req, records, { transaction: tx }).satisfied).toBe(true);
  });

  it("does not count a master key with weight zero", () => {
    const tx = build([Op.payment({ destination: dest, asset: XLM, amount: "1" })]);
    tx.sign(source);
    const records = { [source.publicKey()]: record([[source.publicKey(), 0], [cosigner.publicKey(), 1]], [0, 0, 0]) };
    const result = evaluateSigningRequirements(deriveSigningRequirements(tx), records, {
      connectedKey: source.publicKey(),
      transaction: tx,
    });
    expect(result.connectedIsSigner).toBe(false);
    expect(result.accounts[0]).toMatchObject({ connectedWeight: 0, signedWeight: 0, met: false });
  });

  it("adds the master key from master_weight when Horizon omits it from signers", () => {
    const auth = normalizeAccountAuth(
      { signers: [], thresholds: { low_threshold: 1, med_threshold: 1, high_threshold: 1, master_weight: 5 } },
      source.publicKey()
    );
    expect(auth.signers).toEqual([{ key: source.publicKey(), weight: 5, type: "ed25519_public_key" }]);
  });

  it("lists non-key signers and counts a pre-authorised signer for this transaction", () => {
    const tx = build([Op.payment({ destination: dest, asset: XLM, amount: "1" })]);
    const preAuth = StellarSdk.StrKey.encodePreAuthTx(tx.hash());
    const hashX = StellarSdk.StrKey.encodeSha256Hash(Buffer.alloc(32, 1));
    const records = {
      [source.publicKey()]: record(
        [
          [source.publicKey(), 1],
          [preAuth, 1, "preauth_tx"],
          [hashX, 5, "sha256_hash"],
        ],
        [1, 2, 2]
      ),
    };
    const result = evaluateSigningRequirements(deriveSigningRequirements(tx), records, {
      connectedKey: source.publicKey(),
      transaction: tx,
    });
    expect(result.accounts[0].otherSigners.map((s) => s.type)).toEqual(["preauth_tx", "sha256_hash"]);
    expect(result.accounts[0]).toMatchObject({ signedWeight: 1, connectedWeight: 1, connectedSuffices: true });
  });

  it("treats an account created earlier in the transaction as master key only", () => {
    const fresh = StellarSdk.Keypair.random();
    const tx = build([
      Op.createAccount({ destination: fresh.publicKey(), startingBalance: "2" }),
      Op.setOptions({ source: fresh.publicKey(), homeDomain: "example.com" }),
    ]);
    const records = { [source.publicKey()]: record([[source.publicKey(), 1]], [0, 0, 0]) };
    const result = evaluateSigningRequirements(deriveSigningRequirements(tx), records, {
      connectedKey: source.publicKey(),
    });
    expect(result.unknown).toEqual([]);
    expect(result.accounts[1]).toMatchObject({
      account: fresh.publicKey(),
      createdInTransaction: true,
      connectedWeight: 0,
      needsMoreSignatures: true,
    });
    expect(result.connectedCanAuthorise).toBe(false);
  });

  it("reports an account whose record is missing as unknown and unsatisfied", () => {
    const tx = build([Op.payment({ destination: dest, asset: XLM, amount: "1" })]);
    const result = evaluateSigningRequirements(deriveSigningRequirements(tx), {});
    expect(result.unknown).toEqual([source.publicKey()]);
    expect(result.satisfied).toBe(false);
    expect(result.connectedCanAuthorise).toBe(false);
  });

  it("evaluates a fee bump's outer and inner signatures separately", () => {
    const inner = build([Op.payment({ destination: dest, asset: XLM, amount: "1" })]);
    inner.sign(source);
    const bump = StellarSdk.TransactionBuilder.buildFeeBumpTransaction(other, "200", inner, PASSPHRASE);
    const records = {
      [source.publicKey()]: record([[source.publicKey(), 2]]),
      [other.publicKey()]: record([[other.publicKey(), 1]]),
    };

    const unsigned = evaluateSigningRequirements(deriveSigningRequirements(bump), records, { transaction: bump });
    expect(unsigned.accounts[0]).toMatchObject({ account: other.publicKey(), level: "low", met: false });
    expect(unsigned.inner.accounts[0]).toMatchObject({ account: source.publicKey(), level: "medium", met: true });
    expect(unsigned.satisfied).toBe(false);

    bump.sign(other);
    expect(evaluateSigningRequirements(deriveSigningRequirements(bump), records, { transaction: bump }).satisfied).toBe(true);
  });
});

describe("verifiedSignerKeys", () => {
  it("verifies each candidate when two signers share a signature hint", () => {
    const tx = build([Op.payment({ destination: dest, asset: XLM, amount: "1" })]);
    tx.sign(cosigner);
    // Force a hint collision: every key now reports the same four bytes.
    const hint = cosigner.signatureHint();
    vi.spyOn(StellarSdk.Keypair.prototype, "signatureHint").mockReturnValue(hint);

    const signed = verifiedSignerKeys(tx, [source.publicKey(), cosigner.publicKey(), other.publicKey()]);
    expect([...signed]).toEqual([cosigner.publicKey()]);
  });
});
