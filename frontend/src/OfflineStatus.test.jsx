// @vitest-environment jsdom
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { expectNoA11yViolations } from "./a11y";
import { ConnectivityBadge, OfflineNotice, UpdatePrompt } from "./OfflineStatus";

const now = Date.parse("2026-12-22T12:00:00Z");
const snapshot = {
  address: "GBDEVU63Y6NTHJQQZIKVTC23NWLQVP3WJ2RI2OTSJTNYOIGICST6DUXR",
  networkId: "TESTNET",
  savedAt: new Date(now - 5 * 60_000).toISOString(),
  balances: [
    { code: "XLM", issuer: null, balance: "100.0000000" },
    { code: "USDC", issuer: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", balance: "5.0000000" },
  ],
};
const html = (node) => renderToStaticMarkup(node);

describe("connectivity badge", () => {
  it("shows nothing online, and the state otherwise", () => {
    expect(html(h(ConnectivityBadge, { phase: "online" }))).toBe("");
    expect(html(h(ConnectivityBadge, { phase: "offline" }))).toContain("Offline");
    expect(html(h(ConnectivityBadge, { phase: "syncing" }))).toContain("Reconnecting");
  });
});

describe("offline notice", () => {
  it("shows nothing while online", () => {
    expect(html(h(OfflineNotice, { phase: "online", tab: "Send", snapshot, networkLabel: "Testnet", now }))).toBe("");
  });

  it("gives the reason actions are disabled and the saved account with its age", () => {
    const text = html(h(OfflineNotice, { phase: "offline", tab: "Send", snapshot, networkLabel: "Testnet", now }));
    expect(text).toContain("Building, signing and submitting are disabled");
    expect(text).toContain("Saved account (read-only)");
    expect(text).toContain("5 minutes ago");
    expect(text).toContain(snapshot.address);
    expect(text).toContain("100.0000000");
    expect(text).toContain("USDC");
  });

  it("says so when nothing was saved for this network", () => {
    const text = html(h(OfflineNotice, { phase: "offline", tab: "Send", snapshot: null, networkLabel: "Futurenet", now }));
    expect(text).toContain("No saved account data for Futurenet");
  });

  it("tells the user on an offline-capable tab that its tools still work", () => {
    const text = html(h(OfflineNotice, { phase: "offline", tab: "Decode", snapshot: null, networkLabel: "Testnet", now }));
    expect(text).toContain("no network are available on this tab");
  });

  it("while reconnecting explains the wait and shows no stale data", () => {
    const text = html(h(OfflineNotice, { phase: "syncing", tab: "Send", snapshot, networkLabel: "Testnet", now }));
    expect(text).toContain("Refreshing your data");
    expect(text).not.toContain("Saved account");
  });

  it("is accessible", async () => {
    await expectNoA11yViolations(h(OfflineNotice, { phase: "offline", tab: "Send", snapshot, networkLabel: "Testnet", now }));
    await expectNoA11yViolations(h(OfflineNotice, { phase: "offline", tab: "Send", snapshot: null, networkLabel: "Testnet", now }));
  });
});

describe("update prompt", () => {
  it("is hidden until a release is waiting", () => {
    expect(html(h(UpdatePrompt, { ready: false }))).toBe("");
  });

  it("warns that updating reloads and offers both answers", () => {
    const text = html(h(UpdatePrompt, { ready: true, onUpdate: () => {}, onLater: () => {} }));
    expect(text).toContain("reloads the page");
    expect(text).toContain("Update now");
    expect(text).toContain("Later");
  });

  it("is accessible", async () => {
    await expectNoA11yViolations(h(UpdatePrompt, { ready: true, onUpdate: () => {}, onLater: () => {} }));
  });
});
