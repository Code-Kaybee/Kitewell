import * as StellarSdk from "@stellar/stellar-sdk";
import {
  DEFAULT_INSTRUCTION_MARGIN_PERCENT,
  DEFAULT_RESOURCE_MARGIN_PERCENT,
} from "./feeSetting.js";

/**
 * Soroban simulation fee and resource helpers.
 *
 * A simulation reports a resource fee (CPU, memory, ledger I/O) while the
 * inclusion fee is the classic per-operation fee. Showing one number hides
 * which part the user is about to sign, so the panel shows both in stroops,
 * along with resource usage, and marks a missing field as unavailable rather
 * than as zero.
 *
 * @module simulationFees
 */

/** Protocol limits used to bound safety margins when RPC reports none. */
export const DEFAULT_NETWORK_LIMITS = Object.freeze({
  maxInstructions: 100_000_000,
  maxReadBytes: 200_000,
  maxWriteBytes: 100_000,
  maxFootprintEntries: 400,
  maxResourceFee: null,
});

export const DEFAULT_SIMULATION_MARGINS = Object.freeze({
  instructionMarginPercent: DEFAULT_INSTRUCTION_MARGIN_PERCENT,
  resourceMarginPercent: DEFAULT_RESOURCE_MARGIN_PERCENT,
});

function stroops(value) {
  if (value === null || value === undefined || value === "") return null;
  const text = String(value).trim();
  return /^\d+$/.test(text) ? text : null;
}

function wholeNumber(value) {
  if (typeof value === "bigint") {
    return value >= 0n ? value : null;
  }
  const text = stroops(value);
  if (text === null) return null;
  try {
    return BigInt(text);
  } catch {
    return null;
  }
}

function readCall(target, method) {
  if (!target) return undefined;
  try {
    if (typeof target[method] === "function") return target[method]();
    if (typeof target === "object" && method in target) return target[method];
  } catch {
    return undefined;
  }
  return undefined;
}

function numeric(value) {
  const big = wholeNumber(value);
  if (big === null) return null;
  if (big > BigInt(Number.MAX_SAFE_INTEGER)) return Number.MAX_SAFE_INTEGER;
  return Number(big);
}

/**
 * Read transaction resources from a simulation response.
 *
 * Supports the SDK `Simulation` object (`transactionData` with `.resources()`)
 * and plain test fixtures with direct numeric fields.
 */
export function parseSimulationResources(simulation) {
  const empty = {
    instructions: null,
    readBytes: null,
    writeBytes: null,
    footprintEntries: null,
    readOnlyEntries: null,
    writeEntries: null,
    refundableFee: null,
    restorePreamble: null,
  };
  if (!simulation || typeof simulation !== "object") return empty;

  let data = simulation.transactionData ?? simulation.transaction_data ?? null;
  if (data && typeof data.build === "function") {
    try {
      data = data.build();
    } catch {
      data = null;
    }
  }

  const resources =
    (data && typeof data.resources === "function" ? data.resources() : null) ||
    simulation.resources ||
    null;

  const footprint =
    readCall(resources, "footprint") ||
    readCall(data, "footprint") ||
    simulation.footprint ||
    null;

  const readOnly = readCall(footprint, "readOnly") ?? footprint?.readOnly ?? null;
  const readWrite =
    readCall(footprint, "readWrite") ?? footprint?.readWrite ?? null;
  const readOnlyCount = Array.isArray(readOnly) ? readOnly.length : null;
  const writeCount = Array.isArray(readWrite) ? readWrite.length : null;
  const footprintEntries =
    numeric(
      simulation.footprintEntries ??
        simulation.footprint_entries ??
        (readOnlyCount !== null && writeCount !== null
          ? readOnlyCount + writeCount
          : null)
    ) ?? null;

  const instructions =
    numeric(
      readCall(resources, "instructions") ??
        resources?.instructions ??
        simulation.instructions ??
        simulation.cost?.instructions ??
        simulation.cpuInstructions
    ) ?? null;
  const readBytes =
    numeric(
      readCall(resources, "diskReadBytes") ??
        readCall(resources, "readBytes") ??
        resources?.diskReadBytes ??
        resources?.readBytes ??
        simulation.readBytes ??
        simulation.diskReadBytes ??
        simulation.cost?.readBytes
    ) ?? null;
  const writeBytes =
    numeric(
      readCall(resources, "writeBytes") ??
        resources?.writeBytes ??
        simulation.writeBytes ??
        simulation.cost?.writeBytes
    ) ?? null;

  const refundableFee = stroops(
    simulation.refundableFee ??
      simulation.refundable_fee ??
      simulation.result?.refundableFee ??
      simulation.result?.refundable_fee ??
      simulation.restorePreamble?.refundableFee ??
      simulation.restore_preamble?.refundableFee
  );

  const restorePreamble =
    simulation.restorePreamble ??
    simulation.restore_preamble ??
    simulation.result?.restorePreamble ??
    simulation.result?.restore_preamble ??
    null;

  return {
    instructions,
    readBytes,
    writeBytes,
    footprintEntries,
    readOnlyEntries: readOnlyCount,
    writeEntries: writeCount,
    refundableFee,
    restorePreamble,
  };
}

