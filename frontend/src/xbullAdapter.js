import { unsupportedError } from "./walletCapabilities";
import { WALLET_ERROR, WalletError } from "./walletErrors";
import { assertSignedForNetwork, walletFailure } from "./walletShared";

/** xBull browser extension adapter. The extension exposes `window.xBullSDK`. */

const NAME = "xBull";

export function createXbullAdapter({ window: win = globalThis.window } = {}) {
  let address = null;
  const sdk = () => win?.xBullSDK;
  const ask = async (run) => {
    const api = sdk();
    if (!api) {
      throw new WalletError(
        WALLET_ERROR.NOT_INSTALLED,
        "The xBull browser extension is not installed. Add it, then refresh this page.",
      );
    }
    try {
      const result = await run(api);
      if (result?.error) throw result.error;
      return result;
    } catch (error) {
      throw walletFailure(error, NAME);
    }
  };

  return {
    id: "xbull",
    name: NAME,
    async isAvailable() { return Boolean(sdk()); },
    async connect() {
      const result = await ask((api) => api.getAddress());
      address = result?.address;
      if (!address) throw new WalletError(WALLET_ERROR.LOCKED, "Unlock xBull and try again.");
      return address;
    },
    async getAddress() { return address; },
    async getNetwork() { return { network: null, networkPassphrase: null }; },
    async signTransaction(xdr, { networkPassphrase, address: account }) {
      const result = await ask((api) => api.signTransaction({
        xdr,
        opts: { networkPassphrase, address: account },
      }));
      return assertSignedForNetwork(result?.signedTxXdr, {
        address: account,
        networkPassphrase,
      }, NAME);
    },
    async signAuthEntry() { throw unsupportedError(NAME, "sign Soroban authorization entries"); },
    subscribe(listener) { listener({ address }); return () => {}; },
    async disconnect() { address = null; },
  };
}
