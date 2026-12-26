import { beforeEach, describe, expect, it, vi } from "vitest";
import * as StellarSdk from "@stellar/stellar-sdk";
import { buildMuxedAddress } from "./addressFormat";
import {
  MEMO_REQUIRED_BASE64,
  MEMO_REQUIRED_CACHE_TTL_MS,
  MEMO_REQUIRED_DATA_KEY,
  checkMemoRequired,
  clearMemoRequiredCache,
  hasTransactionMemo,
  isMemoRequiredDataValue,
} from "./memoRequired";
import { checkMemoRequired as checkMemoRequiredFromStellar } from "./stellar";
import { checkMemoRequired as checkMemoRequiredFromFreighter } from "./freighter";

const DESTINATION = StellarSdk.Keypair.random().publicKey();
const OTHER_DESTINATION = StellarSdk.Keypair.random().publicKey();
const CONTRACT_ID = StellarSdk.StrKey.encodeContract(new Uint8Array(32).fill(7));

function stubServer(loadAccountImpl) {
  return {
    loadAccount: vi.fn(loadAccountImpl),
  };
}

beforeEach(() => {
  clearMemoRequiredCache();
});

describe("isMemoRequiredDataValue", () => {
  it("accepts exact SEP-29 base64 'MQ==' ('1') and raw 0x31 byte only", () => {
    expect(isMemoRequiredDataValue(MEMO_REQUIRED_BASE64)).toBe(true);
    expect(isMemoRequiredDataValue(new Uint8Array([0x31]))).toBe(true);
  });

  it("rejects other values, unencoded '1', numeric 0x01, and whitespace", () => {
    expect(isMemoRequiredDataValue("MA==")).toBe(false); // "0"
    expect(isMemoRequiredDataValue("Mg==")).toBe(false); // "2"
    expect(isMemoRequiredDataValue("dHJ1ZQ==")).toBe(false); // "true"
    expect(isMemoRequiredDataValue("AQ==")).toBe(false); // 0x01
    expect(isMemoRequiredDataValue("MQ== ")).toBe(false);
    expect(isMemoRequiredDataValue("1")).toBe(false);
    expect(isMemoRequiredDataValue("")).toBe(false);
    expect(isMemoRequiredDataValue(null)).toBe(false);
    expect(isMemoRequiredDataValue(undefined)).toBe(false);
  });
});

