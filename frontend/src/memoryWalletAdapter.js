import * as StellarSdk from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { WALLET_ERROR, WalletError } from "./walletErrors";

/**
 * In-memory keypair implementation of the wallet signer adapter, for tests
 * and local development only. It refuses to exist in a production build, and
 * the app only installs it when `VITE_KITEWELL_DEV_WALLET=memory` is set in a
 * development server (see walletAdapter.js `enableDevelopmentWallet`).
 *
 * Like a browser wallet, it signs with whichever account is currently
 * selected, so switching the account mid-flow produces a signature by the
 * wrong key, which the adapter boundary must catch. Test controls change the
 * account, network, lock and availability, and queue a rejection.
 *
 * @module memoryWalletAdapter
 */

/**
 * @param {object} [options]
 * @param {Array<object|string>} [options.keypairs] Keypairs or S… secrets; the first is selected.
 * @param {string} [options.network]
 * @param {string} [options.networkPassphrase]
 */
export function createMemoryWalletAdapter({
  keypairs = [StellarSdk.Keypair.random()],
  network = "TESTNET",
  networkPassphrase = StellarSdk.Networks.TESTNET,
} = {}) {
  if (import.meta.env?.PROD) {
    throw new Error("The in-memory wallet adapter is for tests and development only.");
  }
  const accounts = keypairs.map((kp) => (typeof kp === "string" ? StellarSdk.Keypair.fromSecret(kp) : kp));
  if (accounts.length === 0) throw new Error("The in-memory wallet needs at least one keypair.");

  const state = {
    selected: accounts[0],
    network,
    networkPassphrase,
    locked: false,
    available: true,
    allowed: false,
    rejectNext: null,
  };
  const listeners = new Set();
  const calls = [];

  const snapshot = () =>
    state.available
      ? {
          address: state.locked ? "" : state.selected.publicKey(),
          network: state.network,
          networkPassphrase: state.networkPassphrase,
        }
      : { address: "", network: "", networkPassphrase: "", error: { message: "Freighter extension was removed or disabled." } };
  const notify = () => listeners.forEach((listener) => listener(snapshot()));

  const guard = () => {
    if (!state.available) throw new WalletError(WALLET_ERROR.NOT_INSTALLED, "The wallet is not available.");
    if (state.locked) throw new WalletError(WALLET_ERROR.LOCKED, "The wallet is locked. Unlock it and try again.");
    if (state.rejectNext) {
      const message = state.rejectNext;
      state.rejectNext = null;
      throw new WalletError(WALLET_ERROR.REJECTED, message);
    }
  };

  return {
    id: "memory",
    calls,

    async isAvailable() {
      return state.available;
    },
    async connect() {
      calls.push(["connect"]);
      guard();
      state.allowed = true;
      return state.selected.publicKey();
    },
    async getAddress() {
      return state.available && !state.locked ? state.selected.publicKey() : null;
    },
    async getNetwork() {
      if (!state.available) throw new WalletError(WALLET_ERROR.NOT_INSTALLED, "The wallet is not available.");
      return { network: state.network, networkPassphrase: state.networkPassphrase };
    },
    async signTransaction(xdr, { networkPassphrase, address } = {}) {
      calls.push(["signTransaction", xdr, { networkPassphrase, address }]);
      guard();
      const tx = StellarSdk.TransactionBuilder.fromXDR(xdr, state.networkPassphrase);
      tx.sign(state.selected);
      return tx.toXDR();
    },
    async signAuthEntry(preimageXdr, { networkPassphrase, address } = {}) {
      calls.push(["signAuthEntry", preimageXdr, { networkPassphrase, address }]);
      guard();
      const payload = StellarSdk.hash(Buffer.from(preimageXdr, "base64"));
      return state.selected.sign(payload).toString("base64");
    },
    subscribe(listener) {
      listeners.add(listener);
      listener(snapshot());
      return () => listeners.delete(listener);
    },

    /** Test and development controls. */
    control: {
      get address() {
        return state.selected.publicKey();
      },
      keypair(index = null) {
        return index === null ? state.selected : accounts[index];
      },
      selectAccount(index) {
        state.selected = accounts[index];
        notify();
      },
      setNetwork(nextNetwork, nextPassphrase) {
        state.network = nextNetwork;
        state.networkPassphrase = nextPassphrase;
        notify();
      },
      lock() {
        state.locked = true;
        notify();
      },
      unlock() {
        state.locked = false;
        notify();
      },
      setAvailable(available) {
        state.available = available;
        notify();
      },
      rejectNext(message = "The user rejected this request.") {
        state.rejectNext = message;
      },
      /** Re-send the current state, as a polling wallet watcher would. */
      ping() {
        notify();
      },
    },
  };
}
