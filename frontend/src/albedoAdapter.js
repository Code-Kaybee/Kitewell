import { Networks } from "@stellar/stellar-sdk";
import { unsupportedError } from "./walletCapabilities";
import { assertSignedForNetwork, walletFailure, withPopupGuard } from "./walletShared";

/** Albedo: a web wallet that asks in its own window. It has no network to report. */

const NAME = "Albedo";
const NETWORK_NAMES = { [Networks.TESTNET]: "testnet", [Networks.PUBLIC]: "public" };

const loadAlbedo = () => import("@albedo-link/intent").then((module) => module.default);

export function createAlbedoAdapter({ load = loadAlbedo, window: win } = {}) {
  let address = null;
  const ask = async (run) => {
    try {
      const albedo = await load();
      return await withPopupGuard(NAME, () => run(albedo), win);
    } catch (error) {
      throw walletFailure(error, NAME);
    }
  };

  return {
    id: "albedo",
    name: NAME,
    async isAvailable() { return true; },
    async connect() {
      const result = await ask((albedo) => albedo.publicKey({}));
      address = result.pubkey;
      return address;
    },
    async getAddress() { return address; },
    async getNetwork() { return { network: null, networkPassphrase: null }; },
    async signTransaction(xdr, { networkPassphrase, address: account }) {
      const network = NETWORK_NAMES[networkPassphrase];
      if (!network) throw unsupportedError(NAME, "sign for this network (only Testnet and Mainnet)");
      const result = await ask((albedo) => albedo.tx({ xdr, pubkey: account, network, submit: false }));
      return assertSignedForNetwork(result.signed_envelope_xdr, { address: account, networkPassphrase }, NAME);
    },
    async signAuthEntry() { throw unsupportedError(NAME, "sign Soroban authorization entries"); },
    subscribe(listener) { listener({ address }); return () => {}; },
    async disconnect() { address = null; },
  };
}
