// @vitest-environment jsdom
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { expectNoA11yViolations } from "./a11y";
import CapabilityStatusChip from "./CapabilityStatusChip";

function fakeProbe(state) {
  const snapshot = {
    status: "unknown",
    backendReachable: null,
    requestedNetworkId: "TESTNET",
    networkId: "TESTNET",
    supported: true,
    reason: "",
    ...state,
  };
  return {
    getState: () => snapshot,
    subscribe: () => () => {},
    refresh: async () => snapshot,
  };
}

describe("CapabilityStatusChip", () => {
  it("shows connected, partial and offline states", () => {
    expect(renderToStaticMarkup(h(CapabilityStatusChip, { probe: fakeProbe({ status: "full", backendReachable: true }) })))
      .toContain("Backend connected");
    expect(renderToStaticMarkup(h(CapabilityStatusChip, { probe: fakeProbe({ status: "partial", backendReachable: true }) })))
      .toContain("Backend partial");
    expect(renderToStaticMarkup(h(CapabilityStatusChip, { probe: fakeProbe({ status: "offline", backendReachable: false }) })))
      .toContain("Backend offline");
  });

  it("exposes the reason on focus and hover", () => {
    const html = renderToStaticMarkup(h(CapabilityStatusChip, {
      probe: fakeProbe({ status: "offline", backendReachable: false, reason: "The backend is offline." }),
    }));
    expect(html).toContain('title="The backend is offline."');
    expect(html).toContain('aria-label="Backend offline. The backend is offline."');
    expect(html).toContain('tabindex="0"');
  });

  it("explains a wallet network mismatch", () => {
    const html = renderToStaticMarkup(h(CapabilityStatusChip, {
      walletPassphrase: "Test SDF Network ; September 2015",
      activePassphrase: "Public Global Stellar Network ; September 2015",
      probe: fakeProbe({ status: "full", backendReachable: true }),
    }));
    expect(html).toContain("Freighter is on a different network");
  });

  it("is accessible", async () => {
    await expectNoA11yViolations(h(CapabilityStatusChip, {
      probe: fakeProbe({ status: "partial", backendReachable: true, reason: "Some routes are missing." }),
    }));
  });
});
