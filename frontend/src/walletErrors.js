import { FREIGHTER_CANCELLED_CODE } from "./submitFailure";

/**
 * Typed wallet errors shared by every adapter.
 *
 * @module walletErrors
 */

export const WALLET_ERROR = Object.freeze({
  NOT_INSTALLED: "WALLET_NOT_INSTALLED",
  LOCKED: "WALLET_LOCKED",
  REJECTED: FREIGHTER_CANCELLED_CODE,
  WRONG_NETWORK: "WALLET_WRONG_NETWORK",
  WRONG_ACCOUNT: "WALLET_WRONG_ACCOUNT",
  UNAVAILABLE: "WALLET_UNAVAILABLE",
});

const KIND_BY_CODE = Object.fromEntries(Object.entries(WALLET_ERROR).map(([kind, code]) => [code, kind]));

/**
 * A normalised wallet failure. `code` is one of {@link WALLET_ERROR}; a
 * rejected prompt keeps the existing `FREIGHTER_CANCELLED` code so the failed
 * submit list still records it as cancelled.
 */
export class WalletError extends Error {
  constructor(code, message, { cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "WalletError";
    this.code = code;
    this.kind = KIND_BY_CODE[code] ?? "UNAVAILABLE";
  }
}

export function isWalletError(error, code = null) {
  return error instanceof WalletError && (code === null || error.code === code);
}

/**
 * Turn a raw wallet error (`{ code, message }` from Freighter, a thrown
 * Error, or a string) into a {@link WalletError}.
 *
 * @param {unknown} raw
 * @param {string} [fallback] Code to use when nothing more specific matches.
 * @param {string} [fallbackMessage]
 */
export function normalizeWalletError(raw, fallback = WALLET_ERROR.UNAVAILABLE, fallbackMessage = "The wallet request failed.") {
  if (raw instanceof WalletError) return raw;
  const message = String(raw?.message ?? (typeof raw === "string" ? raw : "") ?? "").trim();
  const text = message.toLowerCase();
  let code = fallback;
  if (/not installed|not detected|no wallet|extension (is |was )?(missing|disabled|removed)|not available in this browser/.test(text)) {
    code = WALLET_ERROR.NOT_INSTALLED;
  } else if (/locked|log ?in|unlock/.test(text)) {
    code = WALLET_ERROR.LOCKED;
  } else if (raw?.code === -4 || /reject|declin|denied|cancel|closed/.test(text)) {
    code = WALLET_ERROR.REJECTED;
  } else if (/network/.test(text) && /mismatch|wrong|different|switch/.test(text)) {
    code = WALLET_ERROR.WRONG_NETWORK;
  }
  return new WalletError(code, message || fallbackMessage, { cause: raw });
}
