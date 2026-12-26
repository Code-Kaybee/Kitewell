import { describe, expect, it } from "vitest";
import {
  createCapabilityProbe,
  networkMismatchReason,
} from "./capabilities";

const API = "http://backend.test";

function json(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
    body: { cancel: async () => {} },
  };
}

function notJson(status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => { throw new Error("not json"); },
    body: { cancel: async () => {} },
  };
}

function makeFetch({
  health = () => json({ ok: true, service: "kitewell-backend", network: "TESTNET" }),
  network = () => json({ network: "TESTNET", contract: { kitewell: "CCONTRACT", status: "configured" } }),
  registry = () => json({ contractId: "CCONTRACT" }),
  stream = () => json({}, 400),
  onCall,
} = {}) {
  return async (url, init) => {
    onCall?.(String(url), init);
    if (String(url).endsWith("/health")) return health();
    if (String(url).includes("/api/network")) return network();
    if (String(url).includes("/api/registry")) return registry();
    if (String(url).includes("/api/stream")) return stream();
    throw new Error(`unexpected ${url}`);
  };
}

function probeWith(fetchImpl, overrides = {}) {
  let clock = 1000;
  const scheduled = [];
  const probe = createCapabilityProbe({
    fetchImpl,
    apiBase: API,
    ttlMs: 1000,
    backoffMs: 1000,
    maxBackoffMs: 30000,
    routeTimeoutMs: 0,
    now: () => clock,
    setTimeoutFn: (fn, ms) => {
      scheduled.push({ fn, ms });
      return { unref() {} };
    },
    clearTimeoutFn: () => {},
    ...overrides,
  });
  return { probe, scheduled, tick: (ms) => { clock += ms; } };
}

