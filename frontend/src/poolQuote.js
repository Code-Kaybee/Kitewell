import {
  Asset,
  getLiquidityPoolId,
  LiquidityPoolFeeV18,
} from "@stellar/stellar-sdk";
import { buildAsset } from "./stellar";

const STROOPS = 10_000_000n;
const BASIS_POINTS = 10_000n;

function toStroops(value, label) {
  const text = String(value ?? "").trim();
  if (!/^\d+(?:\.\d{1,7})?$/.test(text)) {
    throw new Error(`${label} must be a non-negative number with up to 7 decimals.`);
  }
  const [whole, fraction = ""] = text.split(".");
  return BigInt(whole) * STROOPS + BigInt(fraction.padEnd(7, "0"));
}

function fromStroops(value) {
  return `${value / STROOPS}.${String(value % STROOPS).padStart(7, "0")}`;
}

function ceilDivide(numerator, denominator) {
  return (numerator + denominator - 1n) / denominator;
}

function integerSquareRoot(value) {
  if (value < 2n) return value;
  let current = value;
  let next = (current + 1n) / 2n;
  while (next < current) {
    current = next;
    next = (current + value / current) / 2n;
  }
  return current;
}

function toleranceValue(value) {
  const tolerance = Number(value);
  if (!Number.isInteger(tolerance) || tolerance < 0 || tolerance > 10_000) {
    throw new Error("Slippage tolerance must be between 0 and 100 percent.");
  }
  return BigInt(tolerance);
}

function poolAmounts(pool) {
  if (!Array.isArray(pool?.reserves) || pool.reserves.length !== 2) {
    throw new Error("Pool must contain exactly two reserves.");
  }
  return {
    reserveA: toStroops(pool.reserves[0].balance, "Reserve A"),
    reserveB: toStroops(pool.reserves[1].balance, "Reserve B"),
    totalShares: toStroops(pool.total_shares, "Total shares"),
  };
}

export function deriveLiquidityPoolId(assetOne, assetTwo) {
  const first = buildAsset(assetOne);
  const second = buildAsset(assetTwo);
  if (first.equals(second)) {
    throw new Error("Choose two different assets for the liquidity pool.");
  }
  const [assetA, assetB] =
    Asset.compare(first, second) < 0 ? [first, second] : [second, first];
  return getLiquidityPoolId("constant_product", {
    assetA,
    assetB,
    fee: LiquidityPoolFeeV18,
  }).toString("hex");
}

/**
 * Quote a proportional deposit using the chosen side as its input.
 * The share amount is floored to stroops and reserve debits are rounded up.
 */
export function quotePoolDeposit(pool, inputSide, inputAmount) {
  const { reserveA, reserveB, totalShares } = poolAmounts(pool);
  const input = toStroops(inputAmount, "Deposit amount");
  if (input === 0n) throw new Error("Deposit amount must be greater than zero.");
  if (reserveA === 0n || reserveB === 0n || totalShares === 0n) {
    return {
      emptyPool: true,
      amountA: inputSide === "A" ? fromStroops(input) : null,
      amountB: inputSide === "B" ? fromStroops(input) : null,
      shares: null,
      ownershipPercent: null,
    };
  }
  if (inputSide !== "A" && inputSide !== "B") {
    throw new Error("Deposit input side must be A or B.");
  }

  const inputReserve = inputSide === "A" ? reserveA : reserveB;
  const shares = (input * totalShares) / inputReserve;
  if (shares === 0n) {
    throw new Error("Deposit is too small to mint one stroop of pool shares.");
  }
  const amountA = ceilDivide(shares * reserveA, totalShares);
  const amountB = ceilDivide(shares * reserveB, totalShares);
  const nextTotalShares = totalShares + shares;
  const ownershipBps = (shares * BASIS_POINTS) / nextTotalShares;

  return {
    emptyPool: false,
    amountA: fromStroops(amountA),
    amountB: fromStroops(amountB),
    shares: fromStroops(shares),
    ownershipPercent: `${ownershipBps / 100n}.${String(ownershipBps % 100n).padStart(2, "0")}`,
  };
}

