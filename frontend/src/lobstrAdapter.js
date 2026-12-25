import { unsupportedError } from "./walletCapabilities";
import { WALLET_ERROR, WalletError } from "./walletErrors";
import { assertSignedForNetwork, walletFailure } from "./walletShared";

/**
 * LOBSTR through its signer extension. The extension takes no network
 * argument, so the returned signature is checked against the selected network.
 */

const NAME = "LOBSTR";

const loadApi = () => import("@lobstrco/signer-extension-api");

export function createLobstrAdapter({ load = loadApi } = {}) {
  let address = null;
  const ask = async (run) => {
    try {
      return await run(await load());
    } catch (error) {
      throw walletFailure(error, NAME);
    }
  };
  const isAvailable = () => ask((api) => api.isConnected()).then(Boolean, () => false);

  return {
    id: "lobstr",
    name: NAME,
    isAvailable,
    async connect() {
      if (!(await isAvailable())) {
        throw new WalletError(
          WALLET_ERROR.NOT_INSTALLED,
          "The LOBSTR signer extension is not installed. Add it from the Chrome Web Store, then refresh.",
        );
      }
      address = await ask((api) => api.getPublicKey());
      if (!address) throw new WalletError(WALLET_ERROR.LOCKED, "Unlock the LOBSTR extension and try again.");
      return address;
    },
    async getAddress() { return address; },
    async getNetwork() { return { network: null, networkPassphrase: null }; },
    async signTransaction(xdr, { networkPassphrase, address: account }) {
      const signed = await ask((api) => api.signTransaction(xdr));
      if (!signed) throw new WalletError(WALLET_ERROR.REJECTED, "Signing was rejected in LOBSTR.");
      return assertSignedForNetwork(signed, { address: account, networkPassphrase }, NAME);
    },
    async signAuthEntry() { throw unsupportedError(NAME, "sign Soroban authorization entries"); },
    subscribe(listener) { listener({ address }); return () => {}; },
    async disconnect() { address = null; },
  };
}
