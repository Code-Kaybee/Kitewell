import * as StellarSdk from "@stellar/stellar-sdk";

export const STUCK_TRANSACTION_WAIT_MS = 30_000;

const DEFAULT_BASE_FEE_STROOPS = 100n;
const MAX_FEE_STROOPS = (1n << 63n) - 1n;

function wholeStroops(value, label, { allowZero = false } = {}) {
  const text = String(value ?? "").trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`${label} must be a whole number of stroops.`);
  }
  const amount = BigInt(text);
  if ((!allowZero && amount <= 0n) || (allowZero && amount < 0n)) {
    throw new Error(`${label} must be ${allowZero ? "non-negative" : "greater than zero"}.`);
  }
  if (amount > MAX_FEE_STROOPS) throw new Error(`${label} is too large.`);
  return amount;
}

function resourceFeeOf(transaction) {
  const envelope = transaction?.toEnvelope?.();
  if (!envelope || envelope.switch().name !== "envelopeTypeTx") return 0n;
  const extension = envelope.v1().tx().ext();
  if (extension.switch() !== 1) return 0n;
  return BigInt(extension.sorobanData().resourceFee().toString());
}

/**
 * Split a transaction fee into the inclusion fee and Soroban resource fee.
 * The latter contributes to the outer total but is not a fee-rate bid.
 */
export function transactionFeeComponents(transaction) {
  const inner = transaction?.innerTransaction ?? transaction;
  const fee = wholeStroops(inner?.fee, "Inner fee", { allowZero: true });
  const resourceFee = resourceFeeOf(inner);
  if (resourceFee > fee) throw new Error("Soroban resource fee exceeds the transaction fee.");
  return {
    innerFee: fee.toString(),
    inclusionFee: (fee - resourceFee).toString(),
    resourceFee: resourceFee.toString(),
  };
}

export function transactionFeeRate(transaction) {
  const isFeeBump = transaction instanceof StellarSdk.FeeBumpTransaction;
  const inner = isFeeBump ? transaction.innerTransaction : transaction;
  const operationCount = (inner?.operations?.length ?? 0) + (isFeeBump ? 1 : 0);
  if (!Number.isInteger(operationCount) || operationCount < 1) {
    throw new Error("The inner transaction must contain at least one operation.");
  }
  const fee = BigInt(transaction.fee);
  const resourceFee = resourceFeeOf(inner);
  if (resourceFee > fee) throw new Error("Soroban resource fee exceeds the transaction fee.");
  const inclusionFee = fee - resourceFee;
  const operations = BigInt(operationCount);
  const roundedFee = (inclusionFee + operations - 1n) / operations;
  return roundedFee.toString();
}

/**
 * Calculate the valid minimum and recommended fee-per-operation for a fee bump.
 *
 * The inner inclusion fee establishes a floor over its operation count. The
 * outer transaction adds one more operation; Soroban resource fees are added
 * only to the displayed/charged total, never to that rate comparison.
 */
export function calculateFeeBumpPricing({
  innerFee,
  resourceFee = "0",
  operationCount,
  feeStats = null,
  percentile = "p99",
  previousFeePerOperation = null,
  baseFee = null,
} = {}) {
  const innerTotal = wholeStroops(innerFee, "Inner fee", { allowZero: true });
  const resources = wholeStroops(resourceFee, "Soroban resource fee", { allowZero: true });
  const base = wholeStroops(
    baseFee ?? feeStats?.baseFee ?? DEFAULT_BASE_FEE_STROOPS,
    "Network base fee",
    { allowZero: false }
  );
  const count = Number(operationCount);
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new Error("Operation count must be a positive integer.");
  }
  if (resources > innerTotal) {
    throw new Error("Soroban resource fee exceeds the transaction fee.");
  }

  const operations = BigInt(count);
  const inclusion = innerTotal - resources;
  const innerRate = (inclusion + operations - 1n) / operations;
  const protocolMinimum = innerRate > base ? innerRate : base;
  const previous = previousFeePerOperation == null
    ? null
    : wholeStroops(previousFeePerOperation, "Previous fee per operation");
  const minimumRate = previous !== null && previous >= protocolMinimum
    ? previous + 1n
    : protocolMinimum;
  if (minimumRate > MAX_FEE_STROOPS) {
    throw new Error("The required fee per operation is too large.");
  }

  let percentileRate = null;
  try {
    if (feeStats?.[percentile] != null) {
      percentileRate = wholeStroops(feeStats[percentile], "Recommended fee");
    }
  } catch {
    percentileRate = null;
  }
  let recommendedRate = percentileRate !== null && percentileRate > minimumRate
    ? percentileRate
    : minimumRate;
  if (previous !== null && recommendedRate <= previous) recommendedRate = previous + 1n;
  if (recommendedRate > MAX_FEE_STROOPS) {
    throw new Error("The recommended fee per operation is too large.");
  }

  const outerOperationCount = operations + 1n;
  const minimumOuterFee = minimumRate * outerOperationCount + resources;
  const recommendedOuterFee = recommendedRate * outerOperationCount + resources;
  if (minimumOuterFee > MAX_FEE_STROOPS || recommendedOuterFee > MAX_FEE_STROOPS) {
    throw new Error("The total fee is too large.");
  }

  return {
    operationCount: count,
    outerOperationCount: Number(outerOperationCount),
    innerFee: innerTotal.toString(),
    innerInclusionFee: inclusion.toString(),
    resourceFee: resources.toString(),
    minimumFeePerOperation: minimumRate.toString(),
    recommendedFeePerOperation: recommendedRate.toString(),
    minimumOuterFee: minimumOuterFee.toString(),
    recommendedOuterFee: recommendedOuterFee.toString(),
    percentile,
    feeStatsAvailable: percentileRate !== null,
    previousFeePerOperation: previous?.toString() ?? null,
  };
}

export function isStuckTransaction(record, nowMs = Date.now(), thresholdMs = STUCK_TRANSACTION_WAIT_MS) {
  const createdAt = Number(record?.createdAt);
  return (
    record?.state === "pending" &&
    Number.isFinite(createdAt) &&
    Number(nowMs) - createdAt >= Number(thresholdMs)
  );
}

export function innerTransactionOf(transaction) {
  if (transaction instanceof StellarSdk.FeeBumpTransaction) {
    return transaction.innerTransaction;
  }
  return transaction;
}