export function quotePoolWithdrawal(pool, sharesAmount) {
  const { reserveA, reserveB, totalShares } = poolAmounts(pool);
  const shares = toStroops(sharesAmount, "Share amount");
  if (shares === 0n) throw new Error("Share amount must be greater than zero.");
  if (totalShares === 0n) throw new Error("Pool has no outstanding shares.");
  if (shares > totalShares) {
    throw new Error("Withdrawal shares cannot exceed the total pool shares.");
  }
  return {
    amountA: fromStroops((shares * reserveA) / totalShares),
    amountB: fromStroops((shares * reserveB) / totalShares),
  };
}

export function poolPriceBounds(pool, toleranceBps) {
  const { reserveA, reserveB } = poolAmounts(pool);
  if (reserveA === 0n || reserveB === 0n) {
    throw new Error("Cannot quote price bounds for an empty pool.");
  }
  const tolerance = toleranceValue(toleranceBps);
  const priceScale = STROOPS;
  const priceNumerator = reserveA * priceScale;
  const minPrice = (priceNumerator * (BASIS_POINTS - tolerance)) /
    (reserveB * BASIS_POINTS);
  const maxPrice = ceilDivide(
    priceNumerator * (BASIS_POINTS + tolerance),
    reserveB * BASIS_POINTS
  );
  if (minPrice === 0n) {
    throw new Error("Slippage tolerance makes the minimum price zero.");
  }
  return {
    minPrice: fromStroops(minPrice),
    maxPrice: fromStroops(maxPrice),
  };
}

export function quoteInitialPoolDeposit(amountA, amountB) {
  const amountAStroops = toStroops(amountA, "Initial amount A");
  const amountBStroops = toStroops(amountB, "Initial amount B");
  if (amountAStroops === 0n || amountBStroops === 0n) {
    throw new Error("Initial deposit amounts must both be greater than zero.");
  }
  const shares = integerSquareRoot(amountAStroops * amountBStroops);
  if (shares === 0n) {
    throw new Error("Initial deposit is too small to mint pool shares.");
  }
  return {
    emptyPool: true,
    amountA: fromStroops(amountAStroops),
    amountB: fromStroops(amountBStroops),
    shares: fromStroops(shares),
    ownershipPercent: "100.00",
  };
}

export function initialPoolPriceBounds(amountA, amountB, toleranceBps) {
  const reserveA = toStroops(amountA, "Initial amount A");
  const reserveB = toStroops(amountB, "Initial amount B");
  if (reserveA === 0n || reserveB === 0n) {
    throw new Error("Initial deposit amounts must both be greater than zero.");
  }
  return poolPriceBounds(
    {
      reserves: [{ balance: fromStroops(reserveA) }, { balance: fromStroops(reserveB) }],
      total_shares: "1",
    },
    toleranceBps
  );
}

export function minimumWithdrawalAmounts(pool, sharesAmount, toleranceBps) {
  const quote = quotePoolWithdrawal(pool, sharesAmount);
  const tolerance = toleranceValue(toleranceBps);
  const factor = BASIS_POINTS - tolerance;
  return {
    minAmountA: fromStroops(
      (toStroops(quote.amountA, "Quoted amount A") * factor) / BASIS_POINTS
    ),
    minAmountB: fromStroops(
      (toStroops(quote.amountB, "Quoted amount B") * factor) / BASIS_POINTS
    ),
  };
}

function assetRecordKey(asset) {
  if (asset?.isNative) return "native";
  return `${asset?.code}:${asset?.issuer}`;
}

export function realizedLiquidityAmounts(operation, mode, assetA, assetB) {
  const expectedType =
    mode === "deposit" ? "liquidity_pool_deposit" : "liquidity_pool_withdraw";
  if (operation?.type !== expectedType) {
    throw new Error(`Horizon did not return a ${expectedType} operation.`);
  }
  const reserveField =
    mode === "deposit" ? "reserves_deposited" : "reserves_received";
  const reserves = operation[reserveField];
  if (!Array.isArray(reserves)) {
    throw new Error("Horizon did not return realized pool reserve amounts.");
  }
  const amountFor = (asset) => {
    const key = assetRecordKey(asset);
    const reserve = reserves.find((entry) => entry.asset === key);
    if (!reserve?.amount) {
      throw new Error(`Horizon did not return the realized ${key} amount.`);
    }
    return reserve.amount;
  };
  return {
    amountA: amountFor(assetA),
    amountB: amountFor(assetB),
    shares:
      mode === "deposit"
        ? operation.shares_received ?? null
        : operation.shares ?? null,
  };
}
