import { describe, expect, it } from "vitest";
import {
  comparePathQuotes,
  isPathQuoteFresh,
  isPathQuoteWithinBound,
  pathPaymentBoundFromQuote,
} from "./pathPaymentQuote";

describe("path-payment quote bounds", () => {
  it("rounds strict-send minimums down to stroops", () => {
    expect(
      pathPaymentBoundFromQuote({
        mode: "strictSend",
        destinationAmount: "9.9999999",
        toleranceBps: 1,
      })
    ).toBe("9.9989999");
  });

  it("rounds strict-receive maximums up to stroops", () => {
    expect(
      pathPaymentBoundFromQuote({
        mode: "strictReceive",
        sourceAmount: "10.0000001",
        toleranceBps: 1,
      })
    ).toBe("10.0010002");
  });

  it("rejects bounds that round to zero and tolerances over 100 percent", () => {
    expect(() =>
      pathPaymentBoundFromQuote({
        mode: "strictSend",
        destinationAmount: "0.0000001",
        toleranceBps: 10_000,
      })
    ).toThrow(/amount zero/);
    expect(() =>
      pathPaymentBoundFromQuote({
        mode: "strictReceive",
        sourceAmount: "1",
        toleranceBps: 10_001,
      })
    ).toThrow(/between 0 and 100 percent/);
  });

  it("checks movement against the old route bound exactly", () => {
    expect(
      isPathQuoteWithinBound("strictSend", { destinationAmount: "9.5" }, "9.5")
    ).toBe(true);
    expect(
      isPathQuoteWithinBound("strictReceive", { sourceAmount: "10.1" }, "10")
    ).toBe(false);
  });

  it("rejects expired or future-dated quotes", () => {
    expect(isPathQuoteFresh({ fetchedAt: 90_000 }, 100_000, 10_000)).toBe(true);
    expect(isPathQuoteFresh({ fetchedAt: 89_999 }, 100_000, 10_000)).toBe(false);
    expect(isPathQuoteFresh({ fetchedAt: 100_001 }, 100_000, 10_000)).toBe(false);
  });

  it("orders the best effective rate first and then prefers fewer hops", () => {
    const direct = {
      sourceAmount: "10",
      destinationAmount: "9",
      path: [],
    };
    const better = {
      sourceAmount: "10",
      destinationAmount: "9.5",
      path: [{ code: "USD", issuer: "G" }],
    };
    expect(comparePathQuotes(better, direct, "strictSend")).toBeLessThan(0);
    expect(comparePathQuotes(direct, { ...direct, path: [{ code: "USD" }] }, "strictSend"))
      .toBeLessThan(0);
  });
});
