import { WalletError } from "./walletErrors";

/**
 * What each wallet can actually do. A feature that needs a capability a wallet
 * lacks is disabled with an explanation instead of failing at sign time.
 *
 * Sources: the APIs of `@stellar/freighter-api`, `@albedo-link/intent`,
 * `@creit.tech/xbull-wallet-connect`, `@lobstrco/signer-extension-api`,
 * `@ledgerhq/hw-app-str` and the `stellar_signXDR` WalletConnect method.
 */
export const CAPABILITY = Object.freeze({
  SIGN_TRANSACTION: "signTransaction",
  SIGN_AUTH_ENTRY: "signAuthEntry",
  SIGN_MESSAGE: "signMessage",
  REPORT_NETWORK: "reportNetwork",
  REPORT_ACCOUNT_CHANGES: "reportAccountChanges",
});

const matrix = (signTransaction, signAuthEntry, signMessage, reportNetwork, reportAccountChanges) =>
  Object.freeze({ signTransaction, signAuthEntry, signMessage, reportNetwork, reportAccountChanges });

export const WALLET_CAPABILITIES = Object.freeze({
  //               tx     auth   message network account
  freighter:     matrix(true, true, true, true, true),
  albedo:        matrix(true, false, true, false, false),
  xbull:         matrix(true, false, true, false, false),
  lobstr:        matrix(true, false, true, false, false),
  walletconnect: matrix(true, false, false, true, false),
  ledger:        matrix(true, true, false, false, false),
});

export const UNSUPPORTED_CODE = "WALLET_UNSUPPORTED";
export const POPUP_BLOCKED_CODE = "WALLET_POPUP_BLOCKED";

/**
 * Whether the wallet has `capability`. Adapters outside the matrix (the
 * development and test adapters) are treated as able to do everything.
 */
export function hasCapability(walletId, capability) {
  const row = WALLET_CAPABILITIES[walletId];
  return row ? row[capability] === true : true;
}

const ACTIONS = {
  signTransaction: "sign transactions",
  signAuthEntry: "sign Soroban authorization entries",
  signMessage: "sign messages",
  reportNetwork: "report its network",
  reportAccountChanges: "report account changes",
};

/** Why a feature needing `capability` is unavailable with this wallet, or "". */
export function capabilityBlockReason(walletId, walletName, capability) {
  if (hasCapability(walletId, capability)) return "";
  return `${walletName} cannot ${ACTIONS[capability]}. Connect a wallet that can, such as Freighter.`;
}

export const unsupportedError = (walletName, what) =>
  new WalletError(UNSUPPORTED_CODE, `${walletName} cannot ${what}.`);

export const popupBlockedError = (walletName) =>
  new WalletError(
    POPUP_BLOCKED_CODE,
    `Your browser blocked the ${walletName} window. Allow pop-ups for this site (the blocked pop-up icon in the address bar), then try again.`,
  );