/**
 * Split a simulation result into its two fees.
 *
 * @param {object|null} simulation Soroban RPC simulateTransaction response.
 * @param {unknown} [inclusionFee] The fee of the simulated transaction (the
 *   classic inclusion fee), used when the response does not carry one.
 * @returns {{
 *   error: string|null,
 *   inclusionFee: string|null,
 *   resourceFee: string|null,
 *   totalFee: string|null,
 * }} Fees in stroops; `null` means the field was not reported.
 */
export function parseSimulationFees(simulation, inclusionFee = null) {
  if (!simulation || typeof simulation !== "object") {
    return { error: null, inclusionFee: null, resourceFee: null, totalFee: null };
  }

  if (simulation.error) {
    // A failed simulation reports no fee at all; do not show 0.
    return {
      error: String(simulation.error),
      inclusionFee: null,
      resourceFee: null,
      totalFee: null,
    };
  }

  const resourceFee = stroops(
    simulation.minResourceFee ??
      simulation.min_resource_fee ??
      simulation.restorePreamble?.minResourceFee
  );
  const inclusion = stroops(
    simulation.inclusionFee ?? simulation.inclusion_fee ?? inclusionFee
  );

  const totalFee =
    resourceFee !== null && inclusion !== null
      ? (BigInt(resourceFee) + BigInt(inclusion)).toString()
      : null;

  return { error: null, inclusionFee: inclusion, resourceFee, totalFee };
}

/**
 * Full simulation breakdown shown for any contract call: the two fees plus the
 * transaction resources, refundable fee, restore preamble and read-only flag.
 */
export function parseSimulationDetails(simulation, inclusionFee = null, options = {}) {
  const fees = parseSimulationFees(simulation, inclusionFee);
  if (fees.error) {
    return {
      ...fees,
      instructions: null,
      readBytes: null,
      writeBytes: null,
      footprintEntries: null,
      readOnlyEntries: null,
      writeEntries: null,
      refundableFee: null,
      restorePreamble: null,
      readOnly: false,
    };
  }
  const resources = parseSimulationResources(simulation);
  const readOnly =
    options.readOnly ??
    simulation?.readOnly ??
    isReadOnlyCall(simulation, options.transaction);
  return { ...fees, ...resources, readOnly };
}

/**
 * A call is treated as read-only when it carries no authorization entries, no
 * write footprint and no restore preamble. Fee display is skipped for it.
 */
export function isReadOnlyCall(simulation, transaction = null) {
  if (!simulation || typeof simulation !== "object") return false;
  if (typeof simulation.readOnly === "boolean") return simulation.readOnly;
  if (transaction?.readOnly === true) return true;
  if (simulation.restorePreamble || simulation.restore_preamble) return false;
  const auth = simulation.result?.auth;
  if (Array.isArray(auth) && auth.length > 0) return false;
  const resources = parseSimulationResources(simulation);
  if (resources.writeBytes !== null && resources.writeBytes > 0) return false;
  if (resources.writeEntries !== null) {
    return resources.writeEntries === 0 && (!Array.isArray(auth) || auth.length === 0);
  }
  if (resources.footprintEntries !== null) {
    return (
      resources.footprintEntries === 0 &&
      (!Array.isArray(auth) || auth.length === 0)
    );
  }
  if (resources.writeBytes === 0) {
    return !Array.isArray(auth) || auth.length === 0;
  }
  return false;
}

