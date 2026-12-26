import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifySources,
  createNetworkHealthMonitor,
  probeNetworkHealth,
} from "./networkHealth";

const NETWORK = {
  id: "TESTNET",
  label: "Testnet",
  horizonUrl: "https://horizon.test",
  rpcUrl: "https://rpc.test",
};
const BACKEND = "https://backend.test";
const epoch = (iso) => Date.parse(iso) / 1000;

function json(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}

function makeFetch({ horizon, soroban, backend } = {}) {
  return async (url) => {
    if (String(url).includes("/ledgers")) {
      if (horizon) return horizon();
      return json({ _embedded: { records: [{ sequence: 100, closed_at: "2026-12-24T00:00:10Z" }] } });
    }
    if (String(url) === NETWORK.rpcUrl) {
      if (soroban) return soroban();
      return json({ result: { sequence: 100, closeTime: epoch("2026-12-24T00:00:10Z") } });
    }
    if (String(url).endsWith("/health")) {
      if (backend) return backend();
      return json({ ok: true, network: "TESTNET" });
    }
    throw new Error(`unexpected ${url}`);
  };
}

function clock() {
  let value = 0;
  return () => {
    value += 5;
    return value;
  };
}

async function probe(fetchImpl, extra = {}) {
  return probeNetworkHealth({
    network: NETWORK,
    backendBase: BACKEND,
    fetchImpl,
    now: clock(),
    timeoutMs: 0,
    ...extra,
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("network health probe", () => {
  it("reports current sources when all ledgers agree", async () => {
    const report = await probe(makeFetch());
    expect(report.sources.map((source) => source.id)).toEqual(["horizon", "soroban", "backend"]);
    expect(report.sources[0].latestLedger).toBe(100);
    expect(report.sources[1].latestLedger).toBe(100);
    expect(report.sources[2].latestLedger).toBeNull();
    expect(report.sources.every((source) => source.state === "current")).toBe(true);
    expect(report.sources[0].latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("marks a source lagging by ledger count", async () => {
    const report = await probe(makeFetch({
      horizon: () => json({ _embedded: { records: [{ sequence: 100, closed_at: "2026-12-24T00:00:10Z" }] } }),
      soroban: () => json({ result: { sequence: 90, closeTime: epoch("2026-12-24T00:00:10Z") } }),
    }));
    const soroban = report.sources.find((source) => source.id === "soroban");
    expect(soroban.state).toBe("lagging");
    expect(soroban.ledgerLag).toBe(10);
    expect(soroban.failureReason).toContain("10 ledgers behind");
  });

  it("marks a source lagging by ledger close time, not the browser clock", async () => {
    const report = await probe(makeFetch({
      horizon: () => json({ _embedded: { records: [{ sequence: 100, closed_at: "2026-12-24T00:01:00Z" }] } }),
      soroban: () => json({ result: { sequence: 100, closeTime: epoch("2026-12-24T00:00:00Z") } }),
    }));
    const soroban = report.sources.find((source) => source.id === "soroban");
    expect(soroban.ledgerLag).toBe(0);
    expect(soroban.secondsLag).toBe(60);
    expect(soroban.state).toBe("lagging");
  });

  it("notes an RPC that is ahead of Horizon", async () => {
    const report = await probe(makeFetch({
      horizon: () => json({ _embedded: { records: [{ sequence: 100, closed_at: "2026-12-24T00:00:10Z" }] } }),
      soroban: () => json({ result: { sequence: 110, closeTime: epoch("2026-12-24T00:00:10Z") } }),
    }));
    const soroban = report.sources.find((source) => source.id === "soroban");
    expect(soroban.state).toBe("current");
    expect(soroban.aheadOfHorizon).toBe(true);
    expect(soroban.failureReason).toContain("events may not be available");
  });

  it("marks unreachable sources with a reason", async () => {
    const report = await probe(makeFetch({
      horizon: () => { throw new Error("horizon down"); },
      soroban: () => json({ error: "rpc failed" }, 500),
    }));
    const horizon = report.sources.find((source) => source.id === "horizon");
    const soroban = report.sources.find((source) => source.id === "soroban");
    const backend = report.sources.find((source) => source.id === "backend");
    expect(horizon.state).toBe("unreachable");
    expect(horizon.failureReason).toContain("horizon down");
    expect(soroban.state).toBe("unreachable");
    expect(soroban.failureReason).toContain("500");
    expect(backend.state).toBe("current");
  });

  it("times out a slow probe", async () => {
    vi.useFakeTimers();
    const hanging = (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
        );
      });
    const promise = probeNetworkHealth({
      network: NETWORK,
      backendBase: BACKEND,
      fetchImpl: hanging,
      now: clock(),
      timeoutMs: 100,
    });
    await vi.advanceTimersByTimeAsync(200);
    const report = await promise;
    expect(report.sources.every((source) => source.state === "unreachable")).toBe(true);
    expect(report.sources[0].failureReason).toContain("timed out");
  });

  it("cancels a probe through the caller signal", async () => {
    const hanging = (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
        );
      });
    const controller = new AbortController();
    const promise = probeNetworkHealth({
      network: NETWORK,
      backendBase: BACKEND,
      fetchImpl: hanging,
      now: clock(),
      timeoutMs: 5000,
      signal: controller.signal,
    });
    controller.abort();
    const report = await promise;
    expect(report.sources.every((source) => source.state === "unreachable")).toBe(true);
    expect(report.sources[0].failureReason).toContain("cancelled");
  });

  it("does not compare a backend from another network as if it shared ledgers", async () => {
    const report = await probe(makeFetch({
      backend: () => json({ ok: true, network: "FUTURENET" }),
    }));
    const backend = report.sources.find((source) => source.id === "backend");
    expect(backend.state).toBe("current");
    expect(backend.latestLedger).toBeNull();
    expect(backend.network).toBe("FUTURENET");
    expect(backend.failureReason).toContain("reachability only");
  });

  it("classifies without a browser clock", () => {
    const sources = classifySources([
      { id: "horizon", latestLedger: 100, closedAt: "2026-12-24T00:00:10Z" },
      { id: "soroban", latestLedger: 99, closedAt: "2026-12-24T00:00:05Z" },
      { id: "backend", latestLedger: null, closedAt: null, reason: "reachability only" },
    ]);
    expect(sources[0].state).toBe("current");
    expect(sources[1].state).toBe("current");
    expect(sources[2].state).toBe("current");
  });
});

function fakeVisibility(state = "visible") {
  const listeners = new Map();
  return {
    visibilityState: state,
    addEventListener(type, handler) {
      const set = listeners.get(type) ?? new Set();
      set.add(handler);
      listeners.set(type, set);
    },
    removeEventListener(type, handler) {
      listeners.get(type)?.delete(handler);
    },
    set(next) {
      this.visibilityState = next;
      for (const handler of [...(listeners.get("visibilitychange") ?? [])]) handler();
    },
    get listenerCount() {
      return [...listeners.values()].reduce((sum, set) => sum + set.size, 0);
    },
  };
}

describe("network health monitor", () => {
  it("polls only while started, suspends while hidden and cleans up", async () => {
    vi.useFakeTimers();
    const visibility = fakeVisibility();
    const calls = [];
    const monitor = createNetworkHealthMonitor({
      pollMs: 1000,
      visibilityTarget: visibility,
      probe: async ({ network }) => {
        calls.push(network.id);
        return { networkId: network.id, sources: [] };
      },
    });

    monitor.start({ network: NETWORK });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(2);

    visibility.set("hidden");
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toHaveLength(2);

    visibility.set("visible");
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(3);

    monitor.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toHaveLength(3);
    expect(visibility.listenerCount).toBe(0);
  });

  it("starts paused when the document is already hidden", async () => {
    vi.useFakeTimers();
    const visibility = fakeVisibility("hidden");
    const probe = vi.fn(async () => ({ networkId: "TESTNET", sources: [] }));
    const monitor = createNetworkHealthMonitor({ pollMs: 1000, visibilityTarget: visibility, probe });
    monitor.start({ network: NETWORK });
    await vi.advanceTimersByTimeAsync(0);
    expect(probe).not.toHaveBeenCalled();
    visibility.set("visible");
    await vi.advanceTimersByTimeAsync(0);
    expect(probe).toHaveBeenCalledTimes(1);
    monitor.stop();
  });

  it("aborts an in-flight probe and restarts when the network changes", async () => {
    vi.useFakeTimers();
    const visibility = fakeVisibility();
    const signals = [];
    const monitor = createNetworkHealthMonitor({
      pollMs: 1000,
      visibilityTarget: visibility,
      probe: async ({ network, signal }) => {
        signals.push({ network: network.id, signal });
        return { networkId: network.id, sources: [] };
      },
    });
    monitor.start({ network: NETWORK });
    await vi.advanceTimersByTimeAsync(0);
    monitor.setNetwork({ ...NETWORK, id: "FUTURENET" });
    await vi.advanceTimersByTimeAsync(0);
    expect(signals[0].network).toBe("TESTNET");
    expect(signals[0].signal.aborted).toBe(true);
    expect(signals.at(-1).network).toBe("FUTURENET");
    monitor.stop();
  });

  it("reprobes when a custom network keeps its id but changes URLs", async () => {
    vi.useFakeTimers();
    const visibility = fakeVisibility();
    const urls = [];
    const monitor = createNetworkHealthMonitor({
      pollMs: 1000,
      visibilityTarget: visibility,
      probe: async ({ network }) => {
        urls.push(network.horizonUrl);
        return { networkId: network.id, sources: [] };
      },
    });
    const first = { id: "CUSTOM", horizonUrl: "https://one.example", rpcUrl: "https://one.example/rpc" };
    monitor.start({ network: first });
    await vi.advanceTimersByTimeAsync(0);
    expect(urls).toEqual(["https://one.example"]);
    monitor.setNetwork({ ...first, horizonUrl: "https://two.example" });
    await vi.advanceTimersByTimeAsync(0);
    expect(urls).toEqual(["https://one.example", "https://two.example"]);
    monitor.stop();
  });
});
