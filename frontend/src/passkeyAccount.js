/**
 * Passkey accounts on Testnet: a contract (`contracts/passkey_account`) whose
 * `__check_auth` accepts a WebAuthn assertion.
 *
 * The passkey only authorises. A separate Stellar account (the connected
 * wallet) is the transaction source, pays the fee and signs the envelope.
 * The account contract is for testing: no recovery, no spending policy.
 *
 * @module passkeyAccount
 */
import * as StellarSdk from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import {
  applyAuthEntries,
  assertExpirationLedger,
  buildEntryPreimage,
  chooseExpirationLedger,
  resimulateEnforcing,
  toSourceCredentials,
} from "./authEntrySigning";

/**
 * `contracts/passkey_account` as installed on Testnet. After a Testnet reset,
 * install it again and set `VITE_PASSKEY_ACCOUNT_WASM_HASH`.
 */
export const PASSKEY_ACCOUNT_WASM_HASH = "46dc7403a6c74c0d053be466e459731aa939fe14967d1504ab701a63ce797aef";

// secp256r1 group order.
const ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const POLL_MS = 1500;
const POLL_ATTEMPTS = 30;

export class PasskeyError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "PasskeyError";
  }
}

export function passkeysSupported(scope = globalThis) {
  return Boolean(scope.PublicKeyCredential && scope.navigator?.credentials);
}

const toBase64Url = (bytes) => Buffer.from(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromBase64Url = (text) => new Uint8Array(Buffer.from(text.replace(/-/g, "+").replace(/_/g, "/"), "base64"));

function webauthnError(error) {
  if (error?.name === "NotAllowedError") {
    return new PasskeyError("The passkey prompt was cancelled or timed out. Nothing was signed.", { cause: error });
  }
  if (error?.name === "SecurityError") {
    return new PasskeyError("This site's address cannot use passkeys. Open the Lab on localhost or over HTTPS.", { cause: error });
  }
  return new PasskeyError(`The passkey request failed: ${error?.message || error}`, { cause: error });
}

/**
 * Register a new passkey. Phones and security keys are offered too, so a
 * computer without a built-in authenticator still works.
 *
 * @returns {Promise<{ credentialId: string, publicKey: Uint8Array }>}
 */
export async function createPasskey({ name = "Kitewell Testnet", credentials = globalThis.navigator?.credentials } = {}) {
  let credential;
  try {
    credential = await credentials.create({
      publicKey: {
        rp: { name: "Kitewell Lab" },
        user: { id: globalThis.crypto.getRandomValues(new Uint8Array(16)), name, displayName: name },
        challenge: globalThis.crypto.getRandomValues(new Uint8Array(32)),
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
        attestation: "none",
      },
    });
  } catch (error) {
    throw webauthnError(error);
  }
  // SubjectPublicKeyInfo for P-256 ends with the 65-byte uncompressed point.
  const spki = new Uint8Array(credential?.response?.getPublicKey?.() ?? []);
  const publicKey = spki.slice(-65);
  if (credential?.response?.getPublicKeyAlgorithm?.() !== -7 || publicKey.length !== 65 || publicKey[0] !== 4) {
    throw new PasskeyError("This authenticator did not return a P-256 public key, which the account contract needs.");
  }
  return { credentialId: toBase64Url(new Uint8Array(credential.rawId)), publicKey };
}

/** DER `SEQUENCE { INTEGER r, INTEGER s }` to `r || s` with `s` in the lower half. */
export function derToCompactSignature(der) {
  const bytes = new Uint8Array(der);
  let at = 0;
  const take = (tag) => {
    if (bytes[at++] !== tag) throw new PasskeyError("The passkey signature is not a DER-encoded ECDSA signature.");
    const length = bytes[at++];
    const value = bytes.subarray(at, at + length);
    if (value.length !== length) throw new PasskeyError("The passkey signature is truncated.");
    return value;
  };
  take(0x30);
  const integer = () => {
    const value = take(0x02);
    at += value.length;
    return BigInt(`0x${Buffer.from(value).toString("hex") || "0"}`);
  };
  const r = integer();
  let s = integer();
  if (r <= 0n || r >= ORDER || s <= 0n || s >= ORDER) throw new PasskeyError("The passkey signature is out of range.");
  if (s > ORDER / 2n) s = ORDER - s;
  return Buffer.from(r.toString(16).padStart(64, "0") + s.toString(16).padStart(64, "0"), "hex");
}

/**
 * Ask the passkey to sign a 32-byte authorisation payload and return the
 * contract's `PasskeySignature` value.
 *
 * With no `credentialId` the browser lets the user pick a saved passkey.
 */
export async function signPayload(payload, { credentialId = null, credentials = globalThis.navigator?.credentials } = {}) {
  let assertion;
  try {
    assertion = await credentials.get({
      publicKey: {
        challenge: new Uint8Array(payload),
        allowCredentials: credentialId ? [{ type: "public-key", id: fromBase64Url(credentialId) }] : [],
        userVerification: "preferred",
      },
    });
  } catch (error) {
    throw webauthnError(error);
  }
  const { authenticatorData, clientDataJSON, signature } = assertion.response;

  // Refuse here what the contract would refuse, before a fee is spent.
  const client = JSON.parse(Buffer.from(clientDataJSON).toString("utf8"));
  if (client.type !== "webauthn.get" || client.challenge !== toBase64Url(payload)) {
    throw new PasskeyError("The authenticator signed something other than this transaction.");
  }

  const field = (key, value) => new StellarSdk.xdr.ScMapEntry({
    key: StellarSdk.xdr.ScVal.scvSymbol(key),
    val: StellarSdk.xdr.ScVal.scvBytes(Buffer.from(value)),
  });
  // A contract struct is a map with its keys in order.
  return StellarSdk.xdr.ScVal.scvMap([
    field("authenticator_data", new Uint8Array(authenticatorData)),
    field("client_data_json", new Uint8Array(clientDataJSON)),
    field("signature", derToCompactSignature(signature)),
  ]);
}

/**
 * Sign the simulation's entry for `account` with the passkey. The source
 * account's own entries become source credentials; any other signer is refused.
 */
export async function signPasskeyEntries(entries, { account, source, networkPassphrase, latestLedger, sign }) {
  const expiration = chooseExpirationLedger(latestLedger);
  assertExpirationLedger(expiration, latestLedger);
  let signedByPasskey = 0;
  const out = [];
  for (const raw of entries) {
    const entry = StellarSdk.xdr.SorobanAuthorizationEntry.fromXDR(raw.toXDR("base64"), "base64");
    if (entry.credentials().switch().name === "sorobanCredentialsSourceAccount") {
      out.push(entry);
      continue;
    }
    const { address } = StellarSdk.inspectAuthEntry(entry);
    if (address === source) {
      out.push(toSourceCredentials(entry));
    } else if (address === account) {
      const { payload } = buildEntryPreimage(entry, expiration, networkPassphrase);
      const credentials = entry.credentials().value();
      credentials.signatureExpirationLedger(expiration);
      credentials.signature(await sign(payload));
      out.push(entry);
      signedByPasskey += 1;
    } else {
      throw new PasskeyError(`This call also needs ${address} to authorise it, which the passkey cannot do.`);
    }
  }
  if (signedByPasskey === 0) throw new PasskeyError("This call does not ask the passkey account to authorise anything.");
  return out;
}

async function submit(rpc, signedXdr, networkPassphrase, wait) {
  const sent = await rpc.sendTransaction(StellarSdk.TransactionBuilder.fromXDR(signedXdr, networkPassphrase));
  if (sent.status === "ERROR") throw new PasskeyError("The network rejected the transaction before it was included.");
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    const result = await rpc.getTransaction(sent.hash);
    if (result.status === "SUCCESS") return { hash: sent.hash, result };
    if (result.status === "FAILED") throw new PasskeyError(`Transaction ${sent.hash} failed on chain.`);
    await wait(POLL_MS);
  }
  throw new PasskeyError(`Transaction ${sent.hash} is still pending. Check it before trying again.`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function sourceTransaction(rpc, source, networkPassphrase, operation) {
  return new StellarSdk.TransactionBuilder(await rpc.getAccount(source), {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase,
  })
    .addOperation(operation)
    .setTimeout(180)
    .build();
}

/**
 * Deploy a passkey account for `publicKey`. `signTransaction` is the fee
 * payer's wallet.
 *
 * @returns {Promise<{ account: string, hash: string }>}
 */
export async function deployPasskeyAccount({ rpc, networkPassphrase, source, wasmHash, publicKey, signTransaction, wait = sleep }) {
  if (!/^[0-9a-f]{64}$/i.test(wasmHash ?? "")) {
    throw new PasskeyError("No passkey account wasm hash is configured (VITE_PASSKEY_ACCOUNT_WASM_HASH).");
  }
  const operation = StellarSdk.Operation.createCustomContract({
    address: new StellarSdk.Address(source),
    wasmHash: Buffer.from(wasmHash, "hex"),
    salt: Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(32))),
    constructorArgs: [StellarSdk.xdr.ScVal.scvBytes(Buffer.from(publicKey))],
  });
  const prepared = await rpc.prepareTransaction(await sourceTransaction(rpc, source, networkPassphrase, operation));
  const signed = await signTransaction(prepared.toXDR());
  const { hash, result } = await submit(rpc, signed, networkPassphrase, wait);
  return { account: StellarSdk.Address.fromScVal(result.returnValue).toString(), hash };
}

