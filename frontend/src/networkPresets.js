import * as StellarSdk from "@stellar/stellar-sdk";

/** The built-in networks. The build also reads these for the page's
 * Content-Security-Policy (`csp.js`), so this module must not need a browser. */
export const NETWORKS = {
  TESTNET: {
    id: "TESTNET",
    label: "Testnet",
    horizonUrl: "https://horizon-testnet.stellar.org",
    rpcUrl: "https://soroban-testnet.stellar.org",
    passphrase: StellarSdk.Networks.TESTNET,
    explorerBase: "https://stellar.expert/explorer/testnet",
    friendbotUrl: "https://friendbot.stellar.org",
  },
  FUTURENET: {
    id: "FUTURENET",
    label: "Futurenet",
    horizonUrl: "https://horizon-futurenet.stellar.org",
    rpcUrl: "https://rpc-futurenet.stellar.org",
    passphrase: StellarSdk.Networks.FUTURENET,
    explorerBase: "https://stellar.expert/explorer/futurenet",
    friendbotUrl: null,
  },
};
