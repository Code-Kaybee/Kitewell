import { Networks } from "@stellar/stellar-sdk";
import { unsupportedError } from "./walletCapabilities";
import { WALLET_ERROR, WalletError } from "./walletErrors";
import { assertSignedForNetwork, walletFailure } from "./walletShared";

/**
 * WalletConnect v2. A session is asked for exactly one Stellar chain, the
 * selected network's, and is ended when the user disconnects.
 */

const NAME = "WalletConnect";
const CHAINS = { [Networks.TESTNET]: "stellar:testnet", [Networks.PUBLIC]: "stellar:pubnet" };
const SIGN_METHOD = "stellar_signXDR";
/** The user has to scan a code and approve; requests are approved on a phone. */
export const APPROVAL_TIMEOUT_MS = 5 * 60_000;
export const REQUEST_TIMEOUT_MS = 5 * 60_000;

export const chainForPassphrase = (passphrase) => CHAINS[passphrase] ?? null;

const loadSignClient = () => import("@walletconnect/sign-client").then((module) => module.default ?? module.SignClient);

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new WalletError(WALLET_ERROR.UNAVAILABLE, message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function sessionFailure(error) {
  if (error instanceof WalletError) return error;
  const message = String(error?.message ?? error ?? "");
  if (/expired|no matching key|session topic|unknown session/i.test(message)) {
    return new WalletError(WALLET_ERROR.UNAVAILABLE, "The WalletConnect session ended. Disconnect and connect again.", { cause: error });
  }
  if (/relay|websocket|socket|publish|connection interrupted/i.test(message)) {
    return new WalletError(WALLET_ERROR.UNAVAILABLE, "The WalletConnect relay is unreachable. Check your connection and try again.", { cause: error });
  }
  return walletFailure(error, NAME);
}

/**
 * @param {object} options
 * @param {string} options.projectId WalletConnect Cloud project id.
 * @param {string} options.networkPassphrase The network the session is scoped to.
 * @param {(uri: string) => void} [options.onUri] Show this pairing URI to the user.
 * @param {() => Promise<object>} [options.load] Resolves to the SignClient class.
 */
export function createWalletConnectAdapter({ projectId, networkPassphrase, onUri, load = loadSignClient, metadata } = {}) {
  const chainId = chainForPassphrase(networkPassphrase);
  let client = null;
  let session = null;
  let address = null;

  const end = () => { session = null; address = null; };
  const requireSession = () => {
    if (!client || !session) {
      throw new WalletError(WALLET_ERROR.UNAVAILABLE, "The WalletConnect session ended. Disconnect and connect again.");
    }
  };

  return {
    id: "walletconnect",
    name: NAME,
    async isAvailable() { return Boolean(projectId && chainId); },
    async connect() {
      if (!projectId) throw new WalletError(WALLET_ERROR.UNAVAILABLE, "This build has no WalletConnect project id.");
      if (!chainId) throw unsupportedError(NAME, "connect on this network (only Testnet and Mainnet)");
      try {
        const SignClient = await load();
        client = await SignClient.init({
          projectId,
          metadata: metadata ?? {
            name: "Kitewell",
            description: "Stellar Testnet wallet lab",
            url: globalThis.location?.origin ?? "",
            icons: [],
          },
        });
        const { uri, approval } = await client.connect({
          requiredNamespaces: { stellar: { methods: [SIGN_METHOD], chains: [chainId], events: [] } },
        });
        if (uri) onUri?.(uri);
        session = await withTimeout(approval(), APPROVAL_TIMEOUT_MS, "The WalletConnect request was not approved in time.");
        const accounts = session?.namespaces?.stellar?.accounts ?? [];
        const account = accounts.find((item) => item.startsWith(`${chainId}:`));
        if (!account) {
          throw new WalletError(WALLET_ERROR.WRONG_NETWORK, "The wallet approved no account on the selected network.");
        }
        address = account.slice(chainId.length + 1);
        return address;
      } catch (error) {
        end();
        throw sessionFailure(error);
      }
    },
    async getAddress() { return address; },
    async getNetwork() {
      requireSession();
      return { network: chainId, networkPassphrase };
    },
    async signTransaction(xdr, { networkPassphrase: wanted, address: account }) {
      requireSession();
      if (wanted !== networkPassphrase) {
        throw new WalletError(
          WALLET_ERROR.WRONG_NETWORK,
          "This WalletConnect session is for another network. Disconnect and connect again.",
        );
      }
      let result;
      try {
        result = await withTimeout(
          client.request({ topic: session.topic, chainId, request: { method: SIGN_METHOD, params: { xdr } } }),
          REQUEST_TIMEOUT_MS,
          "The wallet did not answer in time. Check your phone and the WalletConnect relay.",
        );
      } catch (error) {
        throw sessionFailure(error);
      }
      if (!result?.signedXDR) throw new WalletError(WALLET_ERROR.REJECTED, "Signing was rejected in the wallet.");
      return assertSignedForNetwork(result.signedXDR, { address: account, networkPassphrase }, NAME);
    },
    async signAuthEntry() { throw unsupportedError(NAME, "sign Soroban authorization entries"); },
    subscribe(listener) {
      listener({ address, networkPassphrase });
      const current = client;
      if (!current?.on) return () => {};
      const ended = (event) => {
        if (!session || event?.topic !== session.topic) return;
        end();
        listener({ error: new WalletError(WALLET_ERROR.UNAVAILABLE, "The WalletConnect session ended.") });
      };
      current.on("session_delete", ended);
      current.on("session_expire", ended);
      return () => {
        current.off?.("session_delete", ended);
        current.off?.("session_expire", ended);
      };
    },
    async disconnect() {
      const ending = session;
      end();
      if (!client || !ending) return;
      try {
        await client.disconnect({ topic: ending.topic, reason: { code: 6000, message: "User disconnected." } });
      } catch {
        /* already gone on the relay */
      }
    },
  };
}