/** Apply a whole-percent safety margin and cap the value at a limit. */
export function applyMargin(value, marginPercent, max = null) {
  if (value === null || value === undefined) return { value: null, capped: false };
  const base = wholeNumber(value);
  if (base === null) return { value: null, capped: false };
  const margin = BigInt(Math.max(0, Math.trunc(Number(marginPercent) || 0)));
  let scaled = (base * (100n + margin) + 99n) / 100n;
  let capped = false;
  if (max !== null && max !== undefined) {
    const cap = wholeNumber(max);
    if (cap !== null && scaled > cap) {
      scaled = cap;
      capped = true;
    }
  }
  const safe = BigInt(Number.MAX_SAFE_INTEGER);
  const result = scaled > safe ? scaled.toString() : Number(scaled);
  return { value: result, capped };
}

function boundedValue(input, percent, max) {
  const result = applyMargin(input, percent, max);
  return { value: result.value, capped: result.capped };
}

function minValue(value, max) {
  if (value === null || max === null || max === undefined) return value;
  const a = wholeNumber(value);
  const b = wholeNumber(max);
  if (a === null || b === null) return value;
  return a > b ? Number(b) : value;
}

/**
 * Apply instruction and resource-fee safety margins to a simulation result,
 * bounded by network limits. The returned object carries the margined values
 * used to assemble the transaction and the original values for display.
 */
export function applyFeeMargins(simulation, options = {}) {
  const details = parseSimulationDetails(
    simulation,
    options.inclusionFee ?? null,
    options
  );
  if (details.error) return { ...details, capped: false, margins: null };

  const instructionMarginPercent = Math.max(
    0,
    Math.trunc(
      Number(
        options.instructionMarginPercent ??
          DEFAULT_SIMULATION_MARGINS.instructionMarginPercent
      ) || 0
    )
  );
  const resourceMarginPercent = Math.max(
    0,
    Math.trunc(
      Number(
        options.resourceMarginPercent ??
          DEFAULT_SIMULATION_MARGINS.resourceMarginPercent
      ) || 0
    )
  );
  const limits = { ...DEFAULT_NETWORK_LIMITS, ...(options.networkLimits || {}) };

  let capped = false;
  const instructionsResult = boundedValue(
    details.instructions,
    instructionMarginPercent,
    limits.maxInstructions
  );
  if (instructionsResult.capped) capped = true;
  const readBytesResult = boundedValue(
    details.readBytes,
    0,
    limits.maxReadBytes
  );
  if (readBytesResult.capped) capped = true;
  const writeBytesResult = boundedValue(
    details.writeBytes,
    0,
    limits.maxWriteBytes
  );
  if (writeBytesResult.capped) capped = true;

  const instructions = instructionsResult.value;
  const readBytes = readBytesResult.value;
  const writeBytes = writeBytesResult.value;
  const footprintEntries = minValue(details.footprintEntries, limits.maxFootprintEntries);

  let resourceFee = details.resourceFee;
  let resourceFeeCapped = false;
  if (resourceFee !== null) {
    const scaled = applyMargin(
      resourceFee,
      resourceMarginPercent,
      limits.maxResourceFee
    );
    resourceFee = scaled.value === null ? null : String(scaled.value);
    resourceFeeCapped = scaled.capped;
    if (scaled.capped) capped = true;
  }

  const totalFee =
    details.inclusionFee !== null && resourceFee !== null
      ? (BigInt(details.inclusionFee) + BigInt(resourceFee)).toString()
      : null;

  return {
    ...details,
    baseResourceFee: details.resourceFee,
    baseInstructions: details.instructions,
    baseReadBytes: details.readBytes,
    baseWriteBytes: details.writeBytes,
    instructions,
    readBytes,
    writeBytes,
    footprintEntries,
    resourceFee,
    totalFee,
    resourceFeeCapped,
    capped,
    limits,
    margins: {
      instructionMarginPercent,
      resourceMarginPercent,
    },
  };
}

/**
 * Build a simulation copy whose transactionData and minResourceFee carry the
 * margined values, so SDK `assembleTransaction` applies them.
 */
