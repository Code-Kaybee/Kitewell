// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { describe, expect, it } from "vitest";
import { expectNoA11yViolations, renderElement } from "./a11y";
import BalanceHistoryChart from "./BalanceHistoryChart.jsx";

const DATA = {
  asset: "native",
  interval: "day",
  from: "2026-01-01T00:00:00Z",
  to: "2026-01-04T00:00:00Z",
  points: [
    { ledger: 1, closedAt: "2026-01-01T00:00:00Z", balance: "10.0000000" },
    { ledger: 2, closedAt: "2026-01-02T00:00:00Z", balance: null, break: true, reason: "history_gap" },
    { ledger: 3, closedAt: "2026-01-03T00:00:00Z", balance: "12.0000000" },
    { ledger: 4, closedAt: "2026-01-04T00:00:00Z", balance: "12.0000000" },
  ],
  series: [],
  gap: { from: "2026-01-01T00:00:00Z", to: "2026-01-02T00:00:00Z", reason: "horizon_history" },
  earliestTrustworthy: { ledger: 1, closedAt: "2026-01-02T00:00:00Z", balance: "10.0000000" },
  warning: null,
};

describe("BalanceHistoryChart", () => {
  it("renders the SVG chart, reserve line, gap shading and table view", async () => {
    const { container, unmount } = await renderElement(
      h(BalanceHistoryChart, {
        data: DATA,
        reserve: "2.0000000",
        assetLabel: "XLM",
      })
    );

    const svg = container.querySelector("svg.balance-chart");
    expect(svg).toBeTruthy();
    expect(svg.getAttribute("role")).toBe("img");
    expect(svg.getAttribute("aria-label")).toContain("XLM");
    expect(container.querySelector(".balance-chart__reserve")).toBeTruthy();
    expect(container.querySelector(".balance-chart__gap")).toBeTruthy();
    expect(container.querySelectorAll(".balance-chart__line").length).toBe(2);
    expect(container.textContent).toContain("Horizon history starts at");

    const tableButton = [...container.querySelectorAll("button")].find(
      (button) => button.textContent.trim() === "Table view"
    );
    await act(async () => tableButton.click());
    const table = container.querySelector("table.balance-history__table");
    expect(table).toBeTruthy();
    expect(table.querySelectorAll("tbody tr").length).toBe(4);
    expect(table.textContent).toContain("No Horizon history");
    expect(table.textContent).toContain("12.0000000");
    await unmount();
  });

  it("has no basic axe violations", async () => {
    const rendered = await expectNoA11yViolations(
      h(BalanceHistoryChart, { data: DATA, reserve: "2.0000000", assetLabel: "XLM" }),
      { name: "BalanceHistoryChart" }
    );
    await rendered.unmount();
  });
});
