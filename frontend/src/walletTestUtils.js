import * as StellarSdk from "@stellar/stellar-sdk";
import { createFreighterAdapter } from "./freighterAdapter";
import { createMemoryWalletAdapter } from "./memoryWalletAdapter";
import { captureNetworkContext } from "./networkContext";
import { setWalletAdapter } from "./walletAdapter";

/**
 * Test helpers for the wallet adapter boundary. Tests install either an
 * in-memory keypair wallet or an adapter stub instead of mocking the
 * Freighter package. Not imported by application code.
 *
 * @module walletTestUtils
 */

/**
 * Every keypair created with `Keypair.random()` while tests run, by public
 * key, so a stub wallet can sign for whatever account a test uses.
 */
const keyring = new Map();
if (!StellarSdk.Keypair.random.__kitewellKeyring) {
  const random = StellarSdk.Keypair.random;
  const recording = function (...args) {
    const keypair = random.apply(this, args);
    keyring.set(keypair.publicKey(), keypair);
    return keypair;
  };
  recording.__kitewellKeyring = true;
  StellarSdk.Keypair.random = recording;
}

/** Register a keypair the stub wallet may sign with. */
export function rememberKeypair(keypair) {
  keyring.set(keypair.publicKey(), keypair);
  return keypair;
}

/**
 * Install an in-memory wallet as the active adapter and return it.
 * `adapter.control` switches account/network, locks, and queues rejections;
 * `adapter.calls` records sign requests.
 */
export function installMemoryWallet(options = {}) {
  const adapter = createMemoryWalletAdapter(options);
  setWalletAdapter(adapter);
  return adapter;
}

/**
 * Install an adapter stub built from Freighter-shaped stub functions
 * (`isConnected`, `setAllowed`, `getAddress`, `getNetwork` or
 * `getNetworkDetails`, `signTransaction`, `signAuthEntry`). The stub behaves
 * like the wallet holding the requested account's key: after the stub's
 * `signTransaction` answers, it adds a real signature by `address` (from
 * keypairs made with `Keypair.random()` or {@link rememberKeypair}) when the
 * stub echoed the requested envelope unchanged. A stub returning another
 * transaction, or an account with no known key, is left as is, so the
 * adapter boundary's check still applies.
 */
export function installWalletStub(api = {}) {
  const network = async () => {
    const fn = api.getNetwork ?? api.getNetworkDetails;
    if (typeof fn === "function") {
      const result = await fn();
      if (result) return result;
    }
    const active = captureNetworkContext();
    return { network: active.id, networkPassphrase: active.passphrase };
  };
  const base = createFreighterAdapter({ api: { ...api, getNetwork: network } });
  const adapter = {
    ...base,
    id: "stub",
    async signTransaction(xdr, options) {
      const signedXdr = await base.signTransaction(xdr, options);
      return signAsWallet(signedXdr, xdr, options);
    },
    subscribe() {
      return () => {};
    },
  };
  setWalletAdapter(adapter);
  return adapter;
}

function signAsWallet(signedXdr, unsignedXdr, { networkPassphrase, address }) {
  const keypair = keyring.get(address);
  if (!keypair) return signedXdr;
  let signed;
  try {
    signed = StellarSdk.TransactionBuilder.fromXDR(signedXdr, networkPassphrase);
    const requested = StellarSdk.TransactionBuilder.fromXDR(unsignedXdr, networkPassphrase);
    if (!signed.hash().equals(requested.hash())) return signedXdr;
  } catch {
    return signedXdr;
  }
  // Only an echo of the request (no signature added) is treated as "the
  // wallet signs": a stub that signed with some other key keeps its answer.
  const requestedCount = StellarSdk.TransactionBuilder.fromXDR(unsignedXdr, networkPassphrase).signatures.length;
  if (signed.signatures.length !== requestedCount) return signedXdr;
  signed.sign(keypair);
  return signed.toXDR();
}

/** Go back to the default (Freighter) adapter. */
export function resetWalletAdapter() {
  setWalletAdapter(null);
}