/**
 * Call a registry function with the passkey account as the caller and the
 * connected wallet as the fee-paying source.
 *
 * @returns {Promise<{ hash: string, authorizer: string, payer: string }>}
 */
export async function invokeAsPasskeyAccount({
  rpc,
  networkPassphrase,
  source,
  account,
  contractId,
  method,
  args = [],
  credentialId,
  signTransaction,
  sign = (payload) => signPayload(payload, { credentialId }),
  wait = sleep,
}) {
  const operation = new StellarSdk.Contract(contractId).call(
    method,
    StellarSdk.Address.fromString(account).toScVal(),
    ...args
  );
  const transaction = await sourceTransaction(rpc, source, networkPassphrase, operation);
  const simulation = await rpc.simulateTransaction(transaction);
  if (StellarSdk.rpc.Api.isSimulationError(simulation)) {
    throw new PasskeyError(`Simulation failed: ${simulation.error}`);
  }
  const entries = await signPasskeyEntries(simulation.result?.auth ?? [], {
    account,
    source,
    networkPassphrase,
    latestLedger: simulation.latestLedger,
    sign,
  });
  // Enforcing mode runs __check_auth, so the fee and footprint include it.
  const assembled = await resimulateEnforcing(rpc, applyAuthEntries(transaction, entries));
  const signed = await signTransaction(assembled.toXDR());
  const { hash } = await submit(rpc, signed, networkPassphrase, wait);
  return { hash, authorizer: account, payer: source };
}