describe("capability probe", () => {
  it("records a fully capable backend", async () => {
    const { probe } = probeWith(makeFetch());
    const state = await probe.refresh({ networkId: "TESTNET" });
    expect(state.status).toBe("full");
    expect(state.backendReachable).toBe(true);
    expect(state.networkId).toBe("TESTNET");
    expect(state.contract.configured).toBe(true);
    expect(state.routes.registry).toBe("available");
    expect(state.routes.stream).toBe("available");
    expect(probe.can("account", { networkId: "TESTNET" })).toBe(true);
    expect(probe.can("payments", { networkId: "TESTNET" })).toBe(true);
    expect(probe.can("registry", { networkId: "TESTNET" })).toBe(true);
    expect(probe.can("stream", { networkId: "TESTNET" })).toBe(true);
  });

  it("reports partial when the registry route is missing", async () => {
    const { probe } = probeWith(makeFetch({ registry: () => json({ error: "not found" }, 404) }));
    const state = await probe.refresh({ networkId: "TESTNET" });
    expect(state.status).toBe("partial");
    expect(state.routes.registry).toBe("missing");
    expect(probe.can("registry", { networkId: "TESTNET" })).toBe(false);
    expect(probe.can("account", { networkId: "TESTNET" })).toBe(true);
    expect(probe.reason("registry")).toContain("registry route");
  });

  it("reports partial when the stream route is missing", async () => {
    const { probe } = probeWith(makeFetch({ stream: () => json({}, 404) }));
    const state = await probe.refresh({ networkId: "TESTNET" });
    expect(state.routes.stream).toBe("missing");
    expect(probe.can("stream", { networkId: "TESTNET" })).toBe(false);
  });

  it("reports offline when the backend cannot be reached", async () => {
    const { probe } = probeWith(makeFetch({ health: () => { throw new Error("network down"); } }));
    const state = await probe.refresh({ networkId: "TESTNET" });
    expect(state.status).toBe("offline");
    expect(state.backendReachable).toBe(false);
    expect(probe.can("account", { networkId: "TESTNET" })).toBe(false);
    expect(state.reason).toContain("network down");
  });

  it("treats a non-JSON proxy response as offline", async () => {
    const { probe } = probeWith(makeFetch({ health: () => notJson() }));
    const state = await probe.refresh({ networkId: "TESTNET" });
    expect(state.status).toBe("offline");
    expect(state.reason).toContain("non-JSON");
  });

  it("disables backend reads when the backend does not serve the network", async () => {
    const { probe } = probeWith(makeFetch({
      network: () => json({ error: "Unsupported network" }, 400),
    }));
    const state = await probe.refresh({ networkId: "CUSTOM" });
    expect(state.supported).toBe(false);
    expect(state.status).toBe("partial");
    expect(probe.can("account", { networkId: "CUSTOM" })).toBe(false);
    expect(networkMismatchReason({
      supported: false,
      requestedNetworkId: "CUSTOM",
    })).toContain("does not serve CUSTOM");
  });

  it("disables backend account reads when the network route is missing", async () => {
    const { probe } = probeWith(makeFetch({ network: () => json({ error: "no route" }, 404) }));
    const state = await probe.refresh({ networkId: "TESTNET" });
    expect(state.routes.network).toBe("missing");
    expect(state.routes.account).toBe("unknown");
    expect(probe.can("account", { networkId: "TESTNET" })).toBe(false);
  });

  it("disables the registry when no contract is configured", async () => {
    const { probe } = probeWith(makeFetch({
      network: () => json({ network: "TESTNET", contract: { kitewell: null, status: "not_deployed" } }),
    }));
    const state = await probe.refresh({ networkId: "TESTNET" });
    expect(state.contract.configured).toBe(false);
    expect(probe.can("registry", { networkId: "TESTNET" })).toBe(false);
    expect(probe.reason("registry")).toContain("contract is configured");
  });

  it("does not reuse a cached result for a different network", async () => {
    const { probe } = probeWith(makeFetch());
    await probe.refresh({ networkId: "TESTNET" });
    expect(probe.can("account", { networkId: "FUTURENET" })).toBe(false);
  });

  it("caches briefly and refreshes after a failure", async () => {
    let calls = 0;
    let healthy = false;
    const fetchImpl = makeFetch({
      health: () => {
        calls += 1;
        if (!healthy) throw new Error("offline");
        return json({ ok: true, network: "TESTNET" });
      },
    });
    const { probe } = probeWith(fetchImpl);
    const first = await probe.refresh({ networkId: "TESTNET" });
    expect(first.status).toBe("offline");
    expect(first.failures).toBe(1);
    await probe.refresh({ networkId: "TESTNET" });
    expect(calls).toBe(1); // cached failure within the TTL

    healthy = true;
    const recovered = await probe.refresh({ networkId: "TESTNET", force: true });
    expect(recovered.status).toBe("full");
    expect(recovered.failures).toBe(0);
    expect(calls).toBe(2);
  });

  it("schedules a bounded backoff after a failed probe", async () => {
    const { probe, scheduled } = probeWith(makeFetch({
      health: () => { throw new Error("offline"); },
    }));
    await probe.refresh({ networkId: "TESTNET" });
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].ms).toBeGreaterThanOrEqual(1000);
    expect(scheduled[0].ms).toBeLessThanOrEqual(30000);
  });

  it("marks the cache stale after a feature reports a failure", async () => {
    const { probe } = probeWith(makeFetch());
    const state = await probe.refresh({ networkId: "TESTNET" });
    const epoch = state.epoch;
    probe.recordFailure(new Error("read failed"));
    const next = probe.getState();
    expect(next.checkedAt).toBeNull();
    expect(next.failures).toBe(1);
    expect(next.epoch).toBe(epoch);
  });

  it("ignores a stale in-flight probe when the network changes", async () => {
    let releaseFirst;
    let first = true;
    const fetchImpl = makeFetch({
      health: () => {
        if (first) {
          first = false;
          return new Promise((resolve) => {
            releaseFirst = () => resolve(json({ ok: true, network: "TESTNET" }));
          });
        }
        return json({ ok: true, network: "FUTURENET" });
      },
      network: () => json({ network: "FUTURENET", contract: { kitewell: "CCONTRACT", status: "configured" } }),
    });
    const { probe } = probeWith(fetchImpl);
    const firstProbe = probe.refresh({ networkId: "TESTNET" });
    const secondProbe = probe.refresh({ networkId: "FUTURENET" });
    releaseFirst();
    await Promise.all([firstProbe, secondProbe]);
    const state = probe.getState();
    expect(state.requestedNetworkId).toBe("FUTURENET");
    expect(state.networkId).toBe("FUTURENET");
    expect(probe.can("account", { networkId: "TESTNET" })).toBe(false);
  });

  it("is optimistic before the first probe", () => {
    const { probe } = probeWith(makeFetch());
    expect(probe.can("account")).toBe(true);
  });

  it("reports network disagreement once", () => {
    expect(networkMismatchReason({
      backendNetworkId: "FUTURENET",
      requestedNetworkId: "TESTNET",
    })).toContain("reported FUTURENET");
    expect(networkMismatchReason({
      walletPassphrase: "Test SDF Network ; September 2015",
      activePassphrase: "Public Global Stellar Network ; September 2015",
    })).toContain("Freighter");
  });
});