describe("checkMemoRequired", () => {
  it("reports required when config.memo_required equals SEP-29 value 'MQ=='", async () => {
    const server = stubServer(async () => ({
      id: DESTINATION,
      data_attr: { [MEMO_REQUIRED_DATA_KEY]: "MQ==" },
    }));

    const result = await checkMemoRequired(DESTINATION, { server });

    expect(server.loadAccount).toHaveBeenCalledWith(DESTINATION);
    expect(result).toMatchObject({
      status: "required",
      memoRequired: true,
      accountExists: true,
      isMuxed: false,
      isContract: false,
      destination: DESTINATION,
      accountId: DESTINATION,
      rawValue: "MQ==",
      reason: "sep29_memo_required",
      cached: false,
    });
  });

  it("reports not_required when config.memo_required is unset", async () => {
    const server = stubServer(async () => ({
      id: DESTINATION,
      data_attr: {},
    }));

    const result = await checkMemoRequired(DESTINATION, { server });

    expect(result).toMatchObject({
      status: "not_required",
      memoRequired: false,
      accountExists: true,
      rawValue: null,
      reason: "unset",
    });
  });

  it("handles accounts without a data_attr field as unset", async () => {
    const server = stubServer(async () => new StellarSdk.Account(DESTINATION, "1"));

    const result = await checkMemoRequired(DESTINATION, { server });

    expect(result).toMatchObject({
      status: "not_required",
      memoRequired: false,
      accountExists: true,
      reason: "unset",
    });
  });

  it("reads config.memo_required from backend dataEntries array shape", async () => {
    const server = stubServer(async () => ({
      id: DESTINATION,
      dataEntries: [{ name: MEMO_REQUIRED_DATA_KEY, value: "MQ==" }],
    }));

    const result = await checkMemoRequired(DESTINATION, { server });

    expect(result).toMatchObject({
      status: "required",
      memoRequired: true,
      accountExists: true,
    });
  });

  it("reports not_required when config.memo_required is present with another value", async () => {
    for (const otherValue of ["MA==", "Mg==", "dHJ1ZQ==", "AQ==", ""]) {
      const server = stubServer(async () => ({
        id: DESTINATION,
        data_attr: { [MEMO_REQUIRED_DATA_KEY]: otherValue },
      }));

      const result = await checkMemoRequired(DESTINATION, { server });

      expect(result).toMatchObject({
        status: "not_required",
        memoRequired: false,
        accountExists: true,
        rawValue: otherValue,
        reason: "other_value",
      });
    }
  });

  it("reports unknown (not 'not_required') and accountExists=false on 404 not found", async () => {
    const notFoundError = new Error("Resource Missing");
    notFoundError.response = { status: 404 };
    const server = stubServer(async () => {
      throw notFoundError;
    });

    const result = await checkMemoRequired(DESTINATION, { server });

    expect(result).toMatchObject({
      status: "unknown",
      memoRequired: null,
      accountExists: false,
      reason: "not_found",
      error: null,
    });
    expect(result.status).not.toBe("not_required");
    expect(result.memoRequired).not.toBe(false);
  });

  it("also recognizes Horizon NotFoundError by name", async () => {
    const notFoundError = new Error("Not found");
    notFoundError.name = "NotFoundError";
    const server = stubServer(async () => {
      throw notFoundError;
    });

    const result = await checkMemoRequired(DESTINATION, { server });

    expect(result).toMatchObject({
      status: "unknown",
      memoRequired: null,
      accountExists: false,
      reason: "not_found",
    });
  });

  it("reports unknown (not 'not_required') and accountExists=null on Horizon error", async () => {
    const server = stubServer(async () => {
      const err = new Error("Horizon 503 Service Unavailable");
      err.response = { status: 503 };
      throw err;
    });

    const result = await checkMemoRequired(DESTINATION, { server });

    expect(result).toMatchObject({
      status: "unknown",
      memoRequired: null,
      accountExists: null,
      reason: "error",
      error: "Horizon 503 Service Unavailable",
    });
    expect(result.status).not.toBe("not_required");
    expect(result.memoRequired).not.toBe(false);
  });

  it("checks the underlying base account for a muxed M… destination", async () => {
    const muxed = buildMuxedAddress(DESTINATION, "123456789");
    const server = stubServer(async () => ({
      id: DESTINATION,
      data_attr: { [MEMO_REQUIRED_DATA_KEY]: "MQ==" },
    }));

    const result = await checkMemoRequired(muxed, { server });

    expect(server.loadAccount).toHaveBeenCalledTimes(1);
    expect(server.loadAccount).toHaveBeenCalledWith(DESTINATION);
    expect(result).toMatchObject({
      status: "required",
      memoRequired: true,
      accountExists: true,
      isMuxed: true,
      destination: muxed,
      accountId: DESTINATION,
    });
  });

  it("handles a contract address C… without calling Horizon", async () => {
    const server = stubServer(async () => {
      throw new Error("should not be called");
    });

    const result = await checkMemoRequired(CONTRACT_ID, { server });

    expect(server.loadAccount).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      status: "not_required",
      memoRequired: false,
      accountExists: false,
      isContract: true,
      accountId: null,
      reason: "contract_address",
    });
  });

  it("returns unknown without calling Horizon for invalid destinations", async () => {
    const server = stubServer(async () => {
      throw new Error("should not be called");
    });

    const result = await checkMemoRequired("not-a-stellar-address", { server });

    expect(server.loadAccount).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      status: "unknown",
      memoRequired: null,
      accountExists: null,
      reason: "invalid_destination",
    });
  });

  it("caches results for a short time and refreshes after TTL or cache clear", async () => {
    let clock = 1_000_000;
    const server = stubServer(async () => ({
      id: DESTINATION,
      data_attr: { [MEMO_REQUIRED_DATA_KEY]: "MQ==" },
    }));

    const first = await checkMemoRequired(DESTINATION, {
      server,
      now: () => clock,
    });
    expect(first.cached).toBe(false);
    expect(server.loadAccount).toHaveBeenCalledTimes(1);

    clock += MEMO_REQUIRED_CACHE_TTL_MS - 1;
    const second = await checkMemoRequired(DESTINATION, {
      server,
      now: () => clock,
    });
    expect(second.cached).toBe(true);
    expect(second.memoRequired).toBe(true);
    expect(server.loadAccount).toHaveBeenCalledTimes(1);

    // Clearing the destination evicts the cached entry immediately.
    clearMemoRequiredCache(DESTINATION, { server });
    const afterClear = await checkMemoRequired(DESTINATION, {
      server,
      now: () => clock,
    });
    expect(afterClear.cached).toBe(false);
    expect(server.loadAccount).toHaveBeenCalledTimes(2);

    // Advancing past TTL expires the cached entry.
    clock += MEMO_REQUIRED_CACHE_TTL_MS + 1;
    const afterExpiry = await checkMemoRequired(DESTINATION, {
      server,
      now: () => clock,
    });
    expect(afterExpiry.cached).toBe(false);
    expect(server.loadAccount).toHaveBeenCalledTimes(3);

    // bypassCache always hits Horizon immediately.
    const forced = await checkMemoRequired(DESTINATION, {
      server,
      bypassCache: true,
      now: () => clock,
    });
    expect(forced.cached).toBe(false);
    expect(server.loadAccount).toHaveBeenCalledTimes(4);
  });

  it("does not cache transient Horizon errors", async () => {
    let attempt = 0;
    const server = stubServer(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("Network timeout");
      return {
        id: OTHER_DESTINATION,
        data_attr: { [MEMO_REQUIRED_DATA_KEY]: "MQ==" },
      };
    });

    const first = await checkMemoRequired(OTHER_DESTINATION, { server });
    expect(first.status).toBe("unknown");
    expect(first.reason).toBe("error");

    const second = await checkMemoRequired(OTHER_DESTINATION, { server });
    expect(second.status).toBe("required");
    expect(second.memoRequired).toBe(true);
    expect(server.loadAccount).toHaveBeenCalledTimes(2);
  });

  it("re-exports the same helper from stellar.js and freighter.js for composer reuse", () => {
    expect(checkMemoRequiredFromStellar).toBe(checkMemoRequired);
    expect(checkMemoRequiredFromFreighter).toBe(checkMemoRequired);
  });
});

describe("hasTransactionMemo", () => {
  it("accepts text, id (including 0), hash, return, and SDK Memo instances", () => {
    expect(hasTransactionMemo("text", "order-1")).toBe(true);
    expect(hasTransactionMemo("text", "")).toBe(false);
    expect(hasTransactionMemo("text", "   ")).toBe(false);

    expect(hasTransactionMemo("id", "0")).toBe(true);
    expect(hasTransactionMemo("id", "123456")).toBe(true);
    expect(hasTransactionMemo("id", 0)).toBe(true);
    expect(hasTransactionMemo("id", "")).toBe(false);

    expect(hasTransactionMemo("hash", "a".repeat(64))).toBe(true);
    expect(hasTransactionMemo("hash", "   ")).toBe(false);

    expect(hasTransactionMemo(StellarSdk.Memo.none())).toBe(false);
    expect(hasTransactionMemo(StellarSdk.Memo.text("hi"))).toBe(true);
    expect(hasTransactionMemo(StellarSdk.Memo.id("42"))).toBe(true);
    expect(hasTransactionMemo(StellarSdk.Memo.hash("a".repeat(64)))).toBe(true);
  });
});
