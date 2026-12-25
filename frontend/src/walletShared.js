import * as StellarSdk from "@stellar/stellar-sdk";
import { popupBlockedError } from "./walletCapabilities";
import { WALLET_ERROR, WalletError, normalizeWalletError } from "./walletErrors";

/** Helpers shared by the adapters that are not Freighter. */

/** How often a wallet window is checked, and how long its answer may trail its closing. */
const CLOSED_POLL_MS = 500;
export const CLOSED_GRACE_MS = 1500;

/**
 * Run a call that opens a wallet window, and notice when the browser blocks it
 * or the user closes it. Some wallet SDKs never settle in either case.
 */
export function withPopupGuard(walletName, run, win = globalThis.window) {
  if (!win || typeof win.open !== "function") return run();
  const original = win.open;
  let fail;
  let poll;
  let grace;
  const gaveUp = new Promise((_resolve, reject) => { fail = reject; });
  const watched = function (...args) {
    const opened = original.apply(win, args);
    if (!opened) {
      fail(popupBlockedError(walletName));
      return opened;
    }
    clearInterval(poll);
    poll = setInterval(() => {
      if (!opened.closed) return;
      clearInterval(poll);
      grace = setTimeout(
        () => fail(new WalletError(WALLET_ERROR.REJECTED, `The ${walletName} window was closed before it answered.`)),
        CLOSED_GRACE_MS,
      );
    }, CLOSED_POLL_MS);
    return opened;
  };
  win.open = watched;
  const restore = () => {
    clearInterval(poll);
    clearTimeout(grace);
    if (win.open === watched) win.open = original;
  };
  return Promise.race([Promise.resolve().then(run), gaveUp]).finally(restore);
}

/** Turn whatever a wallet SDK threw into a WalletError. */
export function walletFailure(error, walletName, fallbackMessage = `${walletName} did not respond.`) {
  if (error instanceof WalletError) return error;
  return normalizeWalletError(error, WALLET_ERROR.UNAVAILABLE, fallbackMessage);
}

/**
 * Refuse an envelope signed for another network. A signature whose hint is the
 * account's but which does not verify under this network's passphrase was made
 * over a different hash. Other problems are left to `verifySignedEnvelope`.
 */
export function assertSignedForNetwork(signedXdr, { address, networkPassphrase }, walletName) {
  let transaction;
  let keypair;
  try {
    transaction = StellarSdk.TransactionBuilder.fromXDR(signedXdr, networkPassphrase);
    keypair = StellarSdk.Keypair.fromPublicKey(address);
  } catch {
    return signedXdr;
  }
  const hint = keypair.signatureHint().toString("hex");
  const mine = (transaction.signatures || []).filter((item) => item.hint().toString("hex") === hint);
  const hash = transaction.hash();
  if (mine.length > 0 && !mine.some((item) => keypair.verify(hash, item.signature()))) {
    throw new WalletError(
      WALLET_ERROR.WRONG_NETWORK,
      `${walletName} signed for a different network than the one selected. Nothing was submitted.`,
    );
  }
  return signedXdr;
}
