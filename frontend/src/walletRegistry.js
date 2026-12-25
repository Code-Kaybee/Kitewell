import { Networks } from "@stellar/stellar-sdk";
import { persistentStore } from "./persistentStore.js";
import { captureNetworkContext } from "./networkContext";
import { createFreighterAdapter } from "./freighterAdapter";
import { getWalletAdapter, setWalletAdapter } from "./walletAdapter";
import { WALLET_CAPABILITIES } from "./walletCapabilities";
import { WALLET_ERROR, WalletError } from "./walletErrors";

/**
 * The wallets the Lab offers. Every adapter except Freighter's is imported on
 * first use, so a wallet nobody picks costs nothing on first load.
 */
export const WALLETS = Object.freeze([
  {
    id: "freighter",
    name: "Freighter",
    kind: "Browser extension",
    // Whatever is installed stays (the development wallet, a test stub), unless
    // another picked wallet is active.
    load: async () => (isPickedWallet(getWalletAdapter()) ? createFreighterAdapter() : getWalletAdapter()),
  },
  {
    id: "albedo",
    name: "Albedo",
    kind: "Web wallet, opens a window",
    popup: true,
    networks: [Networks.TESTNET, Networks.PUBLIC],
    load: async () => (await import("./albedoAdapter.js")).createAlbedoAdapter(),
  },
  {
    id: "xbull",
    name: "xBull",
    kind: "Extension or web app, opens a window",
    popup: true,
    load: async () => (await import("./xbullAdapter.js")).createXbullAdapter(),
  },
  {
    id: "lobstr",
    name: "LOBSTR",
    kind: "LOBSTR signer extension",
    load: async () => (await import("./lobstrAdapter.js")).createLobstrAdapter(),
  },
  {
    id: "walletconnect",
    name: "WalletConnect",
    kind: "Phone wallet, scan a code",
    needsProjectId: true,
    networks: [Networks.TESTNET, Networks.PUBLIC],
    load: async ({ projectId, networkPassphrase, onUri }) =>
      (await import("./walletConnectAdapter.js")).createWalletConnectAdapter({ projectId, networkPassphrase, onUri }),
  },
  {
    id: "ledger",
    name: "Ledger",
    kind: "Hardware device over USB",
    needsWebHid: true,
    load: async ({ accountIndex, onPrompt }) =>
      (await import("./ledgerAdapter.js")).createLedgerAdapter({ accountIndex, onPrompt }),
  },
]);

export const WALLET_IDS = WALLETS.map((wallet) => wallet.id);

const isPickedWallet = (adapter) => adapter.id !== "freighter" && WALLET_IDS.includes(adapter.id);

const findWallet = (id) => WALLETS.find((wallet) => wallet.id === id) ?? null;

export const projectIdFromBuild = () => import.meta.env?.VITE_WALLETCONNECT_PROJECT_ID || "";

/** The picker's rows: capabilities and, where a wallet cannot be used, why. */
export function walletOptions({
  networkPassphrase = captureNetworkContext().passphrase,
  projectId = projectIdFromBuild(),
  hid = globalThis.navigator?.hid,
} = {}) {
  return WALLETS.map(({ id, name, kind, popup = false, networks, needsProjectId, needsWebHid }) => {
    let disabledReason = "";
    if (needsProjectId && !projectId) disabledReason = "This build has no WalletConnect project id (VITE_WALLETCONNECT_PROJECT_ID).";
    else if (networks && !networks.includes(networkPassphrase)) disabledReason = `${name} works on Testnet and Mainnet only.`;
    // No button at all where the browser can never offer the wallet.
    const unavailableReason = needsWebHid && !hid
      ? `${name} needs WebHID, which Firefox and Safari do not have. Use Chrome or Edge.`
      : "";
    return { id, name, kind, popup, capabilities: WALLET_CAPABILITIES[id], disabledReason, unavailableReason };
  });
}

/**
 * Give an adapter its name and capabilities. A wallet that cannot report its
 * network must not sign until the user has confirmed which network it is for.
 */
export function describeAdapter(adapter, wallet) {
  if (wallet.id === "freighter") return adapter;
  const capabilities = WALLET_CAPABILITIES[wallet.id];
  const described = { ...adapter, name: wallet.name, capabilities };
  if (capabilities.reportNetwork) return described;
  let confirmed = null;
  return {
    ...described,
    confirmNetwork(passphrase) { confirmed = passphrase; },
    confirmedNetwork: () => confirmed,
    async getNetwork() {
      if (!confirmed) {
        throw new WalletError(
          WALLET_ERROR.WRONG_NETWORK,
          `${wallet.name} does not report its network. Confirm the network it will sign for first.`,
        );
      }
      return { network: null, networkPassphrase: confirmed };
    },
  };
}

/**
 * Connect the chosen wallet. The previous one stays active until the new one
 * has answered, so a cancelled connect changes nothing.
 *
 * @returns {Promise<{ address: string, adapter: object }>}
 */
export async function connectWallet(id, {
  onUri,
  onPrompt,
  accountIndex,
  projectId = projectIdFromBuild(),
  networkPassphrase = captureNetworkContext().passphrase,
  store = persistentStore,
  wallets = WALLETS,
} = {}) {
  const wallet = wallets.find((item) => item.id === id);
  if (!wallet) throw new WalletError(WALLET_ERROR.UNAVAILABLE, "Unknown wallet.");
  const adapter = describeAdapter(await wallet.load({ projectId, networkPassphrase, onUri, onPrompt, accountIndex }), wallet);
  const address = await adapter.connect();
  const previous = getWalletAdapter();
  if (previous.id !== adapter.id) await previous.disconnect?.();
  setWalletAdapter(adapter);
  store.writeSetting("wallet", id);
  return { address, adapter };
}

/** End the wallet's session and forget the choice. */
export async function disconnectWallet({ store = persistentStore } = {}) {
  const adapter = getWalletAdapter();
  store.writeSetting("wallet", undefined);
  if (!isPickedWallet(adapter)) return;
  setWalletAdapter(null);
  await adapter.disconnect?.();
}

export function rememberedWalletId(store = persistentStore) {
  const id = store.snapshot("wallet");
  return findWallet(id) ? id : null;
}
