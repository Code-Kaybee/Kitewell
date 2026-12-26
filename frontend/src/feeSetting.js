import { persistentStore } from "./persistentStore.js";
import { readNetworkSetting, writeNetworkSetting } from "./networkContext.js";

/**
 * Persisted fee selection for classic and Soroban transactions.
 *
 * The composer UI stores either a Horizon fee-stats percentile (`mode`, `p10`,
 * `p99`) or a typed fee (`custom`). The numeric stroop value is stored too, so
 * the selection still applies after a reload before fee stats are fetched.
 *
 * Optional settings cover Soroban calls: a separate contract-call inclusion
 * fee override, instruction/resource safety margin percentages and a total fee
 * ceiling. Older stored shapes are migrated when read.
 */

export const FEE_STORAGE_KEY = "kitewell.fee";

export const FEE_SOURCES = ["mode", "p10", "p99", "custom"];

export const DEFAULT_INSTRUCTION_MARGIN_PERCENT = 10;
export const DEFAULT_RESOURCE_MARGIN_PERCENT = 10;
export const MAX_MARGIN_PERCENT = 100;

const MAX_FEE_STROOPS = (1n << 63n) - 1n;

/**
 * Validate a fee and return it as a canonical decimal string.
 *
 * @param {string|number|bigint} value Stroops per operation.
 * @returns {string} Normalized stroop count.
 * @throws {Error} For empty, fractional, zero, negative, or oversized values.
 */
export function parseFeeStroops(value) {
  const text = String(value ?? "").trim();

  if (!/^\d+$/.test(text)) {
    throw new Error("Fee must be a whole number of stroops.");
  }

  const stroops = BigInt(text);
  if (stroops <= 0n) {
    throw new Error("Fee must be greater than zero.");
  }
  if (stroops > MAX_FEE_STROOPS) {
    throw new Error("Fee is too large.");
  }

  return stroops.toString();
}

/** Validate a margin percentage (whole number from 0 to 100). */
export function parseMarginPercent(value, label = "Margin") {
  const text = String(value ?? "").trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`${label} must be a whole number percent.`);
  }
  const number = Number(text);
  if (number > MAX_MARGIN_PERCENT) {
    throw new Error(`${label} must be between 0 and ${MAX_MARGIN_PERCENT} percent.`);
  }
  return number;
}

/** Validate an optional positive fee ceiling; blank/undefined means none. */
export function parseFeeCeiling(value) {
  if (value === null || value === undefined || String(value).trim() === "") {
    return null;
  }
  return parseFeeStroops(value);
}

function optionalFee(value) {
  if (value === null || value === undefined || String(value).trim() === "") {
    return null;
  }
  return parseFeeStroops(value);
}

/**
 * Migrate an older stored fee setting to the current shape.
 *
 * Older formats seen in the field:
 * - a bare stroop string/number (`"500"` or `500`)
 * - `{ source, fee }` or `{ mode, stroops }`
 * - `{ feePerOperation, feeSource }`
 */
export function migrateFeeSetting(saved) {
  if (saved === null || saved === undefined) return null;
  if (typeof saved === "number" || typeof saved === "bigint") {
    return { source: "custom", stroops: parseFeeStroops(saved) };
  }
  if (typeof saved === "string") {
    const text = saved.trim();
    if (!text) return null;
    if (text.startsWith("{")) {
      try {
        return migrateFeeSetting(JSON.parse(text));
      } catch {
        return null;
      }
    }
    return { source: "custom", stroops: parseFeeStroops(text) };
  }
  if (typeof saved !== "object") return null;

  const source = FEE_SOURCES.includes(saved.source)
    ? saved.source
    : FEE_SOURCES.includes(saved.mode)
      ? saved.mode
      : FEE_SOURCES.includes(saved.feeSource)
        ? saved.feeSource
        : saved.source === undefined &&
            saved.mode === undefined &&
            saved.feeSource === undefined
          ? "custom"
          : null;
  if (!source) return null;

  const rawStroops =
    saved.stroops ??
    saved.fee ??
    saved.feePerOperation ??
    saved.fee_per_operation ??
    saved.value;
  const stroops = parseFeeStroops(rawStroops);

  const setting = { source, stroops };
  const contractFee =
    saved.contractFee ??
    saved.contract_fee ??
    saved.contractFeePerOperation ??
    saved.contract_fee_per_operation ??
    saved.sorobanFee;
  if (contractFee !== undefined) {
    setting.contractFee = optionalFee(contractFee);
  }
  if (saved.instructionMargin !== undefined || saved.instructionMarginPercent !== undefined) {
    setting.instructionMargin = parseMarginPercent(
      saved.instructionMargin ?? saved.instructionMarginPercent,
      "Instruction margin"
    );
  }
  if (saved.resourceMargin !== undefined || saved.resourceMarginPercent !== undefined) {
    setting.resourceMargin = parseMarginPercent(
      saved.resourceMargin ?? saved.resourceMarginPercent,
      "Resource margin"
    );
  }
  if (
    saved.maxFee !== undefined ||
    saved.feeCeiling !== undefined ||
    saved.maxFeeStroops !== undefined
  ) {
    setting.maxFee = parseFeeCeiling(
      saved.maxFee ?? saved.feeCeiling ?? saved.maxFeeStroops
    );
  }
  return setting;
}

