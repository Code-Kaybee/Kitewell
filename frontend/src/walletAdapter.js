import * as StellarSdk from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { findNetworkByPassphrase } from "./network";
import { createFreighterAdapter } from "./freighterAdapter";
import { WALLET_ERROR, WalletError, normalizeWalletError } from "./walletErrors";

export { WALLET_ERROR, WalletError, isWalletError, normalizeWalletError } from "./walletErrors";

/**
 * Wallet signer adapter boundary.
 *
 * Every wallet call in the Lab goes through the active adapter. An adapter
 * implements:
 *
 * ```js
 * {
 *   id: string,
 *   isAvailable(): Promise<boolean>,
 *   connect(): Promise<string>,                 // asks for access, returns G…
 *   getAddress(): Promise<string|null>,         // null when locked/not allowed
 *   getNetwork(): Promise<{ network: string, networkPassphrase: string }>,
 *   signTransaction(xdr, { networkPassphrase, address }): Promise<string>,
 *   signAuthEntry(preimageXdr, { networkPassphrase, address }): Promise<string>, // base64 signature
 *   subscribe(listener): () => void,            // listener({ address, network, networkPassphrase, error })
 * }
 * ```
 *
 * Adapters throw {@link WalletError}s. The Freighter adapter
 * (`freighterAdapter.js`) is the only module that imports
 * `@stellar/freighter-api`; `memoryWalletAdapter.js` signs with in-memory
 * keypairs for tests and, behind an explicit development flag, local work.
 *
 * {@link signTransactionWithWallet} and {@link signAuthEntryWithWallet} check
 * what the wallet returns (same transaction hash, a valid signature by the
 * expected address) before anything uses it.
 *
 * @module walletAdapter
 */

let activeAdapter = null;
const changeListeners = new Set();

/**
 * The adapter every wallet call uses: the one installed with
 * {@link setWalletAdapter}, otherwise the Freighter adapter.
 */
export function getWalletAdapter() {
  if (!activeAdapter) activeAdapter = createFreighterAdapter();
  return activeAdapter;
}

/**
 * Replace the active adapter (tests, the development adapter). Passing
 * `null` falls back to the default adapter on next use.
 */
export function setWalletAdapter(adapter) {
  activeAdapter = adapter;
  changeListeners.forEach((listener) => listener(adapter));
}

