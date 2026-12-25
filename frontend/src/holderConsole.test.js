import { describe, expect, it } from "vitest";
import {
  buildHolderCsv,
  circulatingHolderSupply,
  filterAndSortHolders,
  holderAuthorizationState,
  holderTotals,
  validateHolderClawbackAmount,
} from "./holderConsole";

const holders = [
  {
    assetCode: "USD",
    holder: "G2",
    balance: "4.0000000",
    isAuthorized: true,
    isClawbackEnabled: true,
    sponsor: 'G"sponsor',
  },
  {
    assetCode: "USD",
    holder: "G1",
    balance: "0.0000000",
    isAuthorized: false,
    isAuthorizedToMaintainLiabilities: true,
  },
  {
    assetCode: "EUR",
    holder: "G3",
    balance: "1.5000000",
    isAuthorized: false,
    isAuthorizedToMaintainLiabilities: false,
  },
];

describe("holder console helpers", () => {
  it("distinguishes fully-authorized, maintain-liabilities and frozen trustlines", () => {
    expect(holders.map(holderAuthorizationState)).toEqual([
      "authorized",
      "maintain-liabilities",
      "frozen",
    ]);
  });

  it("filters by authorization and sorts balances without floating-point rounding", () => {
    expect(
      filterAndSortHolders(holders, { state: "awaiting" }).map((row) => row.holder)
    ).toEqual([]);
    expect(
      filterAndSortHolders(holders, { state: "frozen", balanceOrder: "desc" }).map(
        (row) => row.holder
      )
    ).toEqual(["G3"]);
    expect(
      filterAndSortHolders(holders, { state: "all", search: "eur" }).map(
        (row) => row.assetCode
      )
    ).toEqual(["EUR"]);
    expect(
      filterAndSortHolders(holders, { state: "non-zero" }).map(
        (row) => row.holder
      )
    ).toEqual(["G2", "G3"]);
  });

  it("computes totals by state and quotes CSV cells", () => {
    expect(holderTotals(holders)).toEqual({
      authorized: "4.0000000",
      "maintain-liabilities": "0.0000000",
      frozen: "1.5000000",
      unknown: "0.0000000",
    });
    expect(circulatingHolderSupply(holders)).toBe("4.0000000");
    expect(buildHolderCsv([holders[0]])).toContain('"G""sponsor"');
    expect(buildHolderCsv([holders[0]])).toContain('"authorized"');
  });

  it("prevents clawbacks from exceeding a holder's spendable balance", () => {
    const holder = {
      holder: "Gholder",
      balance: "10.0000000",
      sellingLiabilities: "2.0000000",
    };
    expect(validateHolderClawbackAmount(holder, "8")).toBe("8.0000000");
    expect(() => validateHolderClawbackAmount(holder, "8.0000001")).toThrow(
      "selling liabilities uncovered"
    );
    expect(() => validateHolderClawbackAmount(holder, "10.0000001")).toThrow(
      "exceeds Gholder's balance"
    );
  });
});
