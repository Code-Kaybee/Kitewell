import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchBalanceHistory } from "./api";
import { API_BASE } from "./config.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetchBalanceHistory", () => {
  it("requests the balance-history route with the selected filters and network", async () => {
    const payload = {
      asset: "native",
      interval: "day",
      points: [{ ledger: 1, closedAt: "2026-01-01T00:00:00Z", balance: "10.0000000" }],
      series: [],
      gap: null,
    };
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(payload),
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchBalanceHistory(
      "GTEST",
      {
        asset: "USDC:GISSUER",
        from: "2026-01-01T00:00:00Z",
        to: "2026-01-08T00:00:00Z",
        interval: "hour",
        events: true,
      },
      "FUTURENET"
    );

    expect(result).toBe(payload);
    const url = fetchMock.mock.calls[0][0];
    expect(url.startsWith(`${API_BASE}/api/account/GTEST/balance-history?`)).toBe(true);
    const query = new URL(url).searchParams;
    expect(query.get("asset")).toBe("USDC:GISSUER");
    expect(query.get("from")).toBe("2026-01-01T00:00:00Z");
    expect(query.get("to")).toBe("2026-01-08T00:00:00Z");
    expect(query.get("interval")).toBe("hour");
    expect(query.get("events")).toBe("true");
    expect(query.get("network")).toBe("FUTURENET");
  });

  it("throws the backend error message on a failed response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        json: () => Promise.resolve({ error: "Invalid interval. Use day or hour." }),
      })
    );

    await expect(fetchBalanceHistory("GTEST", { interval: "week" })).rejects.toThrow(
      "Invalid interval. Use day or hour."
    );
  });

  it("passes an AbortSignal to fetch when supplied", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ points: [] }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();

    await fetchBalanceHistory(
      "GTEST",
      { asset: "native" },
      "TESTNET",
      { signal: controller.signal }
    );

    expect(fetchMock).toHaveBeenCalledWith(expect.any(String), {
      signal: controller.signal,
    });
  });
});
