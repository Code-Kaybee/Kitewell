import * as freighter from "@stellar/freighter-api";
import { WALLET_ERROR, WalletError, normalizeWalletError } from "./walletErrors";

/**
 * The Freighter implementation of the wallet signer adapter (see
 * walletAdapter.js). This is the only module that imports
 * `@stellar/freighter-api`; everything else talks to the adapter.
 *
 * @module freighterAdapter
 */

const WATCH_INTERVAL_MS = 3000;

function read(source, name) {
  // Read lazily: a test double may leave out functions a given test never calls.
  try {
    return source[name];
  } catch {
    return undefined;
  }
}

async function callOn(source, name, ...args) {
  const fn = read(source, name);
  if (typeof fn !== "function") {
    throw new WalletError(WALLET_ERROR.NOT_INSTALLED, "Freighter is not available in this browser.");
  }
  try {
    return await fn(...args);
  } catch (error) {
    throw normalizeWalletError(error, WALLET_ERROR.UNAVAILABLE, "Freighter did not respond.");
  }
}

/**
 * Create the Freighter adapter.
 *
 * @param {object} [options]
 * @param {object} [options.api] The Freighter API to call; defaults to
 *   `@stellar/freighter-api`. Tests pass an object of stub functions.
 */
export function createFreighterAdapter({ api: source = freighter } = {}) {
  const api = (name) => read(source, name);
  const call = (name, ...args) => callOn(source, name, ...args);
  return {
    id: "freighter",

    async isAvailable() {
      try {
        const result = await call("isConnected");
        return Boolean(result?.isConnected);
      } catch {
        return false;
      }
    },

    async connect() {
      if (!(await this.isAvailable())) {
        throw new WalletError(
          WALLET_ERROR.NOT_INSTALLED,
          "Freighter is not installed. Get it from freighter.app, set Testnet, then refresh."
        );
      }
      const permission = await call("setAllowed");
      if (permission?.error || !permission?.isAllowed) {
        throw normalizeWalletError(
          permission?.error ?? "Connection denied. Allow Kitewell in Freighter to continue.",
          WALLET_ERROR.REJECTED,
          "Connection denied. Allow Kitewell in Freighter to continue."
        );
      }
      const result = await call("getAddress");
      if (result?.error || !result?.address) {
        throw normalizeWalletError(
          result?.error ?? "Could not read the address from Freighter. Unlock Freighter and try again.",
          WALLET_ERROR.LOCKED,
          "Could not read the address from Freighter."
        );
      }
      return result.address;
    },

    async getAddress() {
      const result = await call("getAddress");
      return result?.error || !result?.address ? null : result.address;
    },

    async getNetwork() {
      const result = await call("getNetwork");
      if (result?.error) {
        throw normalizeWalletError(result.error, WALLET_ERROR.UNAVAILABLE, "Could not read the network from Freighter.");
      }
      return { network: result?.network ?? null, networkPassphrase: result?.networkPassphrase ?? null };
    },

    async signTransaction(xdr, { networkPassphrase, address }) {
      const result = await call("signTransaction", xdr, { networkPassphrase, address });
      if (result?.error || !result?.signedTxXdr) {
        // An unexplained failure stays a cancellation, as before.
        throw normalizeWalletError(
          result?.error ?? "Transaction signing was rejected in Freighter.",
          WALLET_ERROR.REJECTED,
          "Transaction signing was rejected in Freighter."
        );
      }
      return result.signedTxXdr;
    },

    async signAuthEntry(preimageXdr, { networkPassphrase, address }) {
      const result = await call("signAuthEntry", preimageXdr, { networkPassphrase, address });
      if (result?.error || !result?.signedAuthEntry) {
        throw normalizeWalletError(
          result?.error ?? "Signing was rejected in Freighter.",
          WALLET_ERROR.REJECTED,
          "Signing was rejected in Freighter."
        );
      }
      const value = result.signedAuthEntry;
      return typeof value === "string" ? value : globalThis.btoa(String.fromCharCode(...new Uint8Array(value)));
    },

    subscribe(listener) {
      const Watch = api("WatchWalletChanges");
      if (typeof Watch === "function") {
        const watcher = new Watch(WATCH_INTERVAL_MS);
        const started = watcher.watch((state) => listener(state));
        if (started?.error) listener({ error: started.error });
        return () => watcher.stop();
      }
      // Fallback: poll address and network.
      let stopped = false;
      const poll = async () => {
        if (stopped) return;
        try {
          const [address, network] = await Promise.all([this.getAddress(), this.getNetwork()]);
          listener({ address, ...network });
        } catch (error) {
          listener({ error });
        }
      };
      poll();
      const timer = setInterval(poll, WATCH_INTERVAL_MS);
      return () => {
        stopped = true;
        clearInterval(timer);
      };
    },
  };
}
