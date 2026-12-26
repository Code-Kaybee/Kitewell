// @vitest-environment jsdom
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { expectNoA11yViolations } from "./a11y";
import NetworkHealthPanel from "./NetworkHealthPanel";

const snapshot = {
  status: "ready",
  error: null,
  networkId: "TESTNET",
  report: {
    networkId: "TESTNET",
    sources: [
      { id: "horizon", label: "Horizon", latestLedger: 100, closedAt: "2026-12-24T00:00:10Z", latencyMs: 40, state: "current", failureReason: "" },
      { id: "soroban", label: "Soroban RPC", latestLedger: 90, closedAt: "2026-12-24T00:00:00Z", latencyMs: 55, state: "lagging", failureReason: "10 ledgers behind #100 and 10s behind the newest close." },
      { id: "backend", label: "Backend", latestLedger: null, closedAt: null, latencyMs: 12, state: "unreachable", failureReason: "The backend answered 503." },
    ],
  },
  sources: [],
};

const monitor = {
  getState: () => snapshot,
  subscribe: () => () => {},
  start: () => {},
  stop: () => {},
  refresh: async () => snapshot,
  setNetwork: () => {},
};

describe("NetworkHealthPanel", () => {
  it("compares all three sources with state and reason", () => {
    const html = renderToStaticMarkup(h(NetworkHealthPanel, {
      network: { id: "TESTNET", label: "Testnet" },
      monitor,
      defaultOpen: true,
    }));
    expect(html).toContain("Network health");
    expect(html).toContain("Horizon");
    expect(html).toContain("Soroban RPC");
    expect(html).toContain("Backend");
    expect(html).toContain("#100");
    expect(html).toContain("Lagging");
    expect(html).toContain("Unreachable");
    expect(html).toContain("10 ledgers behind");
    expect(html).toContain("The backend answered 503.");
    expect(html).toContain("5 ledgers or 30 seconds");
  });

  it("is accessible", async () => {
    await expectNoA11yViolations(h(NetworkHealthPanel, {
      network: { id: "TESTNET", label: "Testnet" },
      monitor,
      defaultOpen: true,
    }));
  });
});
