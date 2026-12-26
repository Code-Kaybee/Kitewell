import * as StellarSdk from "@stellar/stellar-sdk";
import { getActiveNetwork, getActiveNetworkId } from "./network";
import { persistentStore } from "./persistentStore.js";

/**
 * Issue #786: the active network as an injected value.
 *
 * A flow captures the network context once, at its start, and passes the
 * captured value through build, sign, submit and watch. If the selected
 * network (or the custom network details) changes while the flow is running,
 * the flow stops before it signs or submits and names both networks.
 */

/** Build an immutable context from one network descriptor. */
export function captureNetworkContext(network = getActiveNetwork()) {
  if (!network || typeof network !== "object") {
    throw new Error("No active network is selected.");
  }
  const { id, label, horizonUrl, rpcUrl, passphrase, explorerBase, friendbotUrl } = network;
  if (!id || !horizonUrl || !rpcUrl || !passphrase) {
    throw new Error(`Network ${label || id || "unknown"} is missing its endpoints or passphrase.`);
  }
  return Object.freeze({
    id,
    label: label || id,
    horizonUrl,
    rpcUrl,
    passphrase,
    explorerBase: explorerBase ?? null,
    friendbotUrl: friendbotUrl ?? null,
  });
}

/** Accept either a captured context or a network descriptor and freeze it. */
export function resolveNetworkContext(context) {
  if (!context) return captureNetworkContext();
  if (context.__networkContext === true) return context;
  return Object.freeze({ __networkContext: true, ...captureNetworkContext(context) });
}

/** True when the captured context still matches the active network. */
export function isNetworkContextCurrent(context) {
  if (!context) return true;
  const current = getActiveNetwork();
  if (!current) return false;
  return (
    current.id === context.id &&
    current.horizonUrl === context.horizonUrl &&
    current.rpcUrl === context.rpcUrl &&
    current.passphrase === context.passphrase
  );
}

/** Return a user-facing message when the context is stale, else null. */
export function describeNetworkChange(context) {
  if (isNetworkContextCurrent(context)) return null;
  const current = getActiveNetwork();
  const currentLabel = current?.label || getActiveNetworkId();
  return (
    `The network changed from ${context.label} to ${currentLabel} while this flow was running. ` +
    "Start the action again on the selected network."
  );
}

/** Throw before signing or submitting if the network changed. */
export function assertNetworkContext(context) {
  const message = describeNetworkChange(context);
  if (message) throw new Error(message);
}

/** Refuse an envelope that was built or signed for another passphrase. */
export function verifyEnvelopePassphrase(envelopeXdr, context, { signer = null } = {}) {
  assertNetworkContext(context);
  if (typeof envelopeXdr !== "string" || !envelopeXdr.trim()) {
    throw new Error("The signed envelope is empty.");
  }
  let transaction;
  try {
    transaction = StellarSdk.TransactionBuilder.fromXDR(envelopeXdr.trim(), context.passphrase);
  } catch {
    throw new Error(`The envelope could not be decoded for ${context.label}.`);
  }
  if (signer) {
    let verified;
    try {
      const keypair = StellarSdk.Keypair.fromPublicKey(signer);
      const hash = transaction.hash();
      verified = (transaction.signatures ?? []).some((signature) => {
        try {
          return keypair.verify(hash, signature.signature());
        } catch {
          return false;
        }
      });
    } catch {
      verified = false;
    }
    if (!verified) {
      throw new Error(
        `The envelope signature does not verify for ${context.label}. Nothing was submitted.`
      );
    }
  }
  return transaction;
}

// ---------------------------------------------------------------------------
// Per-context server cache (never shared across networks).
// ---------------------------------------------------------------------------

const horizonServers = new Map();
const rpcServers = new Map();

/** Horizon server for one context, cached by network id + URL. */
export function getHorizonServerFor(context) {
  const ctx = resolveNetworkContext(context);
  const key = `${ctx.id}|${ctx.horizonUrl}`;
  if (!horizonServers.has(key)) {
    horizonServers.set(key, new StellarSdk.Horizon.Server(ctx.horizonUrl));
  }
  return horizonServers.get(key);
}

/** Soroban RPC server for one context, cached by network id + URL. */
export function getRpcServerFor(context) {
  const ctx = resolveNetworkContext(context);
  const key = `${ctx.id}|${ctx.rpcUrl}`;
  if (!rpcServers.has(key)) {
    rpcServers.set(key, new StellarSdk.rpc.Server(ctx.rpcUrl));
  }
  return rpcServers.get(key);
}

/** Test helper: drop cached server instances. */
export function clearNetworkServerCacheForTests() {
  horizonServers.clear();
  rpcServers.clear();
}

// ---------------------------------------------------------------------------
// Per-network persisted values with migration from the old unscoped keys.
// ---------------------------------------------------------------------------

export const NETWORK_SETTING_KEYS = Object.freeze({
  fee: "kitewell.fee",
  sendForm: "kitewell.lastSend",
  orderBook: "kitewell.orderBookPair",
  hideZeroAssets: "kitewell.hideZeroCreditAssets",
  hideLookalikeRows: "kitewell.hideLookalikeRows",
});

function storageOrNull(storage) {
  try {
    return storage ?? globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** The storage key for one setting scoped to one network. */
export function networkSettingKey(collection, networkId) {
  const legacy = NETWORK_SETTING_KEYS[collection];
  if (!legacy) throw new Error(`Unknown network setting: ${collection}`);
  return `${legacy}.${networkId}`;
}

function parseStored(text) {
  if (text === null || text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Read a network-scoped setting.
 *
 * Order: the network-scoped key, then the legacy unscoped value from the
 * persistent store, then the legacy localStorage key. A legacy value is copied
 * to the scoped key (migration) before it is returned.
 */
export function readNetworkSetting(collection, options = {}) {
  const networkId = options.networkId ?? getActiveNetworkId();
  const storage = storageOrNull(options.storage);
  const legacy = NETWORK_SETTING_KEYS[collection];
  if (!legacy) throw new Error(`Unknown network setting: ${collection}`);
  const scopedKey = networkSettingKey(collection, networkId);

  if (storage) {
    const scoped = storage.getItem(scopedKey);
    if (scoped !== null && scoped !== undefined) {
      const parsed = parseStored(scoped);
      if (parsed !== undefined) return parsed;
    }
  }

  let migrated;
  try {
    migrated = options.legacySnapshot
      ? options.legacySnapshot(collection)
      : persistentStore.snapshot(collection);
  } catch {
    migrated = undefined;
  }

  if (migrated === undefined && storage) {
    migrated = parseStored(storage.getItem(legacy));
  }

  if (migrated !== undefined) {
    if (storage) {
      try {
        storage.setItem(scopedKey, JSON.stringify(migrated));
        storage.removeItem(legacy);
      } catch {
        /* storage may be blocked; the value is still returned */
      }
    }
    return migrated;
  }
  return undefined;
}

/** Write a network-scoped setting. Storage failures are ignored. */
export function writeNetworkSetting(collection, value, options = {}) {
  const networkId = options.networkId ?? getActiveNetworkId();
  const storage = storageOrNull(options.storage);
  const scopedKey = networkSettingKey(collection, networkId);
  if (!storage) return false;
  try {
    if (value === undefined) storage.removeItem(scopedKey);
    else storage.setItem(scopedKey, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}
