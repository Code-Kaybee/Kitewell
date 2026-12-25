import { describe, expect, it } from "vitest";
import { buildBalanceHistoryChart, labelEffect } from "./accountEffects";

describe("buildBalanceHistoryChart", () => {
  it("breaks the line at null points and returns gap shading and a reserve line", () => {
    const chart = buildBalanceHistoryChart({
      points: [
        { ledger: 1, closedAt: "2026-01-01T00:00:00Z", balance: "10.0000000" },
        { ledger: 2, closedAt: "2026-01-02T00:00:00Z", balance: null, break: true, reason: "trustline_removed" },
        { ledger: 3, closedAt: "2026-01-03T00:00:00Z", balance: "12.5000000" },
        { ledger: 4, closedAt: "2026-01-04T00:00:00Z", balance: "12.5000000" },
      ],
      reserve: "2.0000000",
      gap: { from: "2026-01-01T00:00:00Z", to: "2026-01-02T00:00:00Z", reason: "horizon_history" },
      from: "2026-01-01T00:00:00Z",
      to: "2026-01-04T00:00:00Z",
    });

    expect(chart.segments.length).toBe(2);
    expect(chart.points).toHaveLength(3);
    expect(chart.reserveY).not.toBeNull();
    expect(chart.gapRects.length).toBeGreaterThan(0);
    expect(chart.latest.point.balance).toBe("12.5000000");
    expect(chart.max).toBeGreaterThan(chart.min);
  });

  it("uses exact stroop comparisons for large balances", () => {
    const chart = buildBalanceHistoryChart({
      points: [
        { closedAt: "2026-01-01T00:00:00Z", balance: "100000000000.0000001" },
        { closedAt: "2026-01-02T00:00:00Z", balance: "100000000000.0000002" },
      ],
      from: "2026-01-01T00:00:00Z",
      to: "2026-01-02T00:00:00Z",
    });
    expect(chart.segments[0].points[0].y).not.toBe(chart.segments[0].points[1].y);
    expect(chart.max).not.toBe(chart.min);
  });
});

describe("balance-history effect labels", () => {
  it("labels the newly supported effect types", () => {
    expect(labelEffect({ type: "clawback", amount: "2.0000000", asset_type: "native" }).label)
      .toBe("Clawback 2.0000000 XLM");
    expect(labelEffect({ type: "account_created", starting_balance: "100.0000000" }).label)
      .toBe("Account created with 100.0000000 XLM");
    expect(labelEffect({ type: "claimable_balance_claimed", amount: "5.0000000", asset: "USDC:GISSUER" }).label)
      .toBe("Claimable balance claimed 5.0000000 USDC:GISSUER");
  });
});
