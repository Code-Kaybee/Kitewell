const STROOPS_PER_XLM = 10_000_000n;

function integerValue(value, label) {
  const text = String(value ?? "").trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`${label} must be a non-negative integer.`);
  }
  return BigInt(text);
}

export function parseXlmToStroops(value, label = "Amount") {
  const text = String(value ?? "").trim();
  if (!/^\d+(\.\d{1,7})?$/.test(text)) {
    throw new Error(`${label} must be a non-negative number with up to 7 decimals.`);
  }

  const [whole, fraction = ""] = text.split(".");
  return BigInt(whole) * STROOPS_PER_XLM + BigInt(fraction.padEnd(7, "0"));
}

export function formatStroops(value) {
  const stroops = BigInt(value);
  const whole = stroops / STROOPS_PER_XLM;
  const fraction = String(stroops % STROOPS_PER_XLM).padStart(7, "0");
  return `${whole}.${fraction}`;
}

export function minimumBalanceInStroops(baseReserveInStroops, subentryCount) {
  const baseReserve = integerValue(baseReserveInStroops, "Base reserve");
  const subentries = integerValue(subentryCount, "Subentry count");
  return baseReserve * (2n + subentries);
}

export function calculateMinimumBalance(baseReserveInStroops, subentryCount) {
  return formatStroops(
    minimumBalanceInStroops(baseReserveInStroops, subentryCount)
  );
}

export function remainsAboveMinimum(
  balance,
  amount,
  feeInStroops,
  minimumInStroops
) {
  return (
    parseXlmToStroops(balance, "Balance") -
      parseXlmToStroops(amount, "Amount") -
      integerValue(feeInStroops, "Fee") >=
    BigInt(minimumInStroops)
  );
}

/** Default protocol base reserve in stroops (0.5 XLM). */
export const DEFAULT_BASE_RESERVE_STROOPS = "5000000";

/** Number of reserve units one sponsored ledger entry locks. */
export function reserveUnitsForEntry(entryType) {
  const normalized = String(entryType ?? "").trim().toLowerCase();
  if (normalized === "create_account" || normalized === "account") return 2;
  return 1;
}

function countAddedSigners(signers = [], signerChanges = []) {
  const list = Array.isArray(signers) && signers.length > 0
    ? signers
    : Array.isArray(signerChanges)
      ? signerChanges
      : [];
  return list.filter((signer) => {
    if (signer === null || signer === undefined) return false;
    if (typeof signer === "number") return signer > 0;
    if (typeof signer === "string") return signer.trim().length > 0;
    if (signer.weight === undefined || signer.weight === null) return true;
    return Number(signer.weight) > 0;
  }).length;
}

/** Subentries on a sponsored new account that need reserve backing. */
export function onboardingSubentryCount({
  trustlines = [],
  dataEntries = [],
  signers = [],
  signerChanges = [],
} = {}) {
  const trustlineCount = Array.isArray(trustlines) ? trustlines.length : 0;
  const dataCount = Array.isArray(dataEntries) ? dataEntries.length : 0;
  return trustlineCount + dataCount + countAddedSigners(signers, signerChanges);
}

/** Locked reserve in stroops for a sponsored onboarding bundle. */
export function onboardingReserveInStroops(
  baseReserveInStroops,
  bundle = {}
) {
  const baseReserve = integerValue(
    baseReserveInStroops ?? DEFAULT_BASE_RESERVE_STROOPS,
    "Base reserve"
  );
  const subentryCount = onboardingSubentryCount(bundle);
  return baseReserve * (2n + BigInt(subentryCount));
}

/** Total reserve locked for one sponsored entry, in stroops. */
export function sponsorshipReserveInStroops(
  baseReserveInStroops,
  entryType
) {
  const baseReserve = integerValue(
    baseReserveInStroops ?? DEFAULT_BASE_RESERVE_STROOPS,
    "Base reserve"
  );
  return baseReserve * BigInt(reserveUnitsForEntry(entryType));
}

/** Native XLM balance minus selling liabilities, in stroops. */
export function availableNativeInStroops(
  balance,
  sellingLiabilities = "0"
) {
  return (
    parseXlmToStroops(balance ?? "0", "Balance") -
    parseXlmToStroops(sellingLiabilities ?? "0", "Selling liabilities")
  );
}

/**
 * Reserve summary for a sponsored onboarding bundle.
 *
 * The sponsor locks the new account's `2 + subentries` base reserves, plus
 * any optional starting XLM payment and the transaction fees.
 */