export function buildMarginedSimulation(simulation, margined) {
  if (!simulation || typeof simulation !== "object" || margined?.error) {
    return simulation;
  }
  let sourceData = simulation.transactionData ?? simulation.transaction_data ?? null;
  if (sourceData && typeof sourceData.build === "function") {
    try {
      sourceData = sourceData.build();
    } catch {
      sourceData = null;
    }
  }
  const builder = sourceData
    ? new StellarSdk.SorobanDataBuilder(sourceData)
    : new StellarSdk.SorobanDataBuilder();

  if (margined.instructions !== null) {
    builder.setResources(
      margined.instructions,
      margined.readBytes ?? 0,
      margined.writeBytes ?? 0
    );
  }
  if (margined.resourceFee !== null) {
    builder.setResourceFee(margined.resourceFee);
  }
  return {
    ...simulation,
    transactionData: builder,
    minResourceFee: margined.resourceFee ?? simulation.minResourceFee,
  };
}

/** True when the ledger moved past the configured drift since simulation. */
export function isSimulationStale(
  simulation,
  currentLedger,
  maxLedgerDrift = 5
) {
  if (!simulation || typeof simulation !== "object") return false;
  if (currentLedger === null || currentLedger === undefined) return false;
  const simulatedLedger = numeric(
    simulation.ledger ??
      simulation.latestLedger ??
      simulation.ledgerSequence ??
      simulation.ledger_sequence
  );
  if (simulatedLedger === null) return false;
  const current = Number(currentLedger);
  if (!Number.isFinite(current)) return false;
  return current - simulatedLedger > Math.max(0, Number(maxLedgerDrift) || 0);
}

/**
 * Whether a fresh simulation's total fee differs materially from the one the
 * user already saw. A small drift is ignored; a bigger percent or stroop
 * amount asks for re-confirmation.
 */
export function hasMaterialFeeChange(previous, next, options = {}) {
  const before = wholeNumber(
    typeof previous === "object" ? previous?.totalFee : previous
  );
  const after = wholeNumber(
    typeof next === "object" ? next?.totalFee : next
  );
  if (before === null || after === null) return false;
  if (before === after) return false;
  const percent = options.percent ?? options.thresholdPercent ?? 20;
  const absolute = BigInt(options.absoluteStroops ?? options.absolute ?? 100);
  const diff = after > before ? after - before : before - after;
  const threshold = (before * BigInt(Math.max(0, Number(percent) || 0)) + 99n) / 100n;
  return diff >= absolute && diff >= threshold;
}

/** Whether a total fee exceeds the configured ceiling. */
export function exceedsFeeCeiling(totalFee, ceiling) {
  const total = wholeNumber(totalFee);
  const cap = wholeNumber(ceiling);
  if (total === null || cap === null) return false;
  return total > cap;
}

/** Throw when the assembled total fee exceeds the user's ceiling. */
export function assertFeeCeiling(totalFee, ceiling) {
  if (exceedsFeeCeiling(totalFee, ceiling)) {
    const error = new Error(
      `Total fee ${totalFee} stroops exceeds the configured ceiling of ${ceiling} stroops.`
    );
    error.code = "FEE_CEILING";
    error.totalFee = String(totalFee);
    error.ceiling = String(ceiling);
    throw error;
  }
}

