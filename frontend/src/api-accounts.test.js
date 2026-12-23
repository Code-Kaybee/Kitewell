import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchAccountsViaApi, fetchAccountsViaHorizon } from "./api";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetchAccountsViaApi", () => {
  it("uses the batch endpoint and deduplicates addresses", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ results: [{ address: "GONE", account: { balances: [] }, error: null }] }),
    });

    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchAccountsViaApi(["GONE", "GONE"], "TESTNET")).resolves.toEqual([
      { address: "GONE", account: { balances: [] }, error: null },
    ]);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toContain("addresses=GONE");
    expect(fetchMock.mock.calls[0][0]).toContain("network=TESTNET");
  });

  it("falls back to individual account reads only when batching is unavailable", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ status: 404, ok: false, json: async () => ({}) })
      .mockResolvedValueOnce({ status: 200, ok: true, json: async () => ({ balances: [] }) });
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchAccountsViaApi(["GONE"], "TESTNET")).resolves.toEqual([
      { address: "GONE", account: { balances: [], arrivedAt: expect.any(Number) }, error: null },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rejects oversized batches without making a request", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchAccountsViaApi(Array.from({ length: 21 }, (_, index) => `G${index}`), "TESTNET"))
      .rejects.toThrow(/at most 20/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("fetchAccountsViaHorizon", () => {
  it("normalizes Horizon balances and keeps per-account not-found results", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          account_id: "GONE",
          subentry_count: 2,
          signers: [{}],
          last_modified_ledger: 42,
          balances: [{ asset_type: "native", balance: "4.0000000" }],
        }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 404,
        json: async () => ({ detail: "Account not found" }),
      });
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchAccountsViaHorizon(["GONE", "GMISSING"], "https://horizon.example/"))
      .resolves.toEqual([
        {
          address: "GONE",
          account: {
            id: "GONE",
            balances: [{ key: "native", code: "XLM", issuer: null, balance: "4.0000000", isNative: true }],
            subentryCount: 2,
            signers: [{}],
            lastModifiedLedger: 42,
          },
          error: null,
        },
        {
          address: "GMISSING",
          account: null,
          error: { code: "account_not_found", message: "Account not found" },
        },
      ]);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "https://horizon.example/accounts/GONE",
      "https://horizon.example/accounts/GMISSING",
    ]);
  });
});