/** Be told when the active adapter itself is replaced. */
export function onWalletAdapterChange(listener) {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

function networkLabel(passphrase, fallback) {
  return findNetworkByPassphrase(passphrase)?.label || fallback || "an unknown network";
}

/**
 * The one network guard: refuse to sign when the wallet's network differs
 * from `expectedPassphrase`, the network the caller captured for the flow. A wallet
 * on a custom network that matches no Lab network is named by its own label.
 *
 * @throws {WalletError} `WRONG_NETWORK`.
 */
export async function assertWalletNetwork(expectedPassphrase, { subject } = {}) {
  if (!expectedPassphrase) throw new Error("A network passphrase is required to check the wallet network.");
  const wallet = await getWalletAdapter().getNetwork();
  const passphrase = wallet?.networkPassphrase;
  if (!passphrase || passphrase === expectedPassphrase) return wallet;

  const walletLabel = networkLabel(passphrase, wallet.network);
  const expectedLabel = subject ?? `the lab is on ${networkLabel(expectedPassphrase)}`;
  throw new WalletError(
    WALLET_ERROR.WRONG_NETWORK,
    `${getWalletAdapter().name ?? "Freighter"} is on ${walletLabel} but ${expectedLabel}. Switch either side to match before signing.`
  );
}

function signedBy(transaction, address) {
  const keypair = StellarSdk.Keypair.fromPublicKey(address);
  const hint = keypair.signatureHint().toString("hex");
  const hash = transaction.hash();
  return (transaction.signatures || []).some(
    (signature) => signature.hint().toString("hex") === hint && keypair.verify(hash, signature.signature())
  );
}

/**
 * Check a wallet-signed envelope: it must be the same transaction (hash) and
 * carry a valid signature by `address`. Fee bumps are checked on their outer
 * envelope.
 *
 * @returns {object} The parsed signed transaction.
 * @throws {WalletError} `WRONG_ACCOUNT` when the signature is missing or by
 *   another key; `UNAVAILABLE` when the wallet returned another transaction.
 */
export function verifySignedEnvelope(signedXdr, { unsignedXdr, address, networkPassphrase }) {
  let signed;
  try {
    signed = StellarSdk.TransactionBuilder.fromXDR(signedXdr, networkPassphrase);
  } catch (error) {
    throw new WalletError(WALLET_ERROR.UNAVAILABLE, "The wallet returned an envelope that could not be read.", { cause: error });
  }
  const expected = StellarSdk.TransactionBuilder.fromXDR(unsignedXdr, networkPassphrase);
  if (!signed.hash().equals(expected.hash())) {
    throw new WalletError(
      WALLET_ERROR.UNAVAILABLE,
      "The wallet returned a different transaction than the one sent for signing. Nothing was submitted."
    );
  }
  if (!signedBy(signed, address)) {
    throw new WalletError(
      WALLET_ERROR.WRONG_ACCOUNT,
      `The wallet did not sign with ${address}. Switch the wallet back to that account, or reconnect.`
    );
  }
  return signed;
}

/**
 * Sign a transaction through the active adapter after the network guard,
 * then verify the result. Existing signatures on the envelope are kept by the
 * wallet; the check only needs one valid signature by `address`.
 *
 * @returns {Promise<object>} Parsed signed transaction.
 */
export async function signTransactionWithWallet(unsignedXdr, { address, networkPassphrase }) {
  await assertWalletNetwork(networkPassphrase);
  const adapter = getWalletAdapter();
  const signedXdr = await adapter.signTransaction(unsignedXdr, { address, networkPassphrase });
  return verifySignedEnvelope(signedXdr, { unsignedXdr, address, networkPassphrase });
}

/**
 * Sign a Soroban authorization preimage through the active adapter and check
 * the signature is by `address` over this preimage.
 *
 * @returns {Promise<string>} Base64 ed25519 signature.
 */
export async function signAuthEntryWithWallet(preimageXdr, { address, networkPassphrase }) {
  await assertWalletNetwork(networkPassphrase);
  const signature = await getWalletAdapter().signAuthEntry(preimageXdr, { address, networkPassphrase });
  const bytes = Buffer.from(String(signature || ""), "base64");
  const payload = StellarSdk.hash(Buffer.from(preimageXdr, "base64"));
  if (bytes.length !== 64 || !StellarSdk.Keypair.fromPublicKey(address).verify(payload, bytes)) {
    throw new WalletError(WALLET_ERROR.WRONG_ACCOUNT, `The wallet's signature is not by ${address} over this entry.`);
  }
  return bytes.toString("base64");
}

/**
 * Subscribe to wallet address and network changes on the active adapter,
 * calling `listener` only when the value actually changes. Survives the
 * adapter being replaced.
 *
 * @param {(state: { address: string|null, network: string|null, networkPassphrase: string|null, error: WalletError|null }) => void} listener
 * @returns {() => void} Unsubscribe.
 */
export function watchWallet(listener) {
  let last = null;
  let unsubscribeAdapter = null;
  const emit = (state) => {
    const next = {
      address: state?.address || null,
      network: state?.network || null,
      networkPassphrase: state?.networkPassphrase || null,
      error: state?.error ? normalizeWalletError(state.error) : null,
    };
    const key = JSON.stringify([next.address, next.networkPassphrase, next.error?.code ?? null]);
    if (key === last) return;
    last = key;
    listener(next);
  };
  const attach = () => {
    unsubscribeAdapter?.();
    unsubscribeAdapter = null;
    try {
      unsubscribeAdapter = getWalletAdapter().subscribe(emit);
    } catch (error) {
      emit({ error });
    }
  };
  attach();
  const stopAdapterChanges = onWalletAdapterChange(() => {
    last = null;
    attach();
  });
  return () => {
    stopAdapterChanges();
    unsubscribeAdapter?.();
  };
}

/**
 * Install the in-memory development wallet when, and only when, a development
 * server runs with `VITE_KITEWELL_DEV_WALLET=memory`. Production builds
 * compile this branch away, so the development adapter never ships.
 * `VITE_KITEWELL_DEV_WALLET_SECRET` may hold a throwaway Testnet secret;
 * otherwise a random keypair is used.
 *
 * @returns {Promise<boolean>} Whether the development wallet was installed.
 */
export async function enableDevelopmentWallet() {
  if (!import.meta.env.DEV || import.meta.env.VITE_KITEWELL_DEV_WALLET !== "memory") return false;
  const { createMemoryWalletAdapter } = await import("./memoryWalletAdapter");
  const secret = import.meta.env.VITE_KITEWELL_DEV_WALLET_SECRET;
  setWalletAdapter(createMemoryWalletAdapter(secret ? { keypairs: [secret] } : {}));
  console.warn("Kitewell: using the in-memory development wallet. Never use real funds with it.");
  return true;
}
