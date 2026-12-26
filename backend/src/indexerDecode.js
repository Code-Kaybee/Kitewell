import * as StellarSdk from "@stellar/stellar-sdk";

/**
 * Decode one Soroban RPC event into a typed registry row.
 *
 * Decoding follows the Lab rules in `mapKitewellEvents`: `register` needs an
 * address topic and `(name, isNew)` data, `paused` carries a boolean. Anything
 * that cannot be decoded is stored as `unknown` with the raw topics so the
 * loop keeps moving.
 */

function nativeValue(value) {
  if (value == null) return null;
  if (typeof value === "object" && typeof value.switch === "function") {
    try {
      return StellarSdk.scValToNative(value);
    } catch {
      return null;
    }
  }
  return value;
}

function topicList(event) {
  const topics = event.topic || event.topics || [];
  return topics.map((topic) => nativeValue(topic));
}

/**
 * @param {object} event RPC event, either XDR-shaped or already native (tests).
 * @param {string} contractId
 */
export function decodeRegistryEvent(event, contractId) {
  const id = String(event.id ?? "");
  const ledger = Number(event.ledger ?? event.ledgerSeq ?? 0) || 0;
  const txHash = event.txHash ?? event.transactionHash ?? null;
  const topics = topicList(event);
  const kindTopic = topics[0] ?? null;
  const value = nativeValue(event.value);
  const base = {
    id,
    ledger,
    txHash,
    contractId,
    topics,
  };

  try {
    if (kindTopic === "register") {
      const address = typeof topics[1] === "string" ? topics[1] : null;
      const [name, isNew] = Array.isArray(value) ? value : [null, null];
      if (
        address &&
        (StellarSdk.StrKey.isValidEd25519PublicKey(address) || StellarSdk.StrKey.isValidContract(address)) &&
        typeof name === "string"
      ) {
        return {
          ...base,
          kind: "register",
          address,
          payload: { name, isNew: Boolean(isNew) },
        };
      }
    }

    if (kindTopic === "paused") {
      return {
        ...base,
        kind: "paused",
        address: null,
        payload: { paused: Boolean(value) },
      };
    }
  } catch {
    // Fall through to the unknown row.
  }

  return {
    ...base,
    kind: "unknown",
    address: typeof topics[1] === "string" ? topics[1] : null,
    payload: { value },
  };
}

/** Ordered index key so a range scan returns ledger order. */
export function eventIndexKey(ledger, id) {
  return `idx:evt:${String(ledger).padStart(12, "0")}:${id}`;
}
