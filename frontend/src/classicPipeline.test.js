import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as StellarSdk from "@stellar/stellar-sdk";
import {
  buildClassicFeeBump,
  buildClassicTransaction,
  rebuildClassicTransaction,
  submitClassicTransaction,
  validateTimeBounds,
} from "./classicPipeline";
import { HORIZON_FAILURE_CODE } from "./submitFailure";
import { saveFeeSetting } from "./feeSetting";

const PASSPHRASE = "Test SDF Network ; September 2015";

const SOURCE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const DEST = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";

function account() {
  return new StellarSdk.Account(SOURCE, "7");
}

function payment() {
  return StellarSdk.Operation.payment({
    destination: DEST,
    asset: StellarSdk.Asset.native(),
    amount: "1",
  });
}

beforeAll(() => {
  if (!globalThis.localStorage) {
    const store = {};
    vi.stubGlobal("localStorage", {
      getItem(key) {
        return store[key] ?? null;
      },
      setItem(key, value) {
        store[key] = String(value);
      },
      removeItem(key) {
        delete store[key];
      },
    });
  }
});

afterEach(() => {
  globalThis.localStorage?.removeItem?.("kitewell.fee");
});

describe("buildClassicTransaction", () => {
  it("applies the selected fee, memo, and timeout", () => {
    saveFeeSetting({ source: "custom", stroops: "250" });
    const memo = StellarSdk.Memo.text("hello");
    const tx = buildClassicTransaction(account(), [payment()], { memo, timeout: 60, networkPassphrase: PASSPHRASE });
    expect(tx.fee).toBe("250");
    expect(tx.memo.value?.toString?.() || tx.memo.value).toBe("hello");
    expect(Number(tx.timeBounds.maxTime)).toBeGreaterThan(Math.floor(Date.now() / 1000));
  });

  it("uses an explicit fee override instead of the selected fee", () => {
    saveFeeSetting({ source: "custom", stroops: "250" });
    const tx = buildClassicTransaction(account(), [payment()], { feeOverride: "400", networkPassphrase: PASSPHRASE });
    expect(tx.fee).toBe("400");
  });

  it("rejects a fee below the network minimum", () => {
    expect(() =>
      buildClassicTransaction(account(), [payment()], { feeOverride: "50", networkPassphrase: PASSPHRASE })
    ).toThrow(/below the network minimum/);
  });

  it("rejects a total fee above the ceiling", () => {
    expect(() =>
      buildClassicTransaction(account(), [payment(), payment()], {
        feeOverride: "400",
        feeCeiling: "500",
        networkPassphrase: PASSPHRASE,
      })
    ).toThrow(/ceiling/);
  });

  it("accepts a lower bound without an upper bound", () => {
    const minTime = Math.floor(Date.now() / 1000) - 10;
    const tx = buildClassicTransaction(account(), [payment()], {
      timeBounds: { minTime, maxTime: null },
      networkPassphrase: PASSPHRASE,
    });
    expect(Number(tx.timeBounds.minTime)).toBe(minTime);
    expect(Number(tx.timeBounds.maxTime)).toBe(0);
  });

  it("accepts an upper bound without a lower bound", () => {
    const maxTime = Math.floor(Date.now() / 1000) + 600;
    const tx = buildClassicTransaction(account(), [payment()], {
      timeBounds: { minTime: null, maxTime },
      networkPassphrase: PASSPHRASE,
    });
    expect(Number(tx.timeBounds.minTime)).toBe(0);
    expect(Number(tx.timeBounds.maxTime)).toBe(maxTime);
  });

  it("keeps a per-operation source that differs from the transaction source", () => {
    const operation = StellarSdk.Operation.payment({
      destination: DEST,
      asset: StellarSdk.Asset.native(),
      amount: "1",
      source: DEST,
    });
    const tx = buildClassicTransaction(account(), [operation], { networkPassphrase: PASSPHRASE });
    expect(tx.operations[0].source).toBe(DEST);
  });
});

describe("validateTimeBounds", () => {
  it("rejects a maximum that is not after the minimum", () => {
    const now = Math.floor(Date.now() / 1000);
    expect(() => validateTimeBounds({ minTime: now + 40, maxTime: now + 20 })).toThrow(/after minimum/);
  });
});

describe("buildClassicFeeBump", () => {
  it("rebuilds the same operations, fee and memo on a fresh sequence", () => {
    const original = buildClassicTransaction(account(), [payment(), payment()], {
      networkPassphrase: PASSPHRASE,
      feeOverride: "250",
      memo: StellarSdk.Memo.text("again"),
    });
    const rebuilt = rebuildClassicTransaction(
      original,
      new StellarSdk.Account(SOURCE, "41"),
      PASSPHRASE
    );

    expect(rebuilt.sequence).toBe("42");
    expect(rebuilt.fee).toBe(original.fee);
    expect(rebuilt.memo.value.toString()).toBe("again");
    expect(rebuilt.operations).toEqual(original.operations);
  });

  it("puts the fee on the outer transaction", () => {
    const inner = buildClassicTransaction(account(), [payment()], { feeOverride: "100", networkPassphrase: PASSPHRASE });
    inner.sign(StellarSdk.Keypair.fromSecret(StellarSdk.Keypair.random().secret()));
    const bump = buildClassicFeeBump(DEST, "300", inner, PASSPHRASE);
    expect(bump.fee).toBe(String(300 * (inner.operations.length + 1)));
  });
});

describe("submitClassicTransaction", () => {
  it("maps a Horizon failure onto the existing failure shape", async () => {
    const tx = buildClassicTransaction(account(), [payment()], { networkPassphrase: PASSPHRASE });
    const horizonError = {
      response: {
        data: {
          extras: {
            result_codes: { transaction: "tx_failed", operations: ["op_underfunded"] },
          },
        },
      },
    };

    await expect(
      submitClassicTransaction({
        transaction: tx,
        sign: async () => tx,
        submit: async () => {
          throw horizonError;
        },
      })
    ).rejects.toMatchObject({
      code: HORIZON_FAILURE_CODE,
      transactionFailure: {
        operations: [{ index: 0, code: "op_underfunded" }],
      },
    });
  });

  it("does not rewrite an unrelated submit error", async () => {
    const tx = buildClassicTransaction(account(), [payment()], { networkPassphrase: PASSPHRASE });
    await expect(
      submitClassicTransaction({
        transaction: tx,
        sign: async () => tx,
        submit: async () => {
          throw new Error("network down");
        },
      })
    ).rejects.toThrow("network down");
  });
});

describe("fee bump ceiling", () => {
  it("rejects a fee bump below the network minimum", () => {
    const inner = buildClassicTransaction(account(), [payment()], { networkPassphrase: PASSPHRASE });
    expect(() => buildClassicFeeBump(SOURCE, "10", inner, PASSPHRASE)).toThrow(/below the network minimum/);
  });
});