/** True when a simulation/RPC error is caused by insufficient resources. */
export function isInsufficientResourceError(error) {
  if (!error) return false;
  if (error.code === "INSUFFICIENT_RESOURCES") return true;
  const category = error.decoded?.category ?? error.category;
  if (category === "budget" || category === "resource") return true;
  const message =
    typeof error === "string"
      ? error
      : error?.message || String(error ?? "");
  if (
    /insufficient (?:resources?|instructions?|fee)|budget exceeded|Budget,\s*Exceeded|Error\(Budget|out of budget|exceeded(?: the)? (?:instruction|resource|ledger|budget)|resource limits?|resource exhaustion|cpu.?limit|memory.?limit|ResourceLimitExceeded|SorobanResources/i.test(
      message
    )
  ) {
    return true;
  }
  if (typeof error === "object") {
    try {
      const nested = JSON.stringify(error);
      if (
        /insufficient (?:resources?|instructions?|fee)|budget exceeded|Budget,\s*Exceeded|Error\(Budget|out of budget|exceeded(?: the)? (?:instruction|resource|budget)|resource limits?|ResourceLimitExceeded|SorobanResources/i.test(
          nested
        )
      ) {
        return true;
      }
    } catch {
      /* ignore unreadable objects */
    }
  }
  return false;
}

/**
 * Read the fee actually charged and its refund from a transaction result.
 * Supports RPC `getTransaction` rows and plain fixtures.
 */
export function parseTransactionResultFee(result) {
  if (!result || typeof result !== "object") {
    return { chargedFee: null, refund: null };
  }
  let charged = stroops(
    result.feeCharged ??
      result.fee_charged ??
      result.fee ??
      result.maxFee
  );
  let explicitRefund = stroops(
    result.refund ??
      result.feeRefund ??
      result.refundableFee ??
      result.refundable_fee ??
      result.resourceFeeRefund ??
      result.result?.refund ??
      result.result?.feeRefund ??
      result.resultMeta?.refund ??
      result.meta?.refund
  );

  if (charged === null && typeof result.resultXdr === "string") {
    try {
      const parsed = StellarSdk.xdr.TransactionResult.fromXDR(
        result.resultXdr,
        "base64"
      );
      charged = stroops(parsed.feeCharged().toString());
    } catch {
      /* leave unavailable */
    }
  }
  if (explicitRefund === null && typeof result.resultMetaXdr === "string") {
    try {
      const meta = StellarSdk.xdr.TransactionMeta.fromXDR(
        result.resultMetaXdr,
        "base64"
      );
      const v3 = typeof meta.v3 === "function" ? meta.v3() : null;
      const sorobanMeta = v3?.sorobanMeta?.();
      const value =
        sorobanMeta?.refundableFee?.() ??
        sorobanMeta?.refundable_fee?.() ??
        null;
      if (value !== null && value !== undefined) {
        explicitRefund = stroops(value.toString());
      }
    } catch {
      /* leave unavailable */
    }
  }

  if (explicitRefund !== null) {
    return { chargedFee: charged, refund: explicitRefund };
  }
  // Some results report the resource fee spent; the difference to the
  // simulation's resource fee is the refund.
  const actualResource = stroops(
    result.resourceFee ??
      result.resource_fee ??
      result.result?.resourceFee ??
      result.result?.resource_fee
  );
  const maxResource = stroops(
    result.maxResourceFee ??
      result.max_resource_fee ??
      result.result?.maxResourceFee
  );
  if (actualResource !== null && maxResource !== null) {
    const refund =
      BigInt(maxResource) > BigInt(actualResource)
        ? (BigInt(maxResource) - BigInt(actualResource)).toString()
        : "0";
    return { chargedFee: charged, refund };
  }
  return { chargedFee: charged, refund: null };
}

/**
 * Extract address credentials from the authorization entries returned by
 * Soroban simulation. Source-account credentials need no extra address entry.
 *
 * @param {unknown} entries Simulation result authorization entries.
 * @returns {string[]} Authorized addresses.
 */
export function parseSimulationAuthorizationAddresses(entries) {
  if (!Array.isArray(entries)) return [];

  return entries.flatMap((entry) => {
    const credentials = entry?.credentials?.();
    const credentialType = credentials?.switch?.().name;
    let addressCredentials;

    switch (credentialType) {
      case "sorobanCredentialsAddress":
        addressCredentials = credentials.address();
        break;
      case "sorobanCredentialsAddressV2":
        addressCredentials = credentials.addressV2();
        break;
      case "sorobanCredentialsAddressWithDelegates":
        addressCredentials =
          credentials.addressWithDelegates().addressCredentials();
        break;
      case "sorobanCredentialsSourceAccount":
        return [];
      default:
        throw new TypeError("Simulation returned an invalid authorization entry.");
    }

    const address = addressCredentials.address();
    if (!address) {
      throw new TypeError("Simulation authorization entry has no address.");
    }

    return [
      StellarSdk.scValToNative(StellarSdk.xdr.ScVal.scvAddress(address)),
    ];
  });
}

/**
 * Whether the current form has a successful simulation for its exact inputs.
 *
 * @param {object|null} simulation Simulation state.
 * @param {string|null} simulationKey Inputs used for the simulation.
 * @param {string} currentKey Current form inputs.
 * @returns {boolean}
 */
export function isSimulationReady(simulation, simulationKey, currentKey) {
  return Boolean(
    simulation &&
      !simulation.error &&
      simulationKey &&
      simulationKey === currentKey
  );
}

/**
 * Render one fee field for the panel.
 *
 * @param {string|null|undefined} value Fee in stroops.
 * @returns {string} The stroop count or `"unavailable"`.
 */
export function formatSimulationFee(value) {
  return value === null || value === undefined ? "unavailable" : String(value);
}
