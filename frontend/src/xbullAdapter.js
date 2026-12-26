import { unsupportedError, popupBlockedError } from "./walletCapabilities";
import { assertSignedForNetwork, walletFailure, withPopupGuard } from "./walletShared";

/**
 * xBull through its connect bridge (extension or web app). The bridge opens a
 * window per request and is closed after each one.
 */

const NAME = "xBull";

const loadBridge = () =>
  import("@creit.tech/xbull-wallet-connect").then((module) => () => new module.xBullWalletConnect());

export function createXbullAdapter({ load = loadBridge, window: win } = {}) {
  let address = null;
  const ask = async (run) => {
    let bridge;
    try {
      const createBridge = await load();
      return await withPopupGuard(NAME, async () => {
        bridge = createBridge();
        return run(bridge);
      }, win);
    } catch (error) {
      // The bridge's own wording when the window never opened.
      if (/wallet is not open/i.test(String(error?.message))) throw popupBlockedError(NAME);
      throw walletFailure(error, NAME);
    } finally {
      bridge?.closeConnections?.();
    }
  };

  return {
    id: "xbull",
    name: NAME,
    async isAvailable() { return true; },
    async connect() {
      address = await ask((bridge) => bridge.connect({ canRequestPublicKey: true, canRequestSign: true }));
      return address;
    },
    async getAddress() { return address; },
    async getNetwork() { return { network: null, networkPassphrase: null }; },
    async signTransaction(xdr, { networkPassphrase, address: account }) {
      const signed = await ask((bridge) => bridge.sign({ xdr, publicKey: account, network: networkPassphrase }));
      return assertSignedForNetwork(signed, { address: account, networkPassphrase }, NAME);
    },
    async signAuthEntry() { throw unsupportedError(NAME, "sign Soroban authorization entries"); },
    subscribe(listener) { listener({ address }); return () => {}; },
    async disconnect() { address = null; },
  };
}
