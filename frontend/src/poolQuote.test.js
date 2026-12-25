import { describe, expect, it } from "vitest";
import {
  deriveLiquidityPoolId,
  minimumWithdrawalAmounts,
  poolPriceBounds,
  quotePoolDeposit,
  quoteInitialPoolDeposit,
  quotePoolWithdrawal,
  realizedLiquidityAmounts,
} from "./poolQuote";

const ISSUER = "GAWU5QOHUDUU7OHTZM3SSFZGXM3DEGNTTSPLHHT67WN2UVKCYNERQHEW";
const POOL = {
  total_shares: "100.0000000",
  reserves: [
    { asset: "native", balance: "200.0000000" },
    { asset: `USD:${ISSUER}`, balance: "400.0000000" },
  ],
};

describe("liquidity pool quotes", () => {
  it("derives the pool ID independent of input asset order", () => {
    const native = { isNative: true };
    const usd = { isNative: false, code: "USD", issuer: ISSUER };
    expect(deriveLiquidityPoolId(native, usd)).toBe(
      deriveLiquidityPoolId(usd, native)
    );
    expect(deriveLiquidityPoolId(native, usd)).toBe(
      "2904a7541fff87029d98118bc21d9a65dd3a4ccc6e3985f5499e558660c5dcdc"
    );
  });

  it("quotes proportional deposits from either input side with stroop rounding", () => {
    expect(quotePoolDeposit(POOL, "A", "20")).toEqual({
      emptyPool: false,
      amountA: "20.0000000",
      amountB: "40.0000000",
      shares: "10.0000000",
      ownershipPercent: "9.09",
    });
    expect(quotePoolDeposit(POOL, "B", "40").amountA).toBe("20.0000000");
  });

  it("quotes withdrawals and slippage minimums using integer amounts", () => {
    expect(quotePoolWithdrawal(POOL, "25")).toEqual({
      amountA: "50.0000000",
      amountB: "100.0000000",
    });
    expect(minimumWithdrawalAmounts(POOL, "25", 100)).toEqual({
      minAmountA: "49.5000000",
      minAmountB: "99.0000000",
    });
  });

  it("maps realized Horizon reserve amounts by canonical asset", () => {
    expect(
      realizedLiquidityAmounts(
        {
          type: "liquidity_pool_deposit",
          reserves_deposited: [
            { asset: `USD:${ISSUER}`, amount: "2.0000000" },
            { asset: "native", amount: "3.0000000" },
          ],
          shares_received: "1.5000000",
        },
        "deposit",
        { isNative: true },
        { code: "USD", issuer: ISSUER }
      )
    ).toEqual({
      amountA: "3.0000000",
      amountB: "2.0000000",
      shares: "1.5000000",
    });
  });

  it("maps realized withdrawal reserves and redeemed shares", () => {
    expect(
      realizedLiquidityAmounts(
        {
          type: "liquidity_pool_withdraw",
          reserves_received: [
            { asset: "native", amount: "3.0000000" },
            { asset: `USD:${ISSUER}`, amount: "2.0000000" },
          ],
          shares: "1.5000000",
        },
        "withdraw",
        { isNative: true },
        { code: "USD", issuer: ISSUER }
      )
    ).toEqual({
      amountA: "3.0000000",
      amountB: "2.0000000",
      shares: "1.5000000",
    });
  });

  it("derives price bounds from the current reserve ratio", () => {
    expect(poolPriceBounds(POOL, 100)).toEqual({
      minPrice: "0.4950000",
      maxPrice: "0.5050000",
    });
  });

  it("quotes the initial pool share issuance from the product square root", () => {
    expect(quoteInitialPoolDeposit("4", "9")).toEqual({
      emptyPool: true,
      amountA: "4.0000000",
      amountB: "9.0000000",
      shares: "6.0000000",
      ownershipPercent: "100.00",
    });
  });
});
