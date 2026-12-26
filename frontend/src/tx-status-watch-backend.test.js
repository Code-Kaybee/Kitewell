import { describe, expect, it, vi } from "vitest";
import { watchTransactionStatus } from "./txStatusWatch";

const HASH = "f".repeat(64);
const START_MS = 1_000_000;

function harness(loadBackendStatus, loadTransaction, patch = {}) {
  let now = START_MS;
  const updates = [];
  const sleep = vi.fn(async (ms) => { now += ms; });
  const backendSpy = vi.fn(loadBackendStatus);
  const directSpy = vi.fn(loadTransaction ?? (async () => { throw new Error("unexpected direct read"); }));
  const watch = (extra = {}) =>
    watchTransactionStatus({
      hash: HASH,
      useBackend: true,
      loadBackendStatus: backendSpy,
      loadTransaction: directSpy,
      nowMs: () => now,
      sleep,
      onUpdate: (snapshot) => updates.push(snapshot),
      ...patch,
      ...extra,
    });
  return { watch, backendSpy, directSpy, updates, sleep };
}

describe("watchTransactionStatus backend loader", () => {
  it("long-polls pending then success and keeps the snapshot shape", async () => {
    const payloads = [
      { status: "pending", resultCodes: { transaction: null, operations: [] }, sources: ["store"] },
      {
        status: "success",
        resultCodes: { transaction: "tx_success", operations: [] },
        sources: ["store", "horizon"],
      },
    ];
    let index = 0;
    const { watch, backendSpy, directSpy, updates } = harness(async () => payloads[index++]);
    const result = await watch();

    expect(result).toEqual({
      hash: HASH,
      explorerUrl: expect.any(String),
      attempts: 2,
      status: "success",
      code: "tx_success",
      operationCodes: [],
    });
    expect(Object.keys(result).sort()).toEqual([
      "attempts",
      "code",
      "explorerUrl",
      "hash",
      "operationCodes",
      "status",
    ]);
    expect(backendSpy).toHaveBeenCalledTimes(2);
    expect(directSpy).not.toHaveBeenCalled();
    expect(updates.length).toBeGreaterThanOrEqual(2);
  });

  it("maps a failed backend status with its operation codes", async () => {
    const { watch } = harness(async () => ({
      status: "failed",
      resultCodes: { transaction: "tx_failed", operations: ["op_underfunded"] },
      sources: ["horizon"],
    }));
    const result = await watch();
    expect(result.status).toBe("failed");
    expect(result.code).toBe("tx_failed");
    expect(result.operationCodes).toEqual(["op_underfunded"]);
  });

  it("falls back to the direct Horizon loader when the backend is unreachable", async () => {
    const unavailable = Object.assign(new Error("backend unreachable"), { backendUnavailable: true });
    const record = {
      hash: HASH,
      successful: true,
      result_codes: { transaction: "tx_success" },
    };
    const { watch, backendSpy, directSpy } = harness(
      async () => { throw unavailable; },
      async () => record,
    );
    const result = await watch();
    expect(result.status).toBe("success");
    expect(result.code).toBe("tx_success");
    expect(backendSpy).toHaveBeenCalledTimes(1);
    expect(directSpy).toHaveBeenCalledTimes(1);
  });

  it("does not fall back on a non-availability backend error", async () => {
    const { watch, directSpy } = harness(async () => {
      const error = new Error("bad hash");
      error.status = 400;
      throw error;
    });
    await expect(watch()).rejects.toThrow("bad hash");
    expect(directSpy).not.toHaveBeenCalled();
  });

  it("treats unknown as pending and returns expired at the deadline", async () => {
    const { watch } = harness(async () => ({
      status: "unknown",
      resultCodes: { transaction: null, operations: [] },
      sources: [],
    }));
    const result = await watch({ deadlineMs: START_MS + 5000 });
    expect(result.status).toBe("expired");
    expect(result.attempts).toBeGreaterThan(0);
  });
});