/**
 * Read the saved fee selection, or null when there is none/invalid data.
 *
 * @returns {{source: string, stroops: string, contractFee?: string|null,
 *   instructionMargin?: number, resourceMargin?: number,
 *   maxFee?: string|null}|null}
 */
export function loadFeeSetting() {
  try {
    const saved = readNetworkSetting("fee");
    if (!saved) return null;
    return migrateFeeSetting(saved);
  } catch {
    return null;
  }
}

/**
 * Validate and persist a fee selection. Storage failures are best-effort and
 * do not discard the in-memory selection.
 *
 * Optional Soroban controls that are omitted keep their previous value, so
 * changing the classic fee preset does not drop margins or a ceiling.
 *
 * @param {{source: string, stroops: string|number|bigint,
 *   contractFee?: string|number|bigint|null,
 *   instructionMargin?: number|string,
 *   instructionMarginPercent?: number|string,
 *   resourceMargin?: number|string,
 *   resourceMarginPercent?: number|string,
 *   maxFee?: string|number|bigint|null,
 *   feeCeiling?: string|number|bigint|null}} setting
 * @returns {object}
 */
export function saveFeeSetting({
  source,
  stroops,
  contractFee,
  instructionMargin,
  instructionMarginPercent,
  resourceMargin,
  resourceMarginPercent,
  maxFee,
  feeCeiling,
} = {}) {
  if (!FEE_SOURCES.includes(source)) {
    throw new Error("Choose mode, p10, p99, or a custom fee.");
  }

  const previous = loadFeeSetting();
  const normalized = {
    source,
    stroops: parseFeeStroops(stroops),
  };

  const nextContractFee =
    contractFee !== undefined ? contractFee : previous?.contractFee;
  if (nextContractFee !== undefined) {
    normalized.contractFee = optionalFee(nextContractFee);
  }

  const nextInstructionMargin =
    instructionMargin ?? instructionMarginPercent ?? previous?.instructionMargin;
  if (nextInstructionMargin !== undefined) {
    normalized.instructionMargin = parseMarginPercent(
      nextInstructionMargin,
      "Instruction margin"
    );
  }

  const nextResourceMargin =
    resourceMargin ?? resourceMarginPercent ?? previous?.resourceMargin;
  if (nextResourceMargin !== undefined) {
    normalized.resourceMargin = parseMarginPercent(
      nextResourceMargin,
      "Resource margin"
    );
  }

  const nextMaxFee =
    maxFee !== undefined || feeCeiling !== undefined
      ? (maxFee ?? feeCeiling)
      : previous?.maxFee;
  if (nextMaxFee !== undefined) {
    normalized.maxFee = parseFeeCeiling(nextMaxFee);
  }

  persistentStore.writeSetting("fee", normalized);
  writeNetworkSetting("fee", normalized);

  return normalized;
}

/**
 * The selected fee per operation, or null when the SDK default should be used.
 *
 * @returns {string|null}
 */
export function getFeePerOperation() {
  return loadFeeSetting()?.stroops ?? null;
}

/**
 * Stored Soroban contract-call inclusion fee override, if any. Pass a call
 * override to prefer it over the stored one.
 *
 * @param {string|number|bigint|null} [override]
 * @returns {string|null}
 */
export function getContractFeePerOperation(override = null) {
  if (override !== null && override !== undefined && String(override).trim() !== "") {
    return parseFeeStroops(override);
  }
  return loadFeeSetting()?.contractFee ?? null;
}

/** Resolve a Soroban inclusion fee: call override, stored override, user fee. */
export function resolveSorobanInclusionFee(override = null, fallback = "100") {
  return getContractFeePerOperation(override) ?? getFeePerOperation() ?? String(fallback);
}

/** Effective safety margins, fee ceiling and contract override with defaults. */
export function getFeeControls() {
  const setting = loadFeeSetting();
  return {
    instructionMarginPercent:
      setting?.instructionMargin ?? DEFAULT_INSTRUCTION_MARGIN_PERCENT,
    resourceMarginPercent:
      setting?.resourceMargin ?? DEFAULT_RESOURCE_MARGIN_PERCENT,
    maxFee: setting?.maxFee ?? null,
    contractFee: setting?.contractFee ?? null,
  };
}
