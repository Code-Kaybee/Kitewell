// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import {
  fetchTransactionStatus,
  submitTransactionViaBackend,
} from "./api";
import {
  SUBMIT_MODE_STORAGE_KEY,
  getSubmitMode,
  isBackendSubmitEnabled,
  setSubmitMode,
} from "./submitModeSetting";

const HASH = "a".repeat(64);

describe("submitTransactionViaBackend", () => {
  it("returns the stored record on 200 and 202", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ hash: HASH, state: "success", kind: "classic" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    try {
      const record = await submitTransactionViaBackend("AAAA", "TESTNET");
      expect(record.state).toBe("success");
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining("/api/transactions"),
        expect.objectContaining({ method: "POST" }),
      );
      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body).toEqual({ envelopeXdr: "AAAA", network: "TESTNET" });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("marks transport failures and missing routes as backendUnreachable", async () => {
    const failure = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
    try {
      await expect(submitTransactionViaBackend("AAAA", "TESTNET")).rejects.toMatchObject({
        backendUnreachable: true,
      });
    } finally {
      failure.mockRestore();
    }
    const missing = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 404 }));
    try {
      await expect(submitTransactionViaBackend("AAAA", "TESTNET")).rejects.toMatchObject({
        backendUnreachable: true,
      });
    } finally {
      missing.mockRestore();
    }
  });

  it("does not mark a definitive rejection as unreachable and preserves result codes", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            code: "TRANSACTION_REJECTED",
            message: "Transaction Failed",
            resultCodes: { transaction: "tx_failed", operations: ["op_underfunded"] },
          },
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      ),
    );
    try {
      await expect(submitTransactionViaBackend("AAAA", "TESTNET")).rejects.toMatchObject({
        status: 400,
        code: "TRANSACTION_REJECTED",
        resultCodes: { transaction: "tx_failed", operations: ["op_underfunded"] },
        response: { data: { result_codes: { transaction: "tx_failed", operations: ["op_underfunded"] } } },
      });
      await expect(submitTransactionViaBackend("AAAA", "TESTNET")).rejects.not.toHaveProperty(
        "backendUnreachable",
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("fetchTransactionStatus", () => {
  it("requests the status route with network and wait parameters", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ hash: HASH, status: "success", sources: ["store"] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    try {
      const status = await fetchTransactionStatus(HASH, { network: "TESTNET", waitSeconds: 10 });
      expect(status.status).toBe("success");
      const url = fetchSpy.mock.calls[0][0];
      expect(url).toContain(`/api/transactions/${HASH}?network=TESTNET&wait=10`);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("marks an unreachable backend for fallback", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("offline"));
    try {
      await expect(fetchTransactionStatus(HASH)).rejects.toMatchObject({ backendUnavailable: true });
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("submitModeSetting", () => {
  it("defaults to direct and persists the backend choice", () => {
    localStorage.removeItem(SUBMIT_MODE_STORAGE_KEY);
    expect(getSubmitMode()).toBe("direct");
    expect(isBackendSubmitEnabled()).toBe(false);
    setSubmitMode("backend");
    expect(localStorage.getItem(SUBMIT_MODE_STORAGE_KEY)).toBe("backend");
    expect(isBackendSubmitEnabled()).toBe(true);
    setSubmitMode("something-else");
    expect(getSubmitMode()).toBe("direct");
  });
});