export function onboardingReserveSummary({
  baseReserveInStroops = DEFAULT_BASE_RESERVE_STROOPS,
  trustlines = [],
  dataEntries = [],
  signers = [],
  signerChanges = [],
  startingPayment = null,
  startingBalance = null,
  feeInStroops = "0",
  feePerOperation = "0",
  operationCount = 0,
} = {}) {
  const baseReserve = integerValue(
    baseReserveInStroops ?? DEFAULT_BASE_RESERVE_STROOPS,
    "Base reserve"
  );
  const subentryCount = onboardingSubentryCount({
    trustlines,
    dataEntries,
    signers,
    signerChanges,
  });
  const lockedReserve = baseReserve * (2n + BigInt(subentryCount));
  const startingPaymentStroops = parseXlmToStroops(
    startingPayment ?? startingBalance ?? "0",
    "Starting payment"
  );
  const fee =
    BigInt(feeInStroops && String(feeInStroops) !== "0"
      ? integerValue(feeInStroops, "Fee")
      : integerValue(feePerOperation ?? "0", "Fee per operation") *
        BigInt(operationCount || 0));
  const total = lockedReserve + startingPaymentStroops + fee;

  return {
    baseReserveInStroops: baseReserve.toString(),
    subentryCount,
    lockedReserveUnits: 2 + subentryCount,
    lockedReserveInStroops: lockedReserve.toString(),
    lockedReserveXlm: formatStroops(lockedReserve),
    startingPaymentInStroops: startingPaymentStroops.toString(),
    startingPaymentXlm: formatStroops(startingPaymentStroops),
    feeInStroops: fee.toString(),
    feeXlm: formatStroops(fee),
    totalInStroops: total.toString(),
    totalXlm: formatStroops(total),
  };
}

/**
 * Pre-flight check: the sponsor's available balance must cover the locked
 * reserve, optional starting payment and fees, on top of its own account
 * minimum balance.
 */
export function sponsorOnboardingBalance({
  sponsorBalance,
  sponsorSellingLiabilities = "0",
  sponsorSubentryCount = 0,
  baseReserveInStroops = DEFAULT_BASE_RESERVE_STROOPS,
  lockedReserveInStroops = null,
  startingPayment = null,
  startingBalance = null,
  feeInStroops = "0",
  trustlines = [],
  dataEntries = [],
  signers = [],
  signerChanges = [],
} = {}) {
  const baseReserve = integerValue(
    baseReserveInStroops ?? DEFAULT_BASE_RESERVE_STROOPS,
    "Base reserve"
  );
  const lockedReserve =
    lockedReserveInStroops !== null && lockedReserveInStroops !== undefined
      ? BigInt(integerValue(lockedReserveInStroops, "Locked reserve"))
      : onboardingReserveInStroops(baseReserve, {
          trustlines,
          dataEntries,
          signers,
          signerChanges,
        });
  const startingPaymentStroops = parseXlmToStroops(
    startingPayment ?? startingBalance ?? "0",
    "Starting payment"
  );
  const fee = integerValue(feeInStroops ?? "0", "Fee");
  const ownMinimum = minimumBalanceInStroops(
    baseReserve,
    sponsorSubentryCount
  );
  const available =
    availableNativeInStroops(sponsorBalance, sponsorSellingLiabilities) -
    ownMinimum;
  const required = lockedReserve + startingPaymentStroops + fee;
  const ok = available >= required;
  const shortfall = ok ? 0n : required - available;
  const lockedReserveXlm = formatStroops(lockedReserve);
  const startingPaymentXlm = formatStroops(startingPaymentStroops);
  const feeXlm = formatStroops(fee);
  const requiredXlm = formatStroops(required);
  const availableXlm = formatStroops(available < 0n ? 0n : available);
  const shortfallXlm = formatStroops(shortfall);

  return {
    ok,
    availableInStroops: (available < 0n ? 0n : available).toString(),
    availableXlm,
    requiredInStroops: required.toString(),
    requiredXlm,
    lockedReserveInStroops: lockedReserve.toString(),
    lockedReserveXlm,
    startingPaymentInStroops: startingPaymentStroops.toString(),
    startingPaymentXlm,
    feeInStroops: fee.toString(),
    feeXlm,
    shortfallInStroops: shortfall.toString(),
    shortfallXlm,
    message: ok
      ? `Sponsor can cover ${requiredXlm} XLM for this onboarding bundle.`
      : `Insufficient XLM for this onboarding bundle: the sponsor needs ${requiredXlm} XLM (${lockedReserveXlm} locked reserve, ${startingPaymentXlm} starting payment, ${feeXlm} fees) but only ${availableXlm} XLM is available above its own minimum balance. Short by ${shortfallXlm} XLM.`,
  };
}

/** Throw when the sponsor cannot cover a sponsored onboarding bundle. */
export function assertSponsorOnboardingBalance(options = {}) {
  const result = sponsorOnboardingBalance(options);
  if (!result.ok) {
    const error = new Error(result.message);
    error.code = "INSUFFICIENT_SPONSOR_BALANCE";
    error.shortfallXlm = result.shortfallXlm;
    throw error;
  }
  return result;
}
