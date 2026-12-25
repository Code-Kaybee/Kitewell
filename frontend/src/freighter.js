import { checkComposedOperations } from "./composePreflight";
import {
  assertWalletNetwork,
  getWalletAdapter,
  signTransactionWithWallet,
} from "./walletAdapter";
import * as StellarSdk from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { findNetworkByPassphrase, getActiveNetwork } from "./network";
import {
  assertNetworkContext,
  captureNetworkContext,
  getHorizonServerFor,
  getRpcServerFor,
} from "./networkContext";
import {
  decodeBuilderName,
  decodeRemoval,
  describeBuilderLookup,
  normalizeBuilderAddress,
} from "./builderLookup";
import {
  buildAsset,
  parsePathAssets,
  buildSetOptionsBody,
  MAX_ASSET_CODE_LENGTH,
  validateDataName,
  validateDataValue,
  validateAccountMerge,
  getAccountMergeBlockers,
  getLatestBaseReserve,
  resolveFederationAddress,
  getAccountAssetBalance,
} from "./stellar";
import { getTransactionFailure } from "./horizonErrorParse";
import { formatTrustlineLimit } from "./trustlineLimitFormat";
import { toStroops } from "./amountFormat";
import {
  parseSimulationAuthorizationAddresses,
  parseSimulationFees,
} from "./simulationFees";
import { pageBuilderAddresses } from "./builderDirectory";
import { createKitewellClient, describeContractError } from "./kitewellClient";
import { normalizePendingAction } from "./pendingActionRow";
import { requestSponsoredFeeBump, fetchRegistryViaApi, submitTransactionViaBackend } from "./api";
import { isBackendSubmitEnabled } from "./submitModeSetting";
import {
  buildClassicFeeBump,
  buildClassicTransaction,
  loadClassicAccount,
  rebuildClassicTransaction,
  submitClassicTransaction,
} from "./classicPipeline";
import {
  buildSacTransferTx,
  deriveAssetContractId,
} from "./assetContract";
import { getInflightStore, rememberSignedSubmission } from "./inflightStore";
import {
  calculateFeeBumpPricing,
  innerTransactionOf,
  transactionFeeComponents,
  transactionFeeRate,
} from "./feeBumpPricing";

/** Record a signed envelope with the captured Lab network. */
function rememberSubmission(signedTx, meta = {}) {
  const ctx = contextFor();
  rememberSignedSubmission(signedTx, {
    ...meta,
    networkPassphrase: meta.networkPassphrase || ctx.passphrase,
    networkId: meta.networkId || ctx.id,
  });
}
import { abandonIfBuilt } from "./sequenceCoordinator";
import {
  formatStroops,
  minimumBalanceInStroops,
  remainsAboveMinimum,
} from "./accountReserve";
import { horizonFailureError } from "./submitFailure";
import {
  decodeSorobanFailure,
  prepareSorobanTransaction,
  sorobanConfirmError,
  sorobanSimulateError,
} from "./sorobanErrorDecode";

export {
  FREIGHTER_CANCELLED_CODE,
  HORIZON_FAILURE_CODE,
  CANCELLED_RESULT,
  submitFailureResult,
} from "./submitFailure";

// Issue #786: flows capture the network context once and pass it through.
// These helpers accept that context; the module global getter is read only
// when a legacy call site does not supply one.
let flowContext = null;
function contextFor(context) {
  return context || flowContext || captureNetworkContext();
}

/** Run a flow against one captured network context. */
export async function withNetworkContext(context, flow) {
  const captured = captureNetworkContext(context || getActiveNetwork());
  const previous = flowContext;
  flowContext = captured;
  try {
    return await flow(captured);
  } finally {
    flowContext = previous;
  }
}

function getServer(context) {
  const ctx = contextFor(context);
  assertNetworkContext(ctx);
  return getHorizonServerFor(ctx);
}

function currentPassphrase(context) {
  return contextFor(context).passphrase;
}

const MAX_MEMO_TEXT_BYTES = 28;
const MAX_U64 = 18446744073709551615n;
export const TRANSACTION_FEE_STROOPS = StellarSdk.BASE_FEE;

function getActiveRpcServer(context) {
  const ctx = contextFor(context);
  assertNetworkContext(ctx);
  return getRpcServerFor(ctx);
}

/** Probe the active network's Soroban RPC before enabling Lab reads. */
export async function checkSorobanRpcHealth(timeoutMs = 3000) {
  const ctx = contextFor();
  const rpcUrl = String(ctx.rpcUrl || "").replace(/\/$/, "");
  const rpcCall = async (method) => {
    const response = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw new Error(`Soroban RPC returned HTTP ${response.status}`);
    }
    const body = await response.json();
    if (body?.error) {
      throw new Error(body.error.message || `${method} failed`);
    }
    return body?.result ?? body;
  };

  try {
    const health = await rpcCall("getHealth");
    const status = String(health?.status || "").toUpperCase();
    const ok = status === "HEALTHY" || status === "SUCCESS";
    if (!ok) {
      return {
        ok: false,
        description: `unreachable (${health?.status || "unknown status"})`,
        latestLedger: null,
        error: `Soroban RPC status: ${health?.status || "unknown"}`,
      };
    }
    let latestLedger = health?.latestLedger ?? null;
    try {
      const ledger = await rpcCall("getLatestLedger");
      latestLedger = ledger?.sequence ?? ledger ?? latestLedger;
    } catch {
      /* Keep the health-reported ledger when the second read fails. */
    }
    return { ok: true, description: "reachable", latestLedger, error: null };
  } catch (error) {
    return {
      ok: false,
      description: "unreachable",
      latestLedger: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

const SEP7_ASSET_CODE = /^[A-Za-z0-9]{1,12}$/;

/** Parse a SEP-7 `web+stellar:pay` URI into payment fields. */
export function parseSep7PayUri(uri) {
  const value = typeof uri === "string" ? uri.trim() : "";
  if (!value) throw new Error("SEP-7 URI is required.");

  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("Invalid SEP-7 URI.");
  }

  if (parsed.protocol !== "web+stellar:") {
    throw new Error("URI must use the web+stellar scheme.");
  }

  const operation = parsed.pathname.replace(/^\/+|\/+$/g, "");
  if (operation !== "pay") {
    throw new Error("Only SEP-7 pay requests are supported.");
  }

  const params = parsed.searchParams;
  const destination = (params.get("destination") || "").trim();
  if (!destination) {
    throw new Error("SEP-7 pay URI requires a destination.");
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(destination)) {
    throw new Error("SEP-7 destination must be a valid Stellar public key (G…).");
  }

  const amount = (params.get("amount") || "").trim();
  let assetCode = (params.get("asset_code") || "").trim();
  let assetIssuer = (params.get("asset_issuer") || "").trim();
  const assetParam = (params.get("asset") || "").trim();

  if (assetParam && (!assetCode || !assetIssuer)) {
    if (/^(native|xlm)$/i.test(assetParam)) {
      assetCode = "";
      assetIssuer = "";
    } else {
      const separator = assetParam.indexOf(":");
      if (separator <= 0) {
        throw new Error("SEP-7 asset must be XLM or CODE:ISSUER.");
      }
      assetCode = assetParam.slice(0, separator).trim();
      assetIssuer = assetParam.slice(separator + 1).trim();
    }
  }

  let asset;
  let assetKey;
  if (
    (!assetCode && !assetIssuer) ||
    (!assetIssuer && /^(native|xlm)$/i.test(assetCode))
  ) {
    assetCode = "";
    assetIssuer = "";
    asset = { isNative: true };
    assetKey = "native";
  } else {
    if (!SEP7_ASSET_CODE.test(assetCode) || !assetIssuer) {
      throw new Error("SEP-7 credit asset requires a valid code and issuer.");
    }
    if (!StellarSdk.StrKey.isValidEd25519PublicKey(assetIssuer)) {
      throw new Error("SEP-7 asset issuer must be a valid Stellar public key (G…).");
    }
    assetCode = assetCode.toUpperCase();
    asset = { isNative: false, code: assetCode, issuer: assetIssuer };
    assetKey = `${assetCode}:${assetIssuer}`;
  }

  const rawMemoType = (params.get("memo_type") || "text").trim().toLowerCase();
  let memoType;
  if (["text", "memo_text"].includes(rawMemoType)) memoType = "text";
  else if (["id", "memo_id"].includes(rawMemoType)) memoType = "id";
  else if (["hash", "memo_hash"].includes(rawMemoType)) memoType = "hash";
  else throw new Error(`Unsupported SEP-7 memo type: ${rawMemoType}`);

  const memo = params.get("memo") || "";
  const signature = params.get("signature") || "";
  const originDomain = params.get("origin_domain") || "";

  return {
    destination,
    amount,
    asset,
    assetKey,
    assetCode,
    assetIssuer,
    memo,
    memoType,
    signature,
    originDomain,
    origin_domain: originDomain,
  };
}

export const parseSep7Uri = parseSep7PayUri;

// Keep existing call sites small while resolving the selected network's RPC
// at method access time. Switching networks invalidates the cached server.
const sorobanRpc = new Proxy({}, {
  get(_target, property) {
    const server = getActiveRpcServer();
    const value = server[property];
    return typeof value === "function" ? value.bind(server) : value;
  },
});

/** One event replay read returns at most this many events. */
export const MAX_KITEWELL_EVENTS = 200;

/** Read-only invokes need a funded-looking source; the zero address works. */
const ZERO_ADDRESS =
  "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

const POLL_ATTEMPTS = 15;
const POLL_INTERVAL_MS = 2000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function scOptionToNative(scVal) {
  if (!scVal) return null;
  const native = StellarSdk.scValToNative(scVal);
  // Option<T> arrives as an empty vec (None) or a one-element vec (Some).
  return Array.isArray(native) ? (native.length > 0 ? native[0] : null) : native;
}

function buildContractTx(contract, method, args, sourceAccount, timeout = 60) {
  return new StellarSdk.TransactionBuilder(sourceAccount, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: currentPassphrase(),
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(timeout)
    .build();
}

/** Build a spec-driven client for the captured network's contract calls. */
function kitewellClient(contractId, context) {
  const ctx = contextFor(context);
  assertNetworkContext(ctx);
  return createKitewellClient({
    contractId,
    networkPassphrase: ctx.passphrase,
    rpcUrl: ctx.rpcUrl,
    networkId: ctx.id,
  });
}

/** Send prepared XDR to Freighter and return the signed transaction. */
function freighterSigner(publicKey) {
  return (unsignedXdr) => signWithFreighter(unsignedXdr, publicKey);
}

const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d]; // \0asm

/** Accept a File.arrayBuffer(), Uint8Array, or byte array, with a magic check. */
function normalizeWasmBytes(wasmBytes) {
  let bytes;
  if (wasmBytes instanceof Uint8Array) {
    bytes = wasmBytes;
  } else if (wasmBytes instanceof ArrayBuffer) {
    bytes = new Uint8Array(wasmBytes);
  } else if (Array.isArray(wasmBytes)) {
    bytes = Uint8Array.from(wasmBytes);
  } else {
    throw new Error("Choose the built kitewell.wasm file to deploy.");
  }

  if (bytes.length < 8 || !WASM_MAGIC.every((byte, i) => bytes[i] === byte)) {
    throw new Error("Not a Wasm binary — choose the built kitewell.wasm file.");
  }
  return bytes;
}

function newSalt() {
  const salt = new Uint8Array(32);
  globalThis.crypto.getRandomValues(salt);
  return salt;
}

function assertPublicKey(publicKey) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }
}

/**
 * Read-only lookups against the Kitewell registry via Soroban RPC.
 * Calls lab_name(), builder_count(), and get_builder(viewer).
 *
 * @returns {{ labName: string, builderCount: number, builder: string|null, archived: boolean }}
 */
function contractIdFromResult(resultXdr) {
  try {
    const result =
      typeof resultXdr === "string"
        ? StellarSdk.xdr.TransactionResult.fromXDR(resultXdr, "base64")
        : resultXdr;
    const createResult = result
      ?.result?.()
      ?.results?.()[0]
      ?.tr?.()
      ?.invokeHostFunctionResult?.();
    if (!createResult || createResult.switch().value !== 0) return null;
    return StellarSdk.Address.contract(createResult.success()).toString();
  } catch {
    return null;
  }
}

/**
 * Contract ids are derived from the deployer and salt, so a confirmed create
 * whose result XDR cannot be read still yields the same id the network stored.
 */
export function contractIdFromDeployerAndSalt(
  deployer,
  salt,
  networkPassphrase = currentPassphrase()
) {
  const networkId = StellarSdk.hash(Buffer.from(networkPassphrase));
  const saltBytes = salt instanceof Uint8Array ? salt : Uint8Array.from(salt);
  const preimage = StellarSdk.xdr.HashIdPreimage.envelopeTypeContractId(
    new StellarSdk.xdr.HashIdPreimageContractId({
      networkId,
      contractIdPreimage:
        StellarSdk.xdr.ContractIdPreimage.contractIdPreimageFromAddress(
          new StellarSdk.xdr.ContractIdPreimageFromAddress({
            address: new StellarSdk.Address(deployer).toScAddress(),
            salt: Buffer.from(saltBytes),
          })
        ),
    })
  );
  return StellarSdk.StrKey.encodeContract(StellarSdk.hash(preimage.toXDR()));
}

/**
 * Try the backend submission route when the setting is enabled. Returns the
 * stored record, or null when the backend is unreachable before accepting the
 * request (so the caller can fall back to direct submission).
 */
async function submitEnvelopeThroughBackend(signedTx, networkId = contextFor().id) {
  if (!isBackendSubmitEnabled()) return null;
  try {
    return await submitTransactionViaBackend(
      typeof signedTx === "string" ? signedTx : signedTx.toXDR(),
      networkId,
    );
  } catch (error) {
    if (error?.backendUnreachable) return null;
    throw error;
  }
}

/** Convert a stored backend record into a Horizon-shaped submission response. */
function horizonResponseFromRecord(record) {
  const codes = record?.resultCodes ?? {};
  return {
    hash: record.hash,
    ledger: record.ledger ?? null,
    successful:
      record.state === "success" ? true : record.state === "failed" ? false : undefined,
    result_codes: {
      transaction: codes.transaction ?? undefined,
      operations: codes.operations ?? undefined,
    },
  };
}

/**
 * Read a Soroban status through an optional status loader, normalising the
 * lowercase backend statuses to the RPC status names the callers expect.
 */
async function readSorobanStatus(hash, statusLoader) {
  const raw = statusLoader
    ? await statusLoader(hash)
    : await sorobanRpc.getTransaction(hash);
  const status = String(raw?.status ?? "").toUpperCase();
  return {
    ...raw,
    status,
    returnValue: raw?.returnValue ?? raw?.soroban?.returnValue ?? raw?.return ?? null,
  };
}

/** Prepare, sign with Freighter, submit, and poll until the tx is applied. */
async function prepareSignSubmit(transaction, publicKey, label, options = {}) {
  const prepared = await prepareSorobanTransaction(
    (tx) => sorobanRpc.prepareTransaction(tx),
    transaction
  );
  const signedTx = await signWithFreighter(prepared.toXDR(), publicKey);
  rememberSubmission(signedTx, { label, sourceAccount: publicKey });

  const backendRecord = await submitEnvelopeThroughBackend(signedTx);
  let sendResult;
  if (backendRecord) {
    if (backendRecord.state === "failed") {
      throw new Error(`${label} rejected by the network. Tx hash: ${backendRecord.hash}`);
    }
    sendResult = {
      hash: backendRecord.hash,
      status: backendRecord.state === "success" ? "SUCCESS" : "PENDING",
    };
  } else {
    sendResult = await sorobanRpc.sendTransaction(signedTx);
  }

  if (sendResult.status === "ERROR") {
    throw new Error(
      `${label} rejected by the network. Tx hash: ${sendResult.hash}`
    );
  }

  // RPC submission is asynchronous: poll getTransaction (or an injected status
  // loader) until applied.
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    const status = await readSorobanStatus(sendResult.hash, options.statusLoader);
    if (status.status === "SUCCESS") {
      return { hash: sendResult.hash, returnValue: status.returnValue ?? null, status };
    }
    if (status.status === "FAILED" || status.status === "ERROR") {
      throw sorobanConfirmError(label, sendResult.hash, status);
    }
    if (status.status === "EXPIRED") {
      return { hash: sendResult.hash, returnValue: null, status: null };
    }
    await sleep(POLL_INTERVAL_MS);
  }

  // Still pending after the polling window; the tx may land shortly.
  return { hash: sendResult.hash, returnValue: null, status: null };
}

/**
 * Refuse to sign a contract invoke when the wallet is pointed at a different
 * network than the contract the backend reports. Uses the one wallet network
 * guard (walletAdapter.js `assertWalletNetwork`).
 */
async function assertFreighterNetwork(expectedPassphrase) {
  await assertWalletNetwork(expectedPassphrase, {
    subject: `this contract is on ${findNetworkByPassphrase(expectedPassphrase)?.label ?? "a different network"}`,
  });
}

/**
 * Read-only lookups against the Kitewell registry through the generated
 * client: lab_name(), builder_count(), get_builder(viewer), paused(), and
 * get_admin().
 *
 * When the contract instance is archived on-chain, the simulated read fails
 * with a host error. Rather than surface that as a hard failure, the wrapper
 * catches the archived case and returns a state shape with `archived: true`.
 *
 * @returns {{ labName: string|null, builderCount: number, builder: string|null,
 *   paused: boolean, admin: string|null, archived: boolean }}
 */
export async function readKitewellState(contractId, viewerAddress) {
  if (!StellarSdk.StrKey.isValidContract(contractId)) {
    throw new Error("Contract ID must be a valid Soroban contract strkey (C…).");
  }
  try {
    return await fetchRegistryViaApi(contractId, viewerAddress, getActiveNetwork().id);
  } catch {
    // The backend may be offline or configured for a different contract.
  }
  try {
    return { ...(await kitewellClient(contractId).readState(viewerAddress)), archived: false };
  } catch (error) {
    const message = error?.message || String(error ?? "");
    if (
      error?.decoded?.category === "archived" ||
      (/archived/i.test(message) && /restore/i.test(message))
    ) {
      return { labName: null, builderCount: 0, builder: null, paused: false, admin: null, archived: true };
    }
    throw error;
  }
}

/** Upload the Wasm bytes in their own Soroban tx (one host op per tx). */
async function uploadKitewellWasm(publicKey, wasm) {
  const sourceAccount = await sorobanRpc.getAccount(publicKey);
  const transaction = new StellarSdk.TransactionBuilder(sourceAccount, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: currentPassphrase(),
  })
    .addOperation(StellarSdk.Operation.uploadContractWasm({ wasm }))
    .setTimeout(60)
    .build();

  const submitted = await prepareSignSubmit(transaction, publicKey, "Wasm upload");
  if (!submitted.status) {
    throw new Error(
      `Wasm upload submitted (${submitted.hash}) but not confirmed; install stopped.`
    );
  }
  return { wasmHash: StellarSdk.hash(wasm), hash: submitted.hash };
}

/** Create the contract instance from an uploaded Wasm hash and constructor admin. */
async function createKitewellContract(publicKey, wasmHash, salt, admin) {
  const sourceAccount = await sorobanRpc.getAccount(publicKey);
  const transaction = new StellarSdk.TransactionBuilder(sourceAccount, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: currentPassphrase(),
  })
    .addOperation(
      StellarSdk.Operation.createCustomContract({
        address: new StellarSdk.Address(publicKey),
        wasmHash,
        salt,
        constructorArgs: [StellarSdk.nativeToScVal(admin, { type: "address" })],
      })
    )
    .setTimeout(60)
    .build();

  const submitted = await prepareSignSubmit(
    transaction,
    publicKey,
    "Contract create"
  );
  if (!submitted.status) {
    throw new Error(
      `Contract create submitted (${submitted.hash}) but not confirmed; no contract id yet.`
    );
  }

  const fromResult = contractIdFromResult(submitted.status.resultXdr);
  const contractId =
    fromResult || contractIdFromDeployerAndSalt(publicKey, salt);
  if (!StellarSdk.StrKey.isValidContract(contractId)) {
    throw new Error(
      `Contract create confirmed (${submitted.hash}) but returned no contract id.`
    );
  }
  return { contractId, hash: submitted.hash, ledger: submitted.status.ledger ?? null };
}

/**
 * Install the Kitewell Wasm: upload bytes, then create a contract instance from
 * the uploaded hash. The constructor argument is the admin, so creation either
 * stores that admin or fails as a whole. Each phase is a Freighter-signed
 * Soroban tx; the new contract ID comes from the create tx result, or from
 * deployer+salt when that result cannot be read.
 *
 * @returns {{ contractId: string, hash: string, ledger: number|null, uploadHash: string, confirmed: true }}
 */
export async function installKitewellContract(publicKey, wasmBytes, options = {}) {
  assertPublicKey(publicKey);
  const wasm = normalizeWasmBytes(wasmBytes);
  const salt = options.salt ?? newSalt();
  const admin = options.admin ?? publicKey;
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(admin)) {
    throw new Error("Admin must be a valid Stellar public key.");
  }

  const upload = await uploadKitewellWasm(publicKey, wasm);
  const created = await createKitewellContract(
    publicKey,
    upload.wasmHash,
    salt,
    admin
  );

  return {
    contractId: created.contractId,
    hash: created.hash,
    ledger: created.ledger,
    uploadHash: upload.hash,
    confirmed: true,
    salt,
    admin,
  };
}

/**
 * Legacy `init(admin)` invoke for a contract deployed before the constructor.
 * New Lab deployments never call this: the constructor stores the admin.
 */
export async function initializeKitewellContract(publicKey, contractId) {
  assertPublicKey(publicKey);
  if (!StellarSdk.StrKey.isValidContract(contractId)) {
    throw new Error(
      "Contract ID must be a valid Soroban contract strkey (C…)."
    );
  }

  const contract = new StellarSdk.Contract(contractId);
  const sourceAccount = await sorobanRpc.getAccount(publicKey);
  const transaction = buildContractTx(
    contract,
    "init",
    [StellarSdk.nativeToScVal(publicKey, { type: "address" })],
    sourceAccount
  );

  const submitted = await prepareSignSubmit(transaction, publicKey, "Contract init");
  return { hash: submitted.hash, confirmed: Boolean(submitted.status) };
}

/**
 * Upload Wasm and create the registry in two Freighter-signed transactions.
 * The create operation carries the constructor admin; there is no separate
 * init step, so a contract id never exists without an admin.
 */
export async function deployKitewellContract(publicKey, wasmBytes, options = {}) {
  const { install = installKitewellContract } = options;

  // Validate before submitting anything so a bad file/key cannot half-deploy.
  assertPublicKey(publicKey);
  normalizeWasmBytes(wasmBytes);

  const admin = options.admin ?? publicKey;
  const installed = await install(publicKey, wasmBytes, {
    salt: options.salt,
    admin,
  });
  if (!StellarSdk.StrKey.isValidContract(installed?.contractId)) {
    throw new Error("Install did not return a valid contract id.");
  }

  return {
    contractId: installed.contractId,
    installHash: installed.hash,
    installLedger: installed.ledger ?? null,
    uploadHash: installed.uploadHash ?? null,
    confirmed: Boolean(installed.confirmed),
    admin,
  };
}

const KITEWELL_ROLES = ["Admin", "Pauser", "Moderator"];

function roleToScVal(role) {
  return StellarSdk.xdr.ScVal.scvVec([
    StellarSdk.xdr.ScVal.scvSymbol(String(role)),
  ]);
}

function isValidRoleAddress(address) {
  return (
    StellarSdk.StrKey.isValidEd25519PublicKey(address) ||
    StellarSdk.StrKey.isValidContract(address)
  );
}

/**
 * Read admin addresses and, when a viewer is given, that wallet's roles.
 * Calls get_admin(), get_pending_admin(), and has_role() via Soroban RPC.
 *
 * @param {string} contractId - The contract's C… address
 * @param {string|null} [viewerAddress] - Connected wallet whose roles to read
 * @returns {Promise<{ admin: string|null, pendingAdmin: string|null, roles: string[] }>}
 */
export async function readAdminState(contractId, viewerAddress = null) {
  if (!StellarSdk.StrKey.isValidContract(contractId)) {
    throw new Error(
      "Contract ID must be a valid Soroban contract strkey (C…)."
    );
  }

  const contract = new StellarSdk.Contract(contractId);
  const source = new StellarSdk.Account(ZERO_ADDRESS, "0");

  const simulate = async (method, args = []) => {
    const tx = buildContractTx(contract, method, args, source, 30);
    const sim = await sorobanRpc.simulateTransaction(tx);
    if (sim.error) {
      throw sorobanSimulateError(sim, { contractId, functionName: method });
    }
    return sim.result?.retval ?? null;
  };

  // Always read admin
  const admin = await simulate("get_admin").then(scOptionToNative);
  
  // Try to read pending admin, but it may not exist on older contracts
  let pendingAdmin = null;
  try {
    pendingAdmin = await simulate("get_pending_admin").then(scOptionToNative);
  } catch {
    // get_pending_admin doesn't exist on this contract version, that's ok
    // (it's new in PR #553 and may not be deployed yet)
  }

  const roles = [];
  if (viewerAddress && isValidRoleAddress(viewerAddress)) {
    try {
      for (const role of KITEWELL_ROLES) {
        const held = await simulate("has_role", [
          StellarSdk.nativeToScVal(viewerAddress, { type: "address" }),
          roleToScVal(role),
        ]);
        if (held && StellarSdk.scValToNative(held)) {
          roles.push(role);
        }
      }
    } catch {
      // Pre-roles contracts only expose the ADMIN key.
      if (admin && viewerAddress === admin) {
        roles.push("Admin");
      }
    }
  }

  let pendingActions;
  try {
    const queued = await simulate("pending_actions", [
      StellarSdk.nativeToScVal(0, { type: "u32" }),
      StellarSdk.nativeToScVal(50, { type: "u32" }),
    ]);
    const native = queued ? StellarSdk.scValToNative(queued) : [];
    pendingActions = (Array.isArray(native) ? native : [])
      .map(normalizePendingAction)
      .filter(Boolean);
  } catch {
    pendingActions = [];
  }

  let ledgerSeq;
  try {
    const latest = await sorobanRpc.getLatestLedger();
    const sequence = Number(latest?.sequence ?? latest?.sequenceNumber ?? NaN);
    ledgerSeq = Number.isFinite(sequence) ? sequence : null;
  } catch {
    ledgerSeq = null;
  }

  return { admin, pendingAdmin, roles, pendingActions, ledgerSeq };
}

/** Default page size for the Lab's registered-builder list. */
export const BUILDER_PAGE_SIZE = 10;

/**
 * Page through the addresses stored in the contract's builder index and read
 * each address's nickname.
 *
 * The list function is a read-only simulation, so nothing is signed or
 * submitted. One extra address detects the final page without an empty request.
 *
 * @param {string} contractId Kitewell contract (C…)
 * @param {{ start?: number, limit?: number }} [options]
 * @returns {Promise<{ start: number, limit: number, rows: { address: string, name: string|null }[], nextStart: number|null }>}
 */
export async function listKitewellBuilders(
  contractId,
  { start = 0, limit = BUILDER_PAGE_SIZE } = {}
) {
  if (!StellarSdk.StrKey.isValidContract(contractId)) {
    throw new Error(
      "Contract ID must be a valid Soroban contract strkey (C…)."
    );
  }

  const pageStart = Number(start);
  const pageLimit = Number(limit);
  if (!Number.isSafeInteger(pageStart) || pageStart < 0) {
    throw new Error("Builder page start must be zero or a positive index.");
  }
  if (!Number.isSafeInteger(pageLimit) || pageLimit <= 0 || pageLimit >= 50) {
    throw new Error("Builder page size must be between 1 and 49.");
  }

  const contract = new StellarSdk.Contract(contractId);
  const source = new StellarSdk.Account(ZERO_ADDRESS, "0");

  const simulate = async (method, ...args) => {
    const tx = buildContractTx(contract, method, args, source, 30);
    const sim = await sorobanRpc.simulateTransaction(tx);
    if (sim.error) {
      throw sorobanSimulateError(sim, { contractId, functionName: method });
    }
    return sim.result?.retval ?? null;
  };

  const retval = await simulate(
    "list_builders",
    StellarSdk.nativeToScVal(pageStart, { type: "u32" }),
    StellarSdk.nativeToScVal(pageLimit + 1, { type: "u32" })
  );
  const addresses = retval ? StellarSdk.scValToNative(retval) : [];
  const page = pageBuilderAddresses(addresses || [], pageStart, pageLimit);

  // The index only stores addresses; the nickname still comes from
  // get_builder so the list and the single-builder lookup never disagree.
  const rows = await Promise.all(
    page.rows.map(async (address) => {
      const name = await simulate(
        "get_builder",
        StellarSdk.nativeToScVal(address, { type: "address" })
      ).then(scOptionToNative);
      return { address, name };
    })
  );

  return {
    start: pageStart,
    limit: pageLimit,
    rows,
    nextStart: page.nextStart,
  };
}

/**
 * Look up one registered builder by address via Soroban RPC.
 *
 * The lookup is a read-only simulation, so the connected wallet does not have
 * to be the builder: any valid G… address can be queried.
 *
 * @param {string} contractId Kitewell contract (C…)
 * @param {string} address Stellar account address (G…)
 * @returns {Promise<{ address: string, name: string|null, registered: boolean, label: string }>}
 */
export async function readKitewellBuilder(contractId, address) {
  const normalized = normalizeBuilderAddress(address);
  if (!StellarSdk.StrKey.isValidContract(contractId)) {
    throw new Error(
      "Contract ID must be a valid Soroban contract strkey (C…)."
    );
  }

  const contract = new StellarSdk.Contract(contractId);
  const source = new StellarSdk.Account(ZERO_ADDRESS, "0");
  const addressArg = StellarSdk.nativeToScVal(normalized, { type: "address" });
  const transaction = buildContractTx(
    contract,
    "get_builder",
    [addressArg],
    source,
    30
  );
  const simulation = await sorobanRpc.simulateTransaction(transaction);
  if (simulation.error) {
    throw sorobanSimulateError(simulation, {
      contractId,
      functionName: "get_builder",
    });
  }

  let removal = null;
  try {
    const removalTx = buildContractTx(
      contract,
      "removal_of",
      [addressArg],
      source,
      30
    );
    const removalSim = await sorobanRpc.simulateTransaction(removalTx);
    if (!removalSim.error) {
      removal = decodeRemoval(removalSim.result?.retval ?? null);
    }
  } catch {
    // Pre-moderation contracts do not expose removal_of.
  }

  return describeBuilderLookup(
    normalized,
    decodeBuilderName(simulation.result?.retval ?? null),
    removal
  );
}

/**
 * Propose a successor admin for the Kitewell contract.
 * Only the current admin can call this. The proposal does not move admin
 * rights by itself — the successor must call accept_admin.
 *
 * @param {string} publicKey - Current admin's public key
 * @param {string} contractId - The contract's C… address
 * @param {string} newAdminAddress - The proposed successor's address
 * @returns {Promise<{ hash: string, confirmed: boolean }>}
 */
export async function proposeAdminWithFreighter(
  publicKey,
  contractId,
  newAdminAddress
) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Current admin address is invalid.");
  }
  if (!StellarSdk.StrKey.isValidContract(contractId)) {
    throw new Error(
      "Contract ID must be a valid Soroban contract strkey (C…)."
    );
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(newAdminAddress)) {
    throw new Error("New admin address must be a valid Stellar public key (G…).");
  }

  const contract = new StellarSdk.Contract(contractId);
  const sourceAccount = await sorobanRpc.getAccount(publicKey);
  const transaction = buildContractTx(
    contract,
    "propose_admin",
    [
      StellarSdk.nativeToScVal(publicKey, { type: "address" }),
      StellarSdk.nativeToScVal(newAdminAddress, { type: "address" }),
    ],
    sourceAccount
  );

  const prepared = await prepareSorobanTransaction(
    (tx) => sorobanRpc.prepareTransaction(tx),
    transaction
  );
  const signedTx = await signWithFreighter(prepared.toXDR(), publicKey);
  rememberSubmission(signedTx, { label: "proposeAdmin", sourceAccount: publicKey });
  const sendResult = await sorobanRpc.sendTransaction(signedTx);

  if (sendResult.status === "ERROR") {
    throw new Error(
      `Propose admin rejected by the network. Tx hash: ${sendResult.hash}`
    );
  }

  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    const status = await sorobanRpc.getTransaction(sendResult.hash);
    if (status.status === "SUCCESS") {
      return { hash: sendResult.hash, confirmed: true };
    }
    if (status.status === "FAILED") {
      throw sorobanConfirmError("Propose admin", sendResult.hash, status);
    }
    await sleep(POLL_INTERVAL_MS);
  }

  return { hash: sendResult.hash, confirmed: false };
}

/**
 * Simulate the builder registration without signing or submitting it, so the
 * panel can show the return value and fee breakdown before the user signs.
 *
 * @returns {Promise<{
 *   error: string|null,
 *   inclusionFee: string|null,
 *   resourceFee: string|null,
 *   totalFee: string|null,
 *   returnValue: unknown,
 * }>} Fees in stroops.
 */
export async function simulateRegisterBuilder(publicKey, contractId, name) {
  const trimmed = (name || "").trim();
  if ([...trimmed].length > 64) {
    throw new Error("Builder name must be 64 characters or fewer.");
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  if (!StellarSdk.StrKey.isValidContract(contractId)) {
    throw new Error(
      "Contract ID must be a valid Soroban contract strkey (C…)."
    );
  }

  const contract = new StellarSdk.Contract(contractId);
  const sourceAccount = await sorobanRpc.getAccount(publicKey);
  const transaction = buildContractTx(
    contract,
    "register",
    [
      StellarSdk.nativeToScVal(publicKey, { type: "address" }),
      StellarSdk.nativeToScVal(trimmed, { type: "string" }),
    ],
    sourceAccount
  );

  // Simulation only: the user still has to press Sign to submit.
  const simulation = await sorobanRpc.simulateTransaction(transaction);
  const fees = parseSimulationFees(simulation, transaction.fee);
  const hasReturnValue =
    simulation?.result &&
    Object.prototype.hasOwnProperty.call(simulation.result, "retval");
  const rawError =
    fees.error || (hasReturnValue ? null : "Simulation returned no result.");
  const decoded = rawError
    ? decodeSorobanFailure({
        ...simulation,
        error: rawError,
        phase: "simulate",
        contractId,
        functionName: "register",
      })
    : null;
  return {
    ...fees,
    error: decoded ? decoded.message : null,
    decoded,
    diagnostics: decoded?.diagnostics || [],
    returnValue:
      fees.error || !hasReturnValue
        ? null
        : StellarSdk.scValToNative(simulation.result.retval),
    authAddresses: parseSimulationAuthorizationAddresses(
      simulation?.result?.auth
    ),
  };
}

/**
 * Accept a pending admin transfer for the Kitewell contract.
 * Only the pending admin can call this. On success, the caller becomes the
 * live admin and the pending slot clears.
 *
 * @param {string} publicKey - Pending admin's public key (must match pending)
 * @param {string} contractId - The contract's C… address
 * @returns {Promise<{ hash: string, confirmed: boolean }>}
 */
export async function acceptAdminWithFreighter(publicKey, contractId) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Pending admin address is invalid.");
  }
  if (!StellarSdk.StrKey.isValidContract(contractId)) {
    throw new Error(
      "Contract ID must be a valid Soroban contract strkey (C…)."
    );
  }

  const contract = new StellarSdk.Contract(contractId);
  const sourceAccount = await sorobanRpc.getAccount(publicKey);
  const transaction = buildContractTx(
    contract,
    "accept_admin",
    [StellarSdk.nativeToScVal(publicKey, { type: "address" })],
    sourceAccount
  );

  const prepared = await prepareSorobanTransaction(
    (tx) => sorobanRpc.prepareTransaction(tx),
    transaction
  );
  const signedTx = await signWithFreighter(prepared.toXDR(), publicKey);
  rememberSubmission(signedTx, { label: "acceptAdmin", sourceAccount: publicKey });
  const sendResult = await sorobanRpc.sendTransaction(signedTx);

  if (sendResult.status === "ERROR") {
    throw new Error(
      `Accept admin rejected by the network. Tx hash: ${sendResult.hash}`
    );
  }

  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    const status = await sorobanRpc.getTransaction(sendResult.hash);
    if (status.status === "SUCCESS") {
      return { hash: sendResult.hash, confirmed: true };
    }
    if (status.status === "FAILED") {
      throw sorobanConfirmError("Accept admin", sendResult.hash, status);
    }
    await sleep(POLL_INTERVAL_MS);
  }

  return { hash: sendResult.hash, confirmed: false };
}

/** Rename the connected builder's own check-in. */
export async function renameBuilderWithFreighter(
  publicKey,
  contractId,
  newName
) {
  const trimmed = (newName || "").trim();
  if (!trimmed) {
    throw new Error("Enter a builder name to rename.");
  }
  if ([...trimmed].length > 64) {
    throw new Error("Builder name must be 64 characters or fewer.");
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  if (!StellarSdk.StrKey.isValidContract(contractId)) {
    throw new Error(
      "Contract ID must be a valid Soroban contract strkey (C…)."
    );
  }

  const contract = new StellarSdk.Contract(contractId);
  const sourceAccount = await sorobanRpc.getAccount(publicKey);
  const transaction = buildContractTx(
    contract,
    "rename",
    [
      StellarSdk.nativeToScVal(publicKey, { type: "address" }),
      StellarSdk.nativeToScVal(trimmed, { type: "string" }),
    ],
    sourceAccount
  );

  const prepared = await prepareSorobanTransaction(
    (tx) => sorobanRpc.prepareTransaction(tx),
    transaction
  );
  const signedTx = await signWithFreighter(prepared.toXDR(), publicKey);
  rememberSubmission(signedTx, { label: "rename", sourceAccount: publicKey });
  const sendResult = await sorobanRpc.sendTransaction(signedTx);

  if (sendResult.status === "ERROR") {
    throw new Error(
      `Contract invoke rejected by the network. Tx hash: ${sendResult.hash}`
    );
  }

  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    const status = await sorobanRpc.getTransaction(sendResult.hash);
    if (status.status === "SUCCESS") {
      return {
        hash: sendResult.hash,
        confirmed: true,
      };
    }
    if (status.status === "FAILED") {
      throw sorobanConfirmError("Contract invoke", sendResult.hash, status);
    }
    await sleep(POLL_INTERVAL_MS);
  }

  return { hash: sendResult.hash, confirmed: false };
}

/** Restore an archived contract instance from the Soroban ledger. */
export async function restoreContractWithFreighter(publicKey, contractId) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  if (!StellarSdk.StrKey.isValidContract(contractId)) {
    throw new Error(
      "Contract ID must be a valid Soroban contract strkey (C…)."
    );
  }

  const contractAddress = new StellarSdk.Address(contractId);
  const instanceKey = StellarSdk.xdr.LedgerKey.contractData(
    new StellarSdk.xdr.LedgerKeyContractData({
      contract: contractAddress.toScAddress(),
      key: StellarSdk.xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: StellarSdk.xdr.ContractDataDurability.persistent(),
    })
  );

  const sourceAccount = await sorobanRpc.getAccount(publicKey);
  const restoreOp = StellarSdk.Operation.restoreFootprint({
    source: publicKey,
  });

  const transaction = new StellarSdk.TransactionBuilder(sourceAccount, {
    fee: "100000",
    networkPassphrase: currentPassphrase(),
  })
    .addOperation(restoreOp)
    .setSorobanData(
      new StellarSdk.SorobanDataBuilder()
        .setReadWrite([instanceKey])
        .build()
    )
    .setTimeout(180)
    .build();

  const prepared = await prepareSorobanTransaction(
    (tx) => sorobanRpc.prepareTransaction(tx),
    transaction
  );
  const signedTx = await signWithFreighter(prepared.toXDR(), publicKey);
  rememberSubmission(signedTx, { label: "restore", sourceAccount: publicKey });
  const sendResult = await sorobanRpc.sendTransaction(signedTx);

  if (sendResult.status === "ERROR") {
    throw new Error(
      `Restore operation rejected by the network. Tx hash: ${sendResult.hash}`
    );
  }

  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    const status = await sorobanRpc.getTransaction(sendResult.hash);
    if (status.status === "SUCCESS") {
      return {
        hash: sendResult.hash,
        confirmed: true,
      };
    }
    if (status.status === "FAILED") {
      throw sorobanConfirmError("Restore operation", sendResult.hash, status);
    }
    await sleep(POLL_INTERVAL_MS);
  }

  return { hash: sendResult.hash, confirmed: false };
}

/**
 * Pause or unpause registration. An admin or pauser signature is accepted;
 * anyone else gets the contract's NotAdmin error in plain language and the
 * flag is left untouched.
 */
export async function setPausedWithFreighter(
  publicKey,
  contractId,
  paused,
  expectedPassphrase = currentPassphrase()
) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }

  await assertFreighterNetwork(expectedPassphrase);

  return kitewellClient(contractId).setPaused(
    publicKey,
    Boolean(paused),
    freighterSigner(publicKey)
  );
}

async function invokeRoleChange(publicKey, contractId, method, address, role) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  if (!StellarSdk.StrKey.isValidContract(contractId)) {
    throw new Error(
      "Contract ID must be a valid Soroban contract strkey (C…)."
    );
  }
  if (!isValidRoleAddress(address)) {
    throw new Error("Role address must be a valid account or contract address.");
  }
  if (!KITEWELL_ROLES.includes(role)) {
    throw new Error("Role must be Admin, Pauser, or Moderator.");
  }

  const contract = new StellarSdk.Contract(contractId);
  const sourceAccount = await sorobanRpc.getAccount(publicKey);
  const transaction = buildContractTx(
    contract,
    method,
    [
      StellarSdk.nativeToScVal(publicKey, { type: "address" }),
      StellarSdk.nativeToScVal(address, { type: "address" }),
      roleToScVal(role),
    ],
    sourceAccount
  );

  const prepared = await sorobanRpc.prepareTransaction(transaction);
  const signedTx = await signWithFreighter(prepared.toXDR(), publicKey);
  const sendResult = await sorobanRpc.sendTransaction(signedTx);

  if (sendResult.status === "ERROR") {
    throw new Error(
      `Role change rejected by the network. Tx hash: ${sendResult.hash}`
    );
  }

  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    const status = await sorobanRpc.getTransaction(sendResult.hash);
    if (status.status === "SUCCESS") {
      return { hash: sendResult.hash, confirmed: true };
    }
    if (status.status === "FAILED") {
      throw new Error(
        `Role change failed on-chain. Tx hash: ${sendResult.hash}`
      );
    }
    await sleep(POLL_INTERVAL_MS);
  }

  return { hash: sendResult.hash, confirmed: false };
}

/** Grant a role. Admin only. */
export async function grantRoleWithFreighter(
  publicKey,
  contractId,
  address,
  role
) {
  return invokeRoleChange(publicKey, contractId, "grant_role", address, role);
}

/** Revoke a role. Admin only. */
export async function revokeRoleWithFreighter(
  publicKey,
  contractId,
  address,
  role
) {
  return invokeRoleChange(publicKey, contractId, "revoke_role", address, role);
}

async function invokeQueuedAction(publicKey, contractId, method, id) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  if (!StellarSdk.StrKey.isValidContract(contractId)) {
    throw new Error(
      "Contract ID must be a valid Soroban contract strkey (C…)."
    );
  }

  return kitewellClient(contractId)[method](
    publicKey,
    id,
    freighterSigner(publicKey)
  );
}

/** Execute a queued privileged action once its delay has elapsed. */
export async function executeActionWithFreighter(publicKey, contractId, id) {
  return invokeQueuedAction(publicKey, contractId, "execute", id);
}

/** Cancel a queued privileged action. Admin only. */
export async function cancelActionWithFreighter(publicKey, contractId, id) {
  return invokeQueuedAction(publicKey, contractId, "cancel", id);
}

async function invokeModeration(publicKey, contractId, method, address, extraArgs = []) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  if (!StellarSdk.StrKey.isValidContract(contractId)) {
    throw new Error(
      "Contract ID must be a valid Soroban contract strkey (C…)."
    );
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(address)) {
    throw new Error("Builder address must be a valid Stellar public key (G…).");
  }

  const contract = new StellarSdk.Contract(contractId);
  const sourceAccount = await sorobanRpc.getAccount(publicKey);
  const transaction = buildContractTx(
    contract,
    method,
    [
      StellarSdk.nativeToScVal(publicKey, { type: "address" }),
      StellarSdk.nativeToScVal(address, { type: "address" }),
      ...extraArgs,
    ],
    sourceAccount
  );

  let prepared;
  try {
    prepared = await sorobanRpc.prepareTransaction(transaction);
  } catch (err) {
    throw new Error(describeContractError(err), { cause: err });
  }
  const signedTx = await signWithFreighter(prepared.toXDR(), publicKey);
  const sendResult = await sorobanRpc.sendTransaction(signedTx);

  if (sendResult.status === "ERROR") {
    throw new Error(
      `Moderation rejected by the network. Tx hash: ${sendResult.hash}`
    );
  }

  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    const status = await sorobanRpc.getTransaction(sendResult.hash);
    if (status.status === "SUCCESS") {
      return { hash: sendResult.hash, confirmed: true };
    }
    if (status.status === "FAILED") {
      throw new Error(
        `Moderation failed on-chain. Tx hash: ${sendResult.hash}`
      );
    }
    await sleep(POLL_INTERVAL_MS);
  }

  return { hash: sendResult.hash, confirmed: false };
}

/** Remove or block a builder. Moderator only. */
export async function moderateRemoveWithFreighter(
  publicKey,
  contractId,
  address,
  reason
) {
  const code = Number(reason);
  if (!Number.isInteger(code) || code < 1) {
    throw new Error("Removal reason must be a positive code.");
  }
  return invokeModeration(publicKey, contractId, "moderate_remove", address, [
    StellarSdk.nativeToScVal(code, { type: "u32" }),
  ]);
}

/** Lift a moderator block. Moderator or admin. */
export async function liftBlockWithFreighter(publicKey, contractId, address) {
  return invokeModeration(publicKey, contractId, "lift_block", address);
}

/** Remove the connected builder's own check-in with their signature. */

export async function registerBuilderWithFreighter(
  publicKey,
  contractId,
  name,
  expectedPassphrase = currentPassphrase()
) {
  const trimmed = (name || "").trim();
  if (!trimmed) {
    throw new Error("Enter a builder name to register.");
  }
  if ([...trimmed].length > 64) {
    throw new Error("Builder name must be 64 characters or fewer.");
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }

  await assertFreighterNetwork(expectedPassphrase);

  return kitewellClient(contractId).register(
    publicKey,
    trimmed,
    freighterSigner(publicKey)
  );
}

/** The wallet signs the prepared inner transaction; the backend pays only its outer fee. */
export async function registerBuilderWithSponsor(publicKey, contractId, name, expectedPassphrase = currentPassphrase()) {
  const trimmed = (name || "").trim();
  if (!trimmed || [...trimmed].length > 64) throw new Error("Enter a builder name of 64 characters or fewer.");
  assertPublicKey(publicKey);
  if (!StellarSdk.StrKey.isValidContract(contractId)) throw new Error("Contract ID must be a valid Soroban contract strkey (C…).");
  await assertFreighterNetwork(expectedPassphrase);
  const account = await sorobanRpc.getAccount(publicKey);
  const now = Math.floor(Date.now() / 1000);
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: StellarSdk.BASE_FEE, networkPassphrase: currentPassphrase(),
  }).addOperation(new StellarSdk.Contract(contractId).call(
    "register",
    StellarSdk.nativeToScVal(publicKey, { type: "address" }),
    StellarSdk.nativeToScVal(trimmed, { type: "string" }),
  )).setTimebounds(now, now + 60).build();
  const prepared = await sorobanRpc.prepareTransaction(tx);
  const signed = await signWithFreighter(prepared.toXDR(), publicKey);
  const result = await sponsorSignedInner(publicKey, signed.toXDR());
  return { hash: result.hash, returnValue: null, confirmed: false };
}

export async function unregisterBuilderWithFreighter(
  publicKey,
  contractId,
  expectedPassphrase = currentPassphrase()
) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }

  await assertFreighterNetwork(expectedPassphrase);

  return kitewellClient(contractId).unregister(
    publicKey,
    freighterSigner(publicKey)
  );
}

function createMemo(memoType, value) {
  if (!value || (memoType === "hash" && !String(value).replace(/\s/g, ""))) {
    return null;
  }

  if (memoType === "text") {
    if (new TextEncoder().encode(value).length > MAX_MEMO_TEXT_BYTES) {
      throw new Error("Text memos must be 28 UTF-8 bytes or fewer.");
    }
    return StellarSdk.Memo.text(value);
  }

  if (memoType === "id") {
    if (!/^\d{1,20}$/.test(value) || BigInt(value) > MAX_U64) {
      throw new Error("ID memos must be unsigned 64-bit integers.");
    }
    return StellarSdk.Memo.id(value);
  }

  if (memoType === "hash") {
    return StellarSdk.Memo.hash(normalizeHashMemo(value));
  }

  throw new Error(`Unsupported memo type: ${memoType}`);
}

export function normalizeHashMemo(value) {
  const normalized = String(value ?? "").replace(/\s/g, "");
  if (!normalized) throw new Error("Hash memo is required.");
  if (!/^[0-9a-fA-F]{64}$/.test(normalized)) {
    throw new Error("Hash memos must be exactly 64 hexadecimal characters.");
  }
  return normalized;
}

export function isTxBadSeqFailure(error) {
  if (!error) return false;
  const resultCodes =
    error.result?.result_codes ||
    error.response?.data?.extras?.result_codes ||
    error.response?.data?.result_codes ||
    {};
  return (
    resultCodes.transaction === "tx_bad_seq" ||
    error.result?.tx_bad_seq === true ||
    error.tx_bad_seq === true ||
    String(error.message || error).toLowerCase().includes("tx_bad_seq")
  );
}

export async function checkFreighterInstalled() {
  return getWalletAdapter().isAvailable();
}

/** Ask the wallet for access and return its current address. */
export async function connectFreighterWallet() {
  return getWalletAdapter().connect();
}

/**
 * Block signing when the wallet's network does not match the lab selection.
 * Checked on every sign attempt so switching either side clears the block
 * without a reload.
 */
export async function assertFreighterNetworkMatches() {
  await assertWalletNetwork(currentPassphrase());
}

/**
 * Sign a SEP-10 web-auth challenge with the wallet and return the signed XDR.
 *
 * This is the `sign(unsignedXdr)` callback `sep10WebAuth.js` asks for, so the
 * module never touches the extension and the key never leaves it either. A
 * challenge is a transaction envelope, so it is signed as one (and the result
 * verified as signed by `publicKey`), after the same network guard, so a
 * challenge is never signed on a network the anchor did not issue it on.
 */
export async function signChallengeWithFreighter(unsignedXdr, publicKey) {
  const signed = await signTransactionWithWallet(unsignedXdr, {
    address: publicKey,
    networkPassphrase: currentPassphrase(),
  });
  return signed.toXDR();
}

/**
 * Ask the wallet to sign raw XDR and return the parsed signed transaction,
 * verified as the same transaction signed by `publicKey`. A rejected prompt
 * keeps the cancelled code so the failed-submit list records "cancelled".
 */
async function signWithFreighter(unsignedXdr, publicKey) {
  // Pin the flow to one network: refuse if the Lab network changes mid-prompt.
  const context = contextFor();
  assertNetworkContext(context);
  const signed = await signTransactionWithWallet(unsignedXdr, {
    address: publicKey,
    networkPassphrase: context.passphrase,
  });
  assertNetworkContext(context);
  return signed;
}


/**
 * Sign and submit an unsigned classic transaction through the sequence
 * coordinator. The wallet is asked only once earlier sequences for the
 * account have settled, and a stale sequence is rebuilt once.
 */
async function signAndSubmit(transaction, publicKey, options = {}) {
  const { bypassCoordinator = false, ...meta } = options;
  return mapClassicFailure(() =>
    submitClassicTransaction({
      transaction,
      accountId: publicKey,
      networkId: contextFor().id,
      bypassCoordinator,
      sign: (xdr) => signWithFreighter(xdr, publicKey),
      submit: async (signed) => {
        rememberSubmission(signed, { sourceAccount: publicKey, ...meta });
        const record = await submitEnvelopeThroughBackend(signed);
        if (record) return horizonResponseFromRecord(record);
        return getServer().submitTransaction(signed);
      },
      rebuild: bypassCoordinator
        ? undefined
        : async () => {
            const sourceAccount = await loadClassicSource(publicKey);
            return rebuildClassicTransaction(
              transaction,
              sourceAccount,
              currentPassphrase()
            );
          },
    })
  );
}


async function loadClassicSource(publicKey) {
  return loadClassicAccount(publicKey, (id) => getServer().loadAccount(id), {
    networkId: contextFor().id,
  });
}

async function withClassicSource(publicKey, worker) {
  const sourceAccount = await loadClassicSource(publicKey);
  try {
    return await worker(sourceAccount);
  } finally {
    abandonIfBuilt(publicKey, sourceAccount.sequenceReservation, contextFor().id);
  }
}

function buildClassic(sourceAccount, operations, options = {}) {
  return buildClassicTransaction(sourceAccount, operations, {
    networkPassphrase: currentPassphrase(),
    ...options,
  });
}

/** Map a Horizon rejection that the pipeline did not already map. */
async function mapClassicFailure(run) {
  try {
    return await run();
  } catch (error) {
    if (error?.transactionFailure) throw error;
    const transactionFailure = getTransactionFailure(error);
    if (!transactionFailure) throw error;

    const failureError = horizonFailureError(
      "Transaction failed on the network.",
      error
    );
    failureError.transactionFailure = transactionFailure;
    failureError.response = error?.response;
    throw failureError;
  }
}

/**
 * Submit an envelope that is already signed. It still waits its turn behind
 * earlier sequences for the account unless `bypassCoordinator` is set.
 */
async function submitSignedTransaction(signedTx, meta = {}) {
  const { bypassCoordinator = false, accountId, ...record } = meta;
  return mapClassicFailure(() =>
    submitClassicTransaction({
      signed: signedTx,
      accountId: accountId || record.sourceAccount,
      networkId: contextFor().id,
      bypassCoordinator,
      submit: async (signed) => {
        rememberSubmission(signed, record);
        const backendRecord = await submitEnvelopeThroughBackend(signed);
        if (backendRecord) return horizonResponseFromRecord(backendRecord);
        return getServer().submitTransaction(signed);
      },
    })
  );
}

export function buildClaimPredicate(mode, ledgerTime) {
  if (mode === "unconditional") {
    return StellarSdk.Claimant.predicateUnconditional();
  }

  const normalized = String(ledgerTime ?? "").trim();
  if (!/^\d+$/.test(normalized) || BigInt(normalized) < 0n) {
    throw new Error("Ledger time must be a non-negative Unix timestamp.");
  }

  const before = StellarSdk.Claimant.predicateBeforeAbsoluteTime(normalized);
  if (mode === "notBefore") {
    return StellarSdk.Claimant.predicateNot(before);
  }
  if (mode === "notAfter") {
    return before;
  }
  throw new Error("Unsupported claim predicate.");
}

export async function createClaimableBalanceWithFreighter({
  publicKey,
  claimant,
  amount,
  asset,
  predicateMode = "unconditional",
  ledgerTime = "",
} = {}) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(claimant)) {
    throw new Error("Claimant must be a valid Stellar public key (G…).");
  }
  if (!asset) {
    throw new Error("Choose an asset you hold.");
  }

  const normalizedAmount = normalizeAmount(amount, "Claimable balance amount");
  if (parseFloat(normalizedAmount) <= 0) {
    throw new Error("Claimable balance amount must be greater than zero.");
  }

  const sdkAsset = asset.isNative
    ? StellarSdk.Asset.native()
    : new StellarSdk.Asset(asset.code, asset.issuer);
  const predicate = buildClaimPredicate(predicateMode, ledgerTime);
  const claimants = [new StellarSdk.Claimant(claimant, predicate)];

  const sourceAccount = await loadClassicSource(publicKey);
  const transaction = buildClassic(sourceAccount, [
      StellarSdk.Operation.createClaimableBalance({
        asset: sdkAsset,
        amount: normalizedAmount,
        claimants,
      })
    ], { timeout: 180 });

  return signAndSubmit(transaction, publicKey);
}

export async function claimClaimableBalanceWithFreighter(publicKey, balanceId) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  if (!/^([0-9a-fA-F]{72}|B[1-9A-HJ-NP-Za-km-z]{55})$/.test(balanceId || "")) {
    throw new Error("A valid claimable balance ID is required.");
  }

  const normalizedId =
    typeof balanceId === "string" && balanceId.startsWith("B")
      ? StellarSdk.StrKey.decodeClaimableBalance(balanceId).toString("hex")
      : balanceId;

  const sourceAccount = await loadClassicSource(publicKey);
  const transaction = buildClassic(sourceAccount, [
      StellarSdk.Operation.claimClaimableBalance({
        balanceId: normalizedId,
      })
    ], { timeout: 180 });

  return signAndSubmit(transaction, publicKey);
}

export const createClaimableBalance = createClaimableBalanceWithFreighter;
export const claimClaimableBalance = claimClaimableBalanceWithFreighter;

function normalizeClaimableBalanceId(balanceId) {
  if (!/^([0-9a-fA-F]{72}|B[1-9A-HJ-NP-Za-km-z]{55})$/.test(balanceId || "")) {
    throw new Error("A valid claimable balance ID is required.");
  }
  return typeof balanceId === "string" && balanceId.startsWith("B")
    ? StellarSdk.StrKey.decodeClaimableBalance(balanceId).toString("hex")
    : balanceId;
}

/** Claw back a claimable balance this account created. The issuer signs. */
export async function clawbackClaimableBalanceWithFreighter(publicKey, balanceId) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  const normalizedId = normalizeClaimableBalanceId(balanceId);
  const sourceAccount = await loadClassicSource(publicKey);
  const transaction = buildClassic(sourceAccount, [
      StellarSdk.Operation.clawbackClaimableBalance({
        balanceId: normalizedId,
      })
    ], { timeout: 180 });
  return signAndSubmit(transaction, publicKey);
}

/** Hard cap on the number of operations in one composed transaction. */
export const MAX_COMPOSED_OPERATIONS = 100;
const MAX_MANAGE_DATA_NAME_BYTES = 64;
const MAX_MANAGE_DATA_VALUE_BYTES = 64;

function assertComposedEntries(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error("Add at least one operation before signing.");
  }
  if (entries.length > MAX_COMPOSED_OPERATIONS) {
    throw new Error(
      `A transaction can contain at most ${MAX_COMPOSED_OPERATIONS} operations.`
    );
  }
}

/** Build one operation from a composer entry, validating it first. */
export function buildComposedOperation(entry = {}) {
  if (entry.type === "payment") {
    if (!StellarSdk.StrKey.isValidEd25519PublicKey(entry.destination)) {
      throw new Error("Destination must be a valid Stellar public key (G…).");
    }

    return StellarSdk.Operation.payment({
      destination: entry.destination,
      asset: resolvePaymentAsset(entry.asset),
      amount: normalizeAmount(entry.amount),
    });
  }

  if (entry.type === "changeTrust") {
    const code = String(entry.code ?? "").trim().toUpperCase();
    if (!code || code.length > 12) {
      throw new Error("Asset code must be 1–12 characters.");
    }
    if (!StellarSdk.StrKey.isValidEd25519PublicKey(entry.issuer)) {
      throw new Error("Issuer must be a valid Stellar public key (G…).");
    }

    return StellarSdk.Operation.changeTrust({
      asset: new StellarSdk.Asset(code, entry.issuer),
      limit: formatTrustlineLimit(entry.limit).formatted,
    });
  }

  if (entry.type === "manageData") {
    const name = String(entry.name ?? "").trim();
    if (!name) {
      throw new Error("Data entry name is required.");
    }
    if (new TextEncoder().encode(name).length > MAX_MANAGE_DATA_NAME_BYTES) {
      throw new Error("Data entry name must be 64 UTF-8 bytes or fewer.");
    }

    const value = String(entry.value ?? "");
    if (new TextEncoder().encode(value).length > MAX_MANAGE_DATA_VALUE_BYTES) {
      throw new Error("Data entry value must be 64 UTF-8 bytes or fewer.");
    }

    return StellarSdk.Operation.manageData({ name, value });
  }

  const address = value => {
    if (!StellarSdk.StrKey.isValidEd25519PublicKey(value)) {
      throw new Error("Destination must be a valid Stellar public key (G…).");
    }
    return value;
  };
  if (entry.type === "createAccount") {
    return StellarSdk.Operation.createAccount({
      destination: address(entry.destination),
      startingBalance: normalizeAmount(entry.amount, "Starting balance"),
    });
  }
  if (entry.type === "accountMerge") {
    return StellarSdk.Operation.accountMerge({ destination: address(entry.destination) });
  }
  if (entry.type === "manageSellOffer") {
    const selling = resolvePaymentAsset(entry.asset);
    const buying = resolvePaymentAsset(entry.buyingAsset);
    if (selling.equals(buying)) throw new Error("Choose different selling and buying assets.");
    return StellarSdk.Operation.manageSellOffer({
      selling, buying, amount: normalizeAmount(entry.amount),
      price: normalizeAmount(entry.price, "Price"), offerId: "0",
    });
  }
  if (entry.type === "createClaimableBalance") {
    return StellarSdk.Operation.createClaimableBalance({
      asset: resolvePaymentAsset(entry.asset),
      amount: normalizeAmount(entry.amount),
      claimants: [new StellarSdk.Claimant(address(entry.destination), StellarSdk.Claimant.predicateUnconditional())],
    });
  }
  throw new Error(`Unsupported operation type: ${entry.type}`);
}

/** Build a multi-operation transaction from composer entries. */
export function buildComposedTransaction(sourceAccount, entries) {
  assertComposedEntries(entries);

  return buildClassic(
    sourceAccount,
    entries.map((entry) => buildComposedOperation(entry)),
    { timeout: 180 }
  );
}

/**
 * Extract the Horizon operation index from a transaction-failed error so the
 * compose panel can point the user at the failing step.
 */
export function getFailedOperationIndex(error) {
  const codes =
    error?.response?.data?.extras?.result_codes?.operations ?? error?.response?.data?.extras?.result_codes?.operations;
  if (Array.isArray(codes)) {
    const failed = codes.findIndex(
      (code) => code && code !== "op_success"
    );
    if (failed !== -1) return failed;
  }
  return undefined;
}

/**
 * Build, sign with Freighter, and submit a multi-operation transaction.
 *
 * A failure response names the operation index Horizon rejected, so the panel
 * can point the user at the failing step rather than the whole transaction.
 */
export async function inspectComposedOperations(publicKey, entries) {
  assertComposedEntries(entries);
  const network = getActiveNetwork();
  const server = getServer();
  const raw = entries.map(buildComposedOperation);
  const operations = raw.map((op, index) => {
    const decoded = StellarSdk.Operation.fromXDRObject(op);
    if (decoded.type !== "manageSellOffer") return decoded;
    const price = raw[index].body().manageSellOfferOp().price();
    return { ...decoded, priceRatio: { n: BigInt(price.n()), d: BigInt(price.d()) } };
  });

  const addresses = new Set([publicKey]);
  for (const operation of operations) {
    if (operation.source) addresses.add(operation.source);
    if (operation.destination) addresses.add(operation.destination);
    for (const asset of [operation.asset, operation.line, operation.selling, operation.buying]) {
      if (asset?.issuer) addresses.add(asset.issuer);
    }
  }

  const accounts = new Map();
  const queue = [...addresses];
  const baseReservePromise = getLatestBaseReserve();
  await Promise.all([
    baseReservePromise,
    ...Array.from({ length: Math.min(6, queue.length) }, async () => {
      while (queue.length) {
        const id = queue.shift();
        try {
          accounts.set(id, await server.loadAccount(id));
        } catch (error) {
          if (error?.response?.status !== 404) throw error;
          accounts.set(id, null);
        }
      }
    }),
  ]);
  if (getActiveNetwork() !== network) throw new Error("The active network changed. Run preflight again.");

  const baseReserve = await baseReservePromise;
  const sourceAccount = accounts.get(publicKey);
  // Build through the classic pipeline so the selected fee and ceiling apply.
  const transaction = sourceAccount
    ? buildClassicTransaction(sourceAccount, raw, {
      networkPassphrase: network.passphrase,
      timeout: 180,
    })
    : null;
  const fee = transaction
    ? BigInt(transaction.fee)
    : BigInt(StellarSdk.BASE_FEE) * BigInt(raw.length);
  const findings = checkComposedOperations({
    operations, accounts, source: publicKey, baseReserve,
    fee, nativeAsset: StellarSdk.Asset.native(),
  });
  if (!transaction) return { findings };
  return { transaction, findings, network, server };
}

export async function submitComposedOperations(publicKey, entries, { onFindings, allowBlockers = false } = {}) {
  const { transaction, findings, network, server } = await inspectComposedOperations(publicKey, entries);
  onFindings?.(findings);
  if (!transaction || (!allowBlockers && findings.some(item => item.severity === "blocker"))) {
    throw new Error("Preflight found a blocker. Review the findings before signing.");
  }
  if (getActiveNetwork() !== network) throw new Error("The active network changed. Run preflight again.");
  const signedTx = await signWithFreighter(transaction.toXDR(), publicKey);
  if (getActiveNetwork() !== network) throw new Error("The active network changed. The transaction was not submitted.");
  rememberSubmission(signedTx, { label: "compose", sourceAccount: publicKey });

  try {
    const result = await server.submitTransaction(signedTx);
    return result;
  } catch (error) {
    const idx = getFailedOperationIndex(error);
    if (idx != null) {
      error.operationIndex = idx;
      error.message = `Operation index ${idx} failed: ${error.message}`;
    }
    throw error;
  }
}

function amountToStroops(value) {
  const [whole, fraction = ""] = String(value).trim().split(".");
  return (
    BigInt(whole || "0") * 10000000n +
    BigInt((fraction + "0000000").slice(0, 7))
  );
}

export function normalizeAmount(value, label = "Amount") {
  const text = String(value ?? "").trim();
  if (!/^\d+(\.\d{1,7})?$/.test(text)) {
    throw new Error(`${label} must be a positive number with up to 7 decimals.`);
  }

  const [whole, fraction = ""] = text.split(".");
  if (!/[1-9]/.test(whole) && !/[1-9]/.test(fraction)) {
    throw new Error(`${label} must be greater than zero.`);
  }

  return text;
}

function horizonCreateAccountError(error) {
  const body = error?.response?.data;
  if (body?.extras?.result_codes?.operations?.includes("op_already_exist")) {
    return "Destination account already exists.";
  }
  if (body?.extras?.result_codes?.operations?.length) {
    return body.extras.result_codes.operations.join(", ");
  }
  return error?.message || "Create account failed.";
}

/**
 * Create and fund a new Stellar account from the connected wallet.
 */
export async function createAccountWithFreighter(
  publicKey,
  destination,
  startingBalance
) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(destination)) {
    throw new Error("Destination must be a valid Stellar public key (G…).");
  }
  if (destination === publicKey) {
    throw new Error("The destination cannot be the connected account.");
  }

  const amount = normalizeAmount(startingBalance, "Starting balance");
  const [whole, fraction = ""] = amount.split(".");
  const belowMinimum =
    BigInt(whole) < 1n ||
    (BigInt(whole) === 0n && !/[1-9]/.test(fraction));
  if (belowMinimum) {
    throw new Error("Starting balance must be at least 1 XLM.");
  }
  const formattedAmount = `${whole}.${fraction.padEnd(7, "0")}`;

  try {
    await getServer().loadAccount(destination);
    throw new Error("Destination account already exists.");
  } catch (error) {
    if (error?.message === "Destination account already exists.") throw error;
    if (error?.response?.status !== 404) throw error;
  }

  return withClassicSource(publicKey, async (sourceAccount) => {
  // Check that the source retains enough lumens after the transfer and the
  // new subentry the createAccount operation adds.
  const baseReserveStroops = await getLatestBaseReserve();
  const baseReserve =
    typeof baseReserveStroops === "bigint"
      ? Number(baseReserveStroops) / 1e7
      : Number(baseReserveStroops) / 1e7;
  const reservePerSubentry = baseReserve;
  const currentSubentryCount = Number(sourceAccount.subentry_count ?? 0);
  // createAccount adds one new account subentry.
  const futureSubentryCount = currentSubentryCount + 1;
  const minimumBalance =
    baseReserve + futureSubentryCount * reservePerSubentry;
  const nativeBalance =
    sourceAccount.balances?.find((b) => b.asset_type === "native")?.balance;
  if (nativeBalance == null) {
    throw new Error(
      "Could not verify the account balance and subentries; account creation is disabled."
    );
  }
  const sourceBalance = Number(nativeBalance);
  const transferAmount = Number(formattedAmount);
  const balanceAfterTransfer = sourceBalance - transferAmount;
  if (balanceAfterTransfer <= minimumBalance) {
    throw new Error(
      `source must retain ${minimumBalance.toFixed(7)} XLM to create an account.`
    );
  }

  const transaction = buildClassic(sourceAccount, [
      StellarSdk.Operation.createAccount({
        destination,
        startingBalance: formattedAmount,
      })
    ], { timeout: 180 });

  try {
    return await signAndSubmit(transaction, publicKey);
  } catch (error) {
    throw new Error(`Create account failed: ${horizonCreateAccountError(error)}`, {
      cause: error,
    });
  }
  });
}

/**
 * Resolve a UI payment asset descriptor into an SDK Asset.
 * `null` / `{ isNative: true }` is native XLM; a credit asset is
 * `{ isNative: false, code, issuer }`.
 */
export function resolvePaymentAsset(asset) {
  if (!asset || asset.isNative) return StellarSdk.Asset.native();

  const code = (asset.code || "").trim().toUpperCase();
  if (!code || code.length > 12) {
    throw new Error("Asset code must be 1–12 characters.");
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(asset.issuer)) {
    throw new Error("Asset issuer must be a valid Stellar public key (G…).");
  }

  return new StellarSdk.Asset(code, asset.issuer);
}

/**
 * Build an unsigned transaction envelope from an operation list.
 *
 * Nothing is signed or submitted: the returned base64 XDR can be shown to the
 * user, copied, or handed to another signer/decoder. Building with an empty
 * operation list is rejected, so there is never an empty envelope to copy.
 *
 * @param {string} publicKey source account (must be a valid Stellar key)
 * @param {StellarSdk.xdr.Operation[]} operations one or more operations
 * @param {{ memo?: StellarSdk.Memo|null, timeout?: number }} [options]
 * @returns {Promise<string>} base64-encoded transaction envelope XDR
 */
export async function buildUnsignedEnvelope(
  publicKey,
  operations,
  { memo = null, timeout = 180 } = {}
) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new Error("Add at least one operation before building an envelope.");
  }

  // Load the account immediately before building so a stale sequence is refused.
  const sourceAccount = await loadClassicSource(publicKey);
  return buildClassic(sourceAccount, operations, { memo, timeout }).toXDR();
}

/**
 * Build the unsigned payment envelope without signing or submitting it.
 * `asset` accepts a UI descriptor (`{ isNative: true }` or
 * `{ isNative: false, code, issuer }`); omit it to send native XLM.
 *
 * @returns {Promise<string>} base64-encoded transaction envelope XDR
 */
export async function buildPaymentEnvelope(
  publicKey,
  destination,
  amount,
  asset = null,
  memoType = "text",
  memo = ""
) {
  const isAccountAddress =
    StellarSdk.StrKey.isValidEd25519PublicKey(destination) ||
    StellarSdk.StrKey.isValidMed25519PublicKey(destination);
  if (!isAccountAddress) {
    throw new Error(
      "Destination must be a valid Stellar public key (G…). A muxed address (M…) is also accepted."
    );
  }

  return buildUnsignedEnvelope(
    publicKey,
    [
      StellarSdk.Operation.payment({
        destination,
        asset: resolvePaymentAsset(asset),
        amount: amount.toString(),
      }),
    ],
    { memo: createMemo(memoType, memo) }
  );
}

/**
 * Sign an already-built unsigned envelope with Freighter and submit it.
 * Taking the XDR string keeps the signed payload identical to the one the user
 * previewed/copied.
 */
export async function submitEnvelopeWithFreighter(unsignedXdr, publicKey) {
  if (!unsignedXdr) {
    throw new Error("No unsigned envelope to sign.");
  }

  const signedTx = await signWithFreighter(unsignedXdr, publicKey);
  return submitSignedTransaction(signedTx, { sourceAccount: publicKey });
}

/**
 * Build a payment op, sign it with Freighter, and submit it to Horizon.
 * `asset` accepts a UI descriptor (`{ isNative: true }` or
 * `{ isNative: false, code, issuer }`); omit it to send native XLM.
 * Optional `minTime` and `maxTime` are Unix timestamps (seconds) for transaction time bounds.
 * When both are provided, they replace the default timeout.
 */
export async function sendPaymentWithFreighter(
  publicKey,
  destination,
  amount,
  asset = null,
  memoType = "text",
  memo = "",
  minTime = null,
  maxTime = null
) {
  const isAccountAddress =
    StellarSdk.StrKey.isValidEd25519PublicKey(destination) ||
    StellarSdk.StrKey.isValidMed25519PublicKey(destination);
  if (!isAccountAddress) {
    if (typeof destination === "string" && destination.startsWith("M")) {
      throw new Error(
        "Destination must be a valid Stellar public key or a muxed address (G… or M…)."
      );
    }
    throw new Error("Destination must be a valid Stellar public key (G…).");
  }

  const resolvedDestination = await resolveFederationAddress(destination);
  const isResolvedAccountAddress =
    StellarSdk.StrKey.isValidEd25519PublicKey(resolvedDestination) ||
    StellarSdk.StrKey.isValidMed25519PublicKey(resolvedDestination);
  if (!isResolvedAccountAddress) {
    throw new Error("Destination must be a valid Stellar public key (G…).");
  }

  // Validate time bounds if provided
  if (minTime !== null || maxTime !== null) {
    const min = minTime !== null ? Number(minTime) : 0;
    const max = maxTime !== null ? Number(maxTime) : 0;
    const now = Math.floor(Date.now() / 1000);

    if (minTime !== null && maxTime !== null && max <= min) {
      throw new Error("Maximum time must be after minimum time.");
    }
    if (maxTime !== null && max <= now) {
      throw new Error("Maximum time must be in the future.");
    }
  }

  const transactionMemo = createMemo(memoType, memo);
  const sourceAccount = await loadClassicSource(publicKey);
  const transaction = buildClassic(
    sourceAccount,
    [
      StellarSdk.Operation.payment({
        destination: resolvedDestination,
        asset: resolvePaymentAsset(asset),
        amount: amount.toString(),
      }),
    ],
    {
      memo: transactionMemo,
      timeBounds:
        minTime !== null || maxTime !== null ? { minTime, maxTime } : undefined,
    }
  );

  return signAndSubmit(transaction, publicKey);
}

/**
 * Build a path payment (strict send or strict receive), sign it with Freighter,
 * and submit it to Horizon Testnet.
 *
 * `sendAsset` / `destAsset` are UI descriptors ({ isNative } or
 * { isNative: false, code, issuer }). `path` is the optional comma-separated
 * intermediate hop list (e.g. "USDC:G…, XLM").
 *
 * Strict send fixes the amount sent (`amount`) and the minimum received
 * (`destMin`). Strict receive fixes the amount received (`amount`) and the
 * maximum sent (`sendMax`).
 */
export async function pathPaymentWithFreighter({
  publicKey,
  destination,
  mode = "strictSend",
  sendAsset,
  destAsset,
  amount,
  destMin,
  sendMax,
  path = "",
  timeoutSeconds = 60,
} = {}) {
  if (mode !== "strictSend" && mode !== "strictReceive") {
    throw new Error(`Unsupported path payment mode: ${mode}`);
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(destination)) {
    throw new Error("Destination must be a valid Stellar public key (G…).");
  }

  const isStrictReceive = mode === "strictReceive";
  const sourceAsset = buildAsset(sendAsset);
  const destinationAsset = buildAsset(destAsset);
  const intermediatePath = parsePathAssets(path);

  const amountValue = normalizeAmount(
    amount,
    isStrictReceive ? "Amount to receive" : "Amount to send"
  );
  const boundValue = normalizeAmount(
    isStrictReceive ? sendMax : destMin,
    isStrictReceive ? "Maximum to send" : "Minimum received"
  );

  const resolvedDestination = await resolveFederationAddress(destination);

  const operation = isStrictReceive
    ? StellarSdk.Operation.pathPaymentStrictReceive({
        sendAsset: sourceAsset,
        sendMax: boundValue,
        destination: resolvedDestination,
        destAsset: destinationAsset,
        destAmount: amountValue,
        path: intermediatePath,
      })
    : StellarSdk.Operation.pathPaymentStrictSend({
        sendAsset: sourceAsset,
        sendAmount: amountValue,
        destination: resolvedDestination,
        destAsset: destinationAsset,
        destMin: boundValue,
        path: intermediatePath,
      });

  // Load the account immediately before building so a stale sequence is refused.
  const sourceAccount = await loadClassicSource(publicKey);
  const transaction = buildClassic(sourceAccount, [operation], {
    timeout: timeoutSeconds,
  });

  return signAndSubmit(transaction, publicKey);
}

/** Reprice one open offer, keeping its offer id and remaining selling amount. */
export async function changeOfferPriceWithFreighter(publicKey, offer, newPrice) {
  if (!offer || !/^[1-9]\d*$/.test(String(offer.id))) {
    throw new Error("Select an open offer to reprice.");
  }
  const price = String(newPrice ?? "").trim();
  if (!/^\d+(\.\d+)?$/.test(price) || !/[1-9]/.test(price)) {
    throw new Error("New price must be greater than zero.");
  }

  // A partial fill may have changed the remaining amount since the list loaded.
  const currentOffer = await getServer().offers().offer(String(offer.id)).call();
  if (currentOffer.seller !== publicKey) {
    throw new Error("This offer is no longer open for the connected account.");
  }

  const selling = buildAsset({
    isNative: currentOffer.selling.asset_type === "native",
    code: currentOffer.selling.asset_code,
    issuer: currentOffer.selling.asset_issuer,
  });
  const buying = buildAsset({
    isNative: currentOffer.buying.asset_type === "native",
    code: currentOffer.buying.asset_code,
    issuer: currentOffer.buying.asset_issuer,
  });
  const amount = normalizeAmount(currentOffer.amount, "Remaining offer amount");
  const operation = StellarSdk.Operation.manageSellOffer({
    selling,
    buying,
    amount,
    price,
    offerId: String(offer.id),
  });

  const sourceAccount = await loadClassicSource(publicKey);
  const transaction = buildClassic(sourceAccount, [operation]);

  const result = await signAndSubmit(transaction, publicKey);
  return { ...result, oldPrice: currentOffer.price };
}

export function buildSacTransferTransaction(publicKey, destination, amount, asset, sequence = "0") {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  const isAccount = StellarSdk.StrKey.isValidEd25519PublicKey(destination);
  const isContract = StellarSdk.StrKey.isValidContract(destination);
  if (!isAccount && !isContract) {
    throw new Error("Destination must be a Stellar account (G…) or contract (C…).");
  }
  if (isAccount && destination === publicKey) {
    throw new Error("Destination must be different from the source account.");
  }
  const passphrase = currentPassphrase();
  const contractId = deriveAssetContractId(asset, passphrase);
  return buildSacTransferTx({
    publicKey,
    destination,
    amount,
    contractId,
    passphrase,
    sequence,
  });
}

export async function sendSacTransferWithFreighter({
  publicKey,
  destination,
  amount,
  asset,
  availableBalance,
  context,
} = {}) {
  if (availableBalance !== undefined && availableBalance !== null) {
    const normalized = normalizeAmount(amount, "Amount");
    if (Number(normalized) > Number(availableBalance)) {
      throw new Error(`Insufficient SAC balance. Available: ${availableBalance}.`);
    }
  }
  const ctx = contextFor(context);
  const account = await sorobanRpc.getAccount(publicKey);
  const transaction = buildSacTransferTransaction(
    publicKey,
    destination,
    amount,
    asset,
    account.sequence
  );
  const prepared = await prepareSorobanTransaction(
    (tx) => sorobanRpc.prepareTransaction(tx),
    transaction
  );
  const signedTx = await signWithFreighter(prepared.toXDR(), publicKey);
  rememberSubmission(signedTx, { label: "sacTransfer", sourceAccount: publicKey });
  const result = await sorobanRpc.sendTransaction(signedTx);
  if (result.status === "ERROR") {
    throw new Error(`SAC transfer rejected by the network. Tx hash: ${result.hash}`);
  }
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    const status = await sorobanRpc.getTransaction(result.hash);
    if (status.status === "SUCCESS") {
      return { hash: result.hash, confirmed: true, network: ctx.id };
    }
    if (status.status === "FAILED") {
      throw sorobanConfirmError("Asset contract transfer", result.hash, status);
    }
    await sleep(POLL_INTERVAL_MS);
  }
  return { hash: result.hash, confirmed: false, network: ctx.id };
}

export const sendSacAssetTransferWithFreighter = sendSacTransferWithFreighter;

export {
  buildSacApproveTx,
  buildSacClawbackTx,
  buildSacMintTx,
  buildSacSetAuthorizedTx,
  buildSacTransferFromTx,
  decodeSacFailure,
  deployAssetContract,
  deriveAssetContractId,
  isIssuerOrAdmin,
  mapSacEvents,
  previewSacTransaction,
  readAssetContractStatus,
  readSacAdmin,
  readSacAllowance,
  readSacBalance,
  readSacEvents,
  readSacMetadata,
} from "./assetContract";

export function inspectInnerEnvelope(innerXdr) {
  if (!innerXdr || !String(innerXdr).trim()) {
    throw new Error("Paste an inner transaction envelope.");
  }
  const transaction = StellarSdk.TransactionBuilder.fromXDR(
    String(innerXdr).trim(),
    currentPassphrase()
  );
  if (transaction instanceof StellarSdk.FeeBumpTransaction) {
    throw new Error("The pasted envelope is already a fee-bump transaction.");
  }
  return {
    transaction,
    source: transaction.source,
    fee: transaction.fee,
    operationCount: transaction.operations.length,
    ...transactionFeeComponents(transaction),
    maxTime: transaction.timeBounds?.maxTime ?? null,
    hash: Buffer.from(transaction.hash()).toString("hex"),
  };
}

export async function feeBumpInnerEnvelopeWithFreighter(
  publicKey,
  innerXdr,
  feePerOperation,
  { feeStats = null, previousFeePerOperation = null } = {}
) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  const { transaction: inner, maxTime, ...details } = inspectInnerEnvelope(innerXdr);
  const maxTimeSeconds = Number(maxTime);
  if (Number.isFinite(maxTimeSeconds) && maxTimeSeconds > 0 &&
      maxTimeSeconds <= Math.floor(Date.now() / 1000)) {
    throw new Error("The inner transaction's time bounds have expired; it can no longer be applied.");
  }

  const innerHash = Buffer.from(inner.hash()).toString("hex");
  const storedPreviousRate = getInflightStore().getPreviousFeeBumpRate(innerHash);
  const previousRate = [previousFeePerOperation, storedPreviousRate]
    .filter((rate) => rate != null)
    .map(BigInt)
    .reduce((highest, rate) => rate > highest ? rate : highest, 0n);
  const pricing = calculateFeeBumpPricing({
    innerFee: details.innerFee,
    resourceFee: details.resourceFee,
    operationCount: details.operationCount,
    feeStats,
    baseFee: feeStats?.baseFee,
    previousFeePerOperation: previousRate > 0n ? previousRate.toString() : null,
  });
  const feeText = String(feePerOperation ?? pricing.recommendedFeePerOperation).trim();
  if (!/^\d+$/.test(feeText) || BigInt(feeText) <= 0n) {
    throw new Error("Fee per operation must be greater than zero.");
  }
  if (BigInt(feeText) < BigInt(pricing.minimumFeePerOperation)) {
    throw new Error(
      `Fee per operation must be at least ${pricing.minimumFeePerOperation} stroops; this transaction requires a minimum outer fee of ${pricing.minimumOuterFee} stroops.`
    );
  }

  const feeBump = buildClassicFeeBump(
    publicKey,
    feeText,
    inner,
    currentPassphrase()
  );
  const requiredBalance = BigInt(feeBump.fee);
  const feeSourceAccount = await getServer().loadAccount(publicKey);
  const nativeBalance = feeSourceAccount.balances?.find(
    (balance) => balance.asset_type === "native"
  )?.balance;
  if (nativeBalance == null) {
    throw new Error("Could not verify the fee source's available XLM balance.");
  }
  const availableBalance = toStroops(String(nativeBalance));
  if (availableBalance < requiredBalance) {
    throw new Error(
      `Insufficient XLM balance for the fee bump. Required: ${requiredBalance} stroops; available: ${availableBalance} stroops.`
    );
  }

  try {
    const result = await signAndSubmit(feeBump, publicKey, {
      label: "feeBump",
      bypassCoordinator: true,
      feeBumpInnerHash: innerHash,
      feeBumpFeePerOperation: feeText,
    });
    getInflightStore().linkFeeBump(innerHash, result.hash);
    return {
      ...result,
      hash: result.hash,
      innerHash,
      outerHash: result.hash,
      feePerOperation: feeText,
      totalFee: feeBump.fee,
    };
  } catch (error) {
    if (getTransactionFailure(error)?.transactionCode !== "tx_fee_bump_inner_success") {
      throw error;
    }
    const store = getInflightStore();
    store.updateState(innerHash, "success");
    store.updateState(Buffer.from(feeBump.hash()).toString("hex"), "failed");
    return {
      hash: innerHash,
      innerHash,
      outerHash: null,
      feePerOperation: feeText,
      alreadyApplied: true,
    };
  }
}

export async function speedUpTransactionWithFreighter(publicKey, envelopeXdr, feeStats = null) {
  if (!envelopeXdr || !String(envelopeXdr).trim()) {
    throw new Error("The signed inner envelope is not available. Enable envelope retention before submitting transactions.");
  }
  let envelope;
  try {
    envelope = StellarSdk.TransactionBuilder.fromXDR(
      String(envelopeXdr).trim(),
      currentPassphrase()
    );
  } catch {
    throw new Error("The stored transaction envelope could not be read for the selected network.");
  }
  const inner = innerTransactionOf(envelope);
  let previousFeePerOperation = null;
  if (envelope instanceof StellarSdk.FeeBumpTransaction) {
    previousFeePerOperation = transactionFeeRate(envelope);
  }
  return feeBumpInnerEnvelopeWithFreighter(
    publicKey,
    inner.toXDR(),
    null,
    { feeStats, previousFeePerOperation }
  );
}

export async function sponsorSignedInner(publicKey, innerXdr) {
  assertPublicKey(publicKey);
  const info = inspectInnerEnvelope(innerXdr);
  if (info.source !== publicKey) throw new Error("Inner source must be the connected wallet.");
  const network = getActiveNetwork().id;
  return requestSponsoredFeeBump(publicKey, innerXdr, network, async (challengeXdr) => {
    const signed = await signWithFreighter(challengeXdr, publicKey);
    return signed.toXDR();
  });
}

/**
 * Establish or raise a trustline for a credit asset on Testnet.
 * limit "0" removes the trustline (when balance is zero).
 */
export async function changeTrustWithFreighter(
  publicKey,
  assetCode,
  assetIssuer,
  limit = "1000000"
) {
  if (!assetCode || assetCode.length > 12) {
    throw new Error("Asset code must be 1–12 characters.");
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(assetIssuer)) {
    throw new Error("Issuer must be a valid Stellar public key (G…).");
  }

  const asset = new StellarSdk.Asset(assetCode.toUpperCase(), assetIssuer);
  // Load the account immediately before building so a stale sequence is refused.
  return withClassicSource(publicKey, async (sourceAccount) => {
  if (limit !== "0") {
    const baseReserve = await getLatestBaseReserve();
    const subentryCount = Number(sourceAccount.subentry_count);
    const nativeBalance = sourceAccount.balances?.find(
      (balance) => balance.asset_type === "native"
    )?.balance;
    if (!Number.isInteger(subentryCount) || nativeBalance == null) {
      throw new Error(
        "Could not verify the account balance and subentries; trustline signing is disabled."
      );
    }

    const hasTrustline = sourceAccount.balances.some(
      (balance) =>
        balance.asset_issuer === assetIssuer &&
        balance.asset_code === assetCode.toUpperCase()
    );
    const minimum = minimumBalanceInStroops(
      baseReserve,
      subentryCount + (hasTrustline ? 0 : 1)
    );
    if (
      !remainsAboveMinimum(
        nativeBalance,
        "0",
        StellarSdk.BASE_FEE,
        minimum
      )
    ) {
      const required = formatStroops(minimum + BigInt(StellarSdk.BASE_FEE));
      throw new Error(
        `Insufficient XLM for this trustline: the account needs ${required} XLM for its reserve and fee.`
      );
    }
  }

  const transaction = buildClassic(sourceAccount, [
      StellarSdk.Operation.changeTrust({
        asset,
        limit: limit.toString(),
      })
    ], { timeout: 180 });

  return signAndSubmit(transaction, publicKey);
  });
}

/** Revoke this account's sponsorship of one of its sponsored trustlines. */
export async function revokeTrustlineSponsorshipWithFreighter(
  publicKey,
  assetCode,
  assetIssuer,
  trustlineAccount = publicKey
) {
  if (!assetCode || assetCode.length > 12) {
    throw new Error("Asset code must be 1–12 characters.");
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(assetIssuer)) {
    throw new Error("Issuer must be a valid Stellar public key (G…).");
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(trustlineAccount)) {
    throw new Error("Trustline account must be a valid Stellar public key (G…).");
  }

  const asset = new StellarSdk.Asset(assetCode.toUpperCase(), assetIssuer);
  const sourceAccount = await loadClassicSource(publicKey);
  const transaction = buildClassic(sourceAccount, [
      StellarSdk.Operation.revokeTrustlineSponsorship({
        account: trustlineAccount,
        asset,
      })
    ], { timeout: 180 });

  return signAndSubmit(transaction, publicKey);
}

/**
 * Set or clear one account data entry.
 */
export async function manageDataWithFreighter(publicKey, name, value = null) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  const normalizedName = validateDataName(name);
  const normalizedValue =
    value === null || value === undefined
      ? null
      : value instanceof Uint8Array
        ? Buffer.from(validateDataValue(value))
        : Buffer.from(validateDataValue(value), "utf8");
  const sourceAccount = await loadClassicSource(publicKey);
  const transaction = buildClassic(sourceAccount, [
      StellarSdk.Operation.manageData({
        name: normalizedName,
        value: normalizedValue,
      })
    ], { timeout: 180 });
  return signAndSubmit(transaction, publicKey);
}

export async function setAccountDataWithFreighter(publicKey, name, value) {
  return manageDataWithFreighter(publicKey, name, value);
}

export async function clearAccountDataWithFreighter(publicKey, name) {
  return manageDataWithFreighter(publicKey, name, null);
}

export const manageDataEntryWithFreighter = manageDataWithFreighter;

/**
 * Merge the connected account into a destination account.
 */
export async function mergeAccountWithFreighter(
  publicKey,
  destination,
  retypeDestination
) {
  validateAccountMerge(publicKey, destination, retypeDestination);
  const blockers = await getAccountMergeBlockers(publicKey);
  if (blockers.length) {
    throw new Error(
      `Account cannot be merged. Remove these blockers first: ${blockers.join("; ")}`
    );
  }
  const sourceAccount = await loadClassicSource(publicKey);
  const transaction = buildClassic(sourceAccount, [
      StellarSdk.Operation.accountMerge({ destination })
    ], { timeout: 180 });
  return signAndSubmit(transaction, publicKey);
}

export const mergeAccount = mergeAccountWithFreighter;
export const accountMergeWithFreighter = mergeAccountWithFreighter;

/**
 * Update an issuer's home domain and/or auth flags with `setOptions`, signed by
 * the connected account. Validation (including the immutable confirmation
 * gate) lives in `buildSetOptionsBody`, so an unsafe combination never reaches
 * Freighter.
 */
export async function setAccountOptionsWithFreighter(publicKey, options = {}) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }

  const body = buildSetOptionsBody(options);
  const sourceAccount = await loadClassicSource(publicKey);
  const transaction = buildClassic(sourceAccount, [
      StellarSdk.Operation.setOptions(body)
    ], { timeout: 180 });

  return signAndSubmit(transaction, publicKey);
}

/** Claw back part of a holder's balance for an asset the issuer controls. */
export async function clawbackWithFreighter(
  issuer,
  holder,
  assetCode,
  assetIssuer,
  amount
) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(holder)) {
    throw new Error("Holder must be a valid Stellar public key (G…).");
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(assetIssuer)) {
    throw new Error("Asset issuer must be a valid Stellar public key (G…).");
  }
  if (assetIssuer !== issuer) {
    throw new Error("Only the asset issuer can claw back a balance.");
  }

  const clawbackAmount = normalizeAmount(amount, "Clawback amount");
  const asset = resolvePaymentAsset({
    isNative: false,
    code: assetCode,
    issuer: assetIssuer,
  });

  const holderBalance = await getAccountAssetBalance(
    holder,
    asset.getCode(),
    assetIssuer
  );
  if (amountToStroops(clawbackAmount) > amountToStroops(holderBalance)) {
    throw new Error(
      `Clawback amount exceeds the holder's ${asset.getCode()} balance of ${holderBalance}.`
    );
  }

  const sourceAccount = await loadClassicSource(issuer);
  const transaction = buildClassic(sourceAccount, [
      StellarSdk.Operation.clawback({
        asset,
        amount: clawbackAmount,
        from: holder,
      })
    ], { timeout: 180 });

  return signAndSubmit(transaction, issuer);
}

/** Sponsor a trustline: the sponsor and the sponsored account both sign. */
export async function sponsorTrustlineWithFreighter({
  publicKey,
  sponsoredAccount,
  assetCode,
  assetIssuer,
  limit = "1000000",
} = {}) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(sponsoredAccount)) {
    throw new Error("Sponsored account must be a valid Stellar public key (G…).");
  }
  if (sponsoredAccount === publicKey) {
    throw new Error("You cannot sponsor a trustline for the connected account.");
  }

  const code = (assetCode || "").trim().toUpperCase();
  if (!code || code.length > 12) {
    throw new Error("Asset code must be 1–12 characters.");
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(assetIssuer)) {
    throw new Error("Issuer must be a valid Stellar public key (G…).");
  }

  const asset = new StellarSdk.Asset(code, assetIssuer);
  const sourceAccount = await loadClassicSource(publicKey);
  const transaction = buildClassic(sourceAccount, [
      StellarSdk.Operation.beginSponsoringFutureReserves({
        sponsoredId: sponsoredAccount,
      }),
      StellarSdk.Operation.changeTrust({
        asset,
        limit: limit.toString(),
        source: sponsoredAccount,
      }),
      StellarSdk.Operation.endSponsoringFutureReserves({ source: publicKey })
    ], { timeout: 180 });

  const sponsorSigned = await signWithFreighter(
    transaction.toXDR(),
    publicKey
  );
  if (!hasSignatureFrom(sponsorSigned, publicKey)) {
    throw new Error("Freighter did not return the sponsor signature.");
  }

  const fullySigned = await signWithFreighter(
    sponsorSigned.toXDR(),
    sponsoredAccount
  );
  if (!hasSignatureFrom(fullySigned, sponsoredAccount)) {
    throw new Error(
      "Both the sponsor and the sponsored account must sign the envelope."
    );
  }

  return submitSignedTransaction(fullySigned, {
    label: "sponsorAccount",
    sourceAccount: sponsoredAccount,
    accountId: publicKey,
  });
}

/**
 * Authorize or revoke one holder's trustline with `allowTrust`.
 *
 * The asset issuer is the source account of an allowTrust op, so the connected
 * account must match `assetIssuer`; otherwise we would be trying to control an
 * asset somebody else issued.
 */
export async function allowTrustWithFreighter(
  publicKey,
  { holder, assetCode, assetIssuer, authorize } = {}
) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  if (assetIssuer !== publicKey) {
    throw new Error("Only the issuer can authorize or revoke this asset.");
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(holder)) {
    throw new Error("Holder must be a valid Stellar public key (G…).");
  }

  const code = (assetCode || "").trim().toUpperCase();
  if (!code || code.length > MAX_ASSET_CODE_LENGTH) {
    throw new Error(`Asset code must be 1–${MAX_ASSET_CODE_LENGTH} characters.`);
  }

  const sourceAccount = await loadClassicSource(publicKey);
  const transaction = buildClassic(sourceAccount, [
      StellarSdk.Operation.allowTrust({
        trustor: holder,
        assetCode: code,
        authorize: Boolean(authorize),
      })
    ], { timeout: 180 });

  return signAndSubmit(transaction, publicKey);
}

/**
 * Update an issuer's home domain and/or auth flags with `setOptions`, signed by
 * the connected account. Validation (including the immutable confirmation
 * gate) lives in `buildSetOptionsBody`, so an unsafe combination never reaches
 * Freighter.
 */
async function dryRunPaymentTransaction(transaction) {
  if (typeof fetch !== "function") return;

  const network = getActiveNetwork();
  if (!network?.horizonUrl) return;

  try {
    const endpoint = new URL("transactions", `${network.horizonUrl}/`);
    endpoint.searchParams.set("dry_run", "true");

    const response = await fetch(endpoint.toString(), {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ tx: transaction.toXDR() }).toString(),
    });

    if ([404, 405, 501].includes(response.status)) return;

    let result = null;
    try {
      result = await response.json();
    } catch {
      result = null;
    }

    if (response.ok) return;

    const resultCodes = result?.extras?.result_codes;
    const transactionCode =
      resultCodes?.transaction || result?.transaction_result_code;
    const horizonRejected = !response.ok && ([400, 422].includes(response.status) || Boolean(
      resultCodes || result?.transaction_result_code
    ));
    const operationCodes = Array.isArray(resultCodes?.operations)
      ? resultCodes.operations.filter(Boolean).join(", ")
      : null;
    const unsuccessfulDryRun = Boolean(
      transactionCode &&
      transactionCode !== "tx_success" &&
      transactionCode !== "success"
    );

    if (!horizonRejected && !unsuccessfulDryRun) return;

    throw new Error(
      `Horizon rejected this payment${transactionCode ? ` (${transactionCode}${operationCodes ? `: ${operationCodes}` : ""})` : ""}.`
    );
  } catch (error) {
    if (error?.message?.startsWith("Horizon rejected this payment")) {
      throw error;
    }
    // The endpoint or parameter is not exposed; fee calculation + review still work.
  }
}

const COMMIT_REVEAL_ERRORS = Object.freeze({
  1: "The commitment hash must be exactly 32 bytes.",
  2: "This slot already has a commitment and cannot be reused.",
  3: "No commitment exists for this account and slot.",
  4: "HashMismatch: the salt and value do not match the stored commitment.",
  5: "AlreadyRevealed: this slot has already been revealed.",
  6: "NotCommitter: only the original committer can reveal this slot.",
});

function describeCommitRevealError(error) {
  // The shared decoder reads codes against the Kitewell table; this contract
  // has its own, so map the raw code here.
  const decodedCode =
    error?.decoded?.category === "contract" ? error.decoded.code : null;
  const message = error?.message || String(error ?? "");
  const code = decodedCode ?? message.match(/Error\(Contract,\s*#(\d+)\)/i)?.[1];
  if (code != null && COMMIT_REVEAL_ERRORS[code]) return COMMIT_REVEAL_ERRORS[code];
  return decodedCode != null ? `The contract failed with error code ${decodedCode}.` : message;
}

/** Read the connected account's status for one byte32 commit-reveal slot. */
export async function readByte32CommitRevealStatus(contractId, committer, id, context) {
  if (!StellarSdk.StrKey.isValidContract(contractId)) {
    throw new Error("Contract ID must be a valid Soroban contract strkey (C…).");
  }
  assertPublicKey(committer);
  if (!id || typeof id.toXDR !== "function") {
    throw new Error("A byte-string slot id is required.");
  }
  return withNetworkContext(context, async () => {
    const contract = new StellarSdk.Contract(contractId);
    const source = new StellarSdk.Account(ZERO_ADDRESS, "0");
    const read = async (method) => {
      const transaction = buildContractTx(
        contract,
        method,
        [StellarSdk.nativeToScVal(committer, { type: "address" }), id],
        source,
        30
      );
      const simulation = await sorobanRpc.simulateTransaction(transaction);
      if (simulation.error) {
        throw new Error(describeCommitRevealError(new Error(simulation.error)));
      }
      return simulation.result?.retval
        ? StellarSdk.scValToNative(simulation.result.retval)
        : null;
    };
    const exists = Boolean(await read("has_commitment"));
    const optionalRecord = exists ? await read("get_commitment") : null;
    const record = Array.isArray(optionalRecord)
      ? optionalRecord[0] ?? null
      : optionalRecord;
    return { exists, record };
  });
}

/** Sign and submit only the byte32 contract's commit or reveal method. */
export async function invokeByte32CommitReveal(
  publicKey,
  contractId,
  method,
  args,
  context
) {
  assertPublicKey(publicKey);
  if (!StellarSdk.StrKey.isValidContract(contractId)) {
    throw new Error("Contract ID must be a valid Soroban contract strkey (C…).");
  }
  const expectedLength = method === "commit" ? 3 : method === "reveal" ? 4 : 0;
  if (!expectedLength || !Array.isArray(args) || args.length !== expectedLength ||
      args.some((arg) => !arg || typeof arg.toXDR !== "function")) {
    throw new Error("Invalid byte32 commit-reveal call.");
  }
  return withNetworkContext(context, async () => {
    const contract = new StellarSdk.Contract(contractId);
    const sourceAccount = await sorobanRpc.getAccount(publicKey);
    const transaction = buildContractTx(contract, method, args, sourceAccount, 180);
    try {
      return await prepareSignSubmit(transaction, publicKey, "Commit-reveal");
    } catch (error) {
      throw new Error(describeCommitRevealError(error), { cause: error });
    }
  });
}

function eventContractId(event) {
  const id = event?.contractId;
  if (!id) return null;
  if (typeof id === "string") return id;
  if (typeof id.contractId === "function") return id.contractId();
  if (typeof id.toString === "function") return id.toString();
  return String(id);
}

function addressTopic(topic) {
  return (
    topic &&
    typeof topic.switch === "function" &&
    topic.switch().value === 18
  );
}

/**
 * Turn raw Soroban RPC contract events into the two Lab-facing shapes:
 * `register` (caller / name / isNew) and `paused` (new flag). Events from any
 * other contract are dropped, as are event types we do not display.
 */
function nativeOrValue(value) {
  if (value && typeof value === "object" && typeof value.switch === "function") {
    try {
      return StellarSdk.scValToNative(value);
    } catch {
      return value;
    }
  }
  return value;
}

export function mapKitewellEvents(rawEvents = [], contractId) {
  return (rawEvents || [])
    .filter((event) => !contractId || eventContractId(event) === contractId)
    .map((event) => {
      const topic = event.topic || [];
      const kind = topic[0] ? nativeOrValue(topic[0]) : null;
      const value = event.value ? nativeOrValue(event.value) : null;
      const common = {
        id: event.id ?? `${event.ledger ?? event.ledgerSeq ?? 0}-${kind}`,
        ledger: event.ledger ?? event.ledgerSeq ?? null,
        functionName: kind ?? null,
      };

      if (kind === "register") {
        const [name, isNew] = Array.isArray(value) ? value : [null, null];
        // Only treat as a register event when topic[1] is an address ScVal
        const topic1Raw = topic[1];
        const isAddressTopic =
          topic1Raw &&
          typeof topic1Raw.switch === "function" &&
          topic1Raw.switch().value === 18; // scvAddress
        const caller = isAddressTopic ? nativeOrValue(topic1Raw) : null;
        if (isAddressTopic && caller && StellarSdk.StrKey.isValidEd25519PublicKey(caller)) {
          return {
            ...common,
            type: "register",
            functionName: "register",
            caller,
            name: name ?? null,
            isNew: Boolean(isNew),
          };
        }
        // Non-address register topic: treat as unknown
        return {
          ...common,
          type: "unknown",
          functionName: null,
          topics: topic.map((t) => nativeOrValue(t) ?? null),
        };
      }
      if (kind === "paused") {
        return { ...common, type: "paused", functionName: "set_paused", paused: Boolean(value) };
      }
      if (kind === "moderate_remove" || kind === "lift_block") {
        const topic1Raw = topic[1];
        const address = addressTopic(topic1Raw) ? nativeOrValue(topic1Raw) : null;
        if (address && StellarSdk.StrKey.isValidEd25519PublicKey(address)) {
          return {
            ...common,
            type: kind,
            functionName: kind,
            address,
            caller: address,
            reason: Number(value),
          };
        }
        return {
          ...common,
          type: "unknown",
          functionName: null,
          topics: topic.map((t) => nativeOrValue(t) ?? null),
        };
      }
      // Unknown event type: keep with raw topics
      return {
        ...common,
        type: "unknown",
        functionName: null,
        topics: topic.map((t) => nativeOrValue(t) ?? null),
      };
    });
}

/**
 * Fetch a page of events for the configured contract. With no cursor the tail
 * starts at `startLedger` (the ledger open at tab-open time), so the full
 * history is never downloaded.
 *
 * A replay read passes its own `startLedger` and is validated against the
 * latest ledger: a start ledger in the future is refused rather than silently
 * returning nothing. One read returns at most `MAX_KITEWELL_EVENTS` events.
 */
export async function readKitewellEvents(contractId, options = {}) {
  if (!StellarSdk.StrKey.isValidContract(contractId)) {
    throw new Error(
      "Contract ID must be a valid Soroban contract strkey (C…)."
    );
  }

  const { cursor, startLedger, limit = 100 } = options;
  const pageLimit = Number(limit);
  if (
    !Number.isSafeInteger(pageLimit) ||
    pageLimit < 1 ||
    pageLimit > MAX_KITEWELL_EVENTS
  ) {
    throw new Error(
      `Event limit must be between 1 and ${MAX_KITEWELL_EVENTS}.`
    );
  }

  const request = {
    limit: pageLimit,
    filters: [{ type: "contract", contractIds: [contractId] }],
  };
  if (cursor) request.cursor = cursor;
  else {
    // The latest ledger is needed both to reject a future start and to begin
    // the live tail at the ledger that is open when the tab opens.
    const latest = await sorobanRpc.getLatestLedger();
    const latestSequence = latest?.sequence ?? 0;

    if (startLedger !== undefined && startLedger !== null) {
      const requestedLedger = Number(startLedger);
      if (!Number.isSafeInteger(requestedLedger) || requestedLedger <= 0) {
        throw new Error("Start ledger must be a positive ledger number.");
      }
      if (requestedLedger > latestSequence) {
        throw new Error(
          `Start ledger ${requestedLedger} is ahead of the latest ledger (${latestSequence}).`
        );
      }
      request.startLedger = requestedLedger;
    } else {
      request.startLedger = latestSequence;
    }
  }

  const response = await sorobanRpc.getEvents(request);

  return {
    events: mapKitewellEvents(response.events || [], contractId),
    cursor: response.cursor ?? null,
    latestLedger: response.latestLedger ?? null,
  };
}


function hexToBytes(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/**
 * Read the TTL for a contract instance and its Wasm code from the ledger.
 *
 * @param {string} contractId Contract address (C…)
 * @returns {Promise<{ instanceTTL: number|null, codeTTL: number|null, wasmHash: string|null, currentLedger: number }>}
 */
export async function readContractTTL(contractId) {
  if (!StellarSdk.StrKey.isValidContract(contractId)) {
    throw new Error("Contract ID must be a valid Soroban contract strkey (C…).");
  }

  const contractKey = StellarSdk.xdr.LedgerKey.contractData(
    new StellarSdk.xdr.LedgerKeyContractData({
      contract: StellarSdk.Address.fromString(contractId).toScAddress(),
      key: StellarSdk.xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: StellarSdk.xdr.ContractDataDurability.persistent(),
    })
  );

  const ledgerResponse = await sorobanRpc.getLatestLedger();
  const currentLedger = ledgerResponse.sequence;

  let instanceTTL = null;
  let codeTTL = null;
  let wasmHash = null;

  try {
    const entryResponse = await sorobanRpc.getLedgerEntries(contractKey);
    if (entryResponse.entries && entryResponse.entries.length > 0) {
      const entry = entryResponse.entries[0];
      instanceTTL = entry.liveUntilLedgerSeq || null;

      // Extract wasm hash from the contract instance
      if (entry.val) {
        const ledgerEntryData = StellarSdk.xdr.LedgerEntryData.fromXDR(entry.val, "base64");
        if (ledgerEntryData.switch() === StellarSdk.xdr.LedgerEntryType.contractData()) {
          const contractData = ledgerEntryData.contractData();
          const val = contractData.val();
          if (val.switch() === StellarSdk.xdr.ScValType.scvContractInstance()) {
            const instance = val.instance();
            const executable = instance.executable();
            if (executable.switch() === StellarSdk.xdr.ContractExecutableType.contractExecutableWasm()) {
              wasmHash = executable.wasmHash().toString("hex");

              // Now get the code TTL using the wasm hash
              const codeKey = StellarSdk.xdr.LedgerKey.contractCode(
                new StellarSdk.xdr.LedgerKeyContractCode({
                  hash: executable.wasmHash(),
                })
              );

              const codeResponse = await sorobanRpc.getLedgerEntries(codeKey);
              if (codeResponse.entries && codeResponse.entries.length > 0) {
                codeTTL = codeResponse.entries[0].liveUntilLedgerSeq || null;
              }
            }
          }
        }
      }
    }
  } catch (err) {
    console.error("Error reading TTL:", err);
  }

  return { instanceTTL, codeTTL, wasmHash, currentLedger };
}

/**
 * Read the live-until ledger for a contract instance and compare it with the
 * latest ledger so the UI can show how many ledgers remain.
 */
export async function readContractInstanceTtl(contractId) {
  if (!StellarSdk.StrKey.isValidContract(contractId)) {
    throw new Error("Contract ID must be a valid Soroban contract strkey (C…).");
  }

  const contract = new StellarSdk.Contract(contractId);
  const response = await sorobanRpc.getLedgerEntries(contract.getFootprint());
  const latestLedger = response.latestLedger ?? 0;
  const liveUntilLedgerSeq = response.entries?.[0]?.liveUntilLedgerSeq ?? null;

  return {
    latestLedger,
    liveUntilLedgerSeq,
    ledgersRemaining: liveUntilLedgerSeq
      ? Math.max(0, liveUntilLedgerSeq - latestLedger)
      : 0,
  };
}

/** Extend a contract instance's TTL with a Freighter-signed Soroban tx. */
export async function extendContractTtlWithFreighter(
  publicKey,
  contractId,
  extendTo,
  options = {}
) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  if (!StellarSdk.StrKey.isValidContract(contractId)) {
    throw new Error("Contract ID must be a valid Soroban contract strkey (C…).");
  }

  const target = Number(extendTo);
  if (!Number.isSafeInteger(target) || target <= 0) {
    throw new Error("Extend to a valid positive ledger number.");
  }

  const currentDeadline =
    options.currentDeadline ??
    (await readContractInstanceTtl(contractId)).liveUntilLedgerSeq ??
    0;
  if (target <= currentDeadline) {
    throw new Error(
      `New deadline must be later than the current one (${currentDeadline}).`
    );
  }

  const contract = new StellarSdk.Contract(contractId);
  const sourceAccount = await sorobanRpc.getAccount(publicKey);
  const latestLedger =
    options.latestLedger ??
    (await sorobanRpc.getLatestLedger()).sequence ??
    0;
  const sorobanData = new StellarSdk.SorobanDataBuilder()
    .setFootprint([contract.getFootprint()], [])
    .setResourceFee("100")
    .build();

  // extendTo is relative to the latest ledger, not an absolute sequence.
  const extendBy = target - latestLedger;
  if (extendBy <= 0) {
    throw new Error(
      `New deadline (${target}) must be later than the latest ledger (${latestLedger}).`
    );
  }

  const transaction = new StellarSdk.TransactionBuilder(sourceAccount, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: currentPassphrase(),
    sorobanData,
  })
    .addOperation(StellarSdk.Operation.extendFootprintTtl({ extendTo: extendBy }))
    .setTimeout(180)
    .build();

  const prepared = await prepareSorobanTransaction(
    (tx) => sorobanRpc.prepareTransaction(tx),
    transaction
  );
  const signedTx = await signWithFreighter(prepared.toXDR(), publicKey);
  rememberSubmission(signedTx, { label: "extendTtl", sourceAccount: publicKey });
  const sendResult = await sorobanRpc.sendTransaction(signedTx);

  if (sendResult.status === "ERROR") {
    throw new Error(
      `TTL extension rejected by the network. Tx hash: ${sendResult.hash}`
    );
  }

  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    const status = await sorobanRpc.getTransaction(sendResult.hash);
    if (status.status === "SUCCESS") {
      return {
        hash: sendResult.hash,
        liveUntilLedgerSeq: target,
        confirmed: true,
      };
    }
    if (status.status === "FAILED") {
      throw sorobanConfirmError("TTL extension", sendResult.hash, status);
    }
    await sleep(POLL_INTERVAL_MS);
  }

  return {
    hash: sendResult.hash,
    liveUntilLedgerSeq: target,
    confirmed: false,
  };
}

export async function preparePaymentWithFreighter(
  publicKey,
  destination,
  amount,
  asset = null,
  memoType = "text",
  memo = ""
) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(destination)) {
    throw new Error("Destination must be a valid Stellar public key (G…).");
  }

  const transactionMemo = createMemo(memoType, memo);
  const paymentAsset = resolvePaymentAsset(asset);
  const server = getServer();
  const sourceAccount = await loadClassicAccount(
    publicKey,
    (id) => server.loadAccount(id),
    { networkId: contextFor().id }
  );
  const transaction = buildClassic(
    sourceAccount,
    [
      StellarSdk.Operation.payment({
        destination,
        asset: paymentAsset,
        amount: amount.toString(),
      }),
    ],
    { memo: transactionMemo }
  );

  await dryRunPaymentTransaction(transaction);

  return {
    transaction,
    summary: {
      destination,
      amount: amount.toString(),
      asset: paymentAsset.isNative()
        ? "XLM (native)"
        : `${paymentAsset.getCode()} · ${paymentAsset.getIssuer()}`,
      memo:
        memoType === "text" && memo
          ? `Text: ${memo}`
          : memoType === "id" && memo
            ? `ID: ${memo}`
            : memoType === "hash" && memo
              ? `Hash: ${memo}`
              : "None",
      fee: String(
        Number(transaction.fee) / Math.max(1, transaction.operations.length)
      ),
    },
  };
}

/**
 * Build the one transaction that creates a sponsored account:
 * `beginSponsoringFutureReserves(newAccount)`, `createAccount(newAccount, 0)`,
 * then `endSponsoringFutureReserves()`.
 *
 * The starting balance is deliberately `0`: the sponsor pays the base reserve,
 * so the new key does not need any XLM of its own. Building only prepares the
 * envelope — it never signs and never submits.
 *
 * @param {{ sponsor: string, newAccount: string, sequence?: string, timeout?: number }} args
 * @returns {StellarSdk.Transaction}
 */
export function buildSponsoredAccountCreationEnvelope({
  sponsor,
  newAccount,
  sequence = "0",
  timeout = 180,
} = {}) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(sponsor)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(newAccount)) {
    throw new Error("New account must be a valid Stellar public key (G…).");
  }
  if (sponsor === newAccount) {
    throw new Error("Sponsoring the connected account itself is not allowed.");
  }

  const sourceAccount = new StellarSdk.Account(sponsor, sequence);

  return buildClassic(sourceAccount, [
      StellarSdk.Operation.beginSponsoringFutureReserves({
        sponsoredId: newAccount,
      }),
      StellarSdk.Operation.createAccount({
        destination: newAccount,
        startingBalance: "0",
      }),
      StellarSdk.Operation.endSponsoringFutureReserves()
    ], { timeout: timeout });
}

/** True when `publicKey` already signed `transaction`. */
function hasSignatureFrom(transaction, publicKey) {
  const hint = StellarSdk.Keypair.fromPublicKey(publicKey)
    .signatureHint()
    .toString("hex");
  return (transaction.signatures || []).some((signature) =>
    signature.hint().toString("hex") === hint
  );
}

/**
 * Build the unsigned sponsorship envelope for the new account's owner to
 * co-sign. Nothing is signed or submitted here.
 *
 * @returns {Promise<{ xdr: string, hash: string, newAccount: string }>}
 */
export async function createSponsoredAccountDraft(publicKey, newAccount) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }

  const sourceAccount = await getServer().loadAccount(publicKey);
  const transaction = buildSponsoredAccountCreationEnvelope({
    sponsor: publicKey,
    newAccount,
    sequence: sourceAccount.sequenceNumber(),
  });

  return {
    xdr: transaction.toXDR(),
    hash: transaction.hash().toString("hex"),
    newAccount,
  };
}

/**
 * Sponsor the reserve for a brand new account and submit once both signatures
 * are present: the sponsor's (from Freighter) and the new account's (collected
 * as a co-signed envelope XDR).
 *
 * A missing second signature is refused before anything is signed or sent, and
 * the co-signed envelope must match this exact sponsorship transaction.
 *
 * @returns {Promise<{ hash: string, newAccount: string, sponsor: string, confirmed: boolean }>}
 */
export async function sponsorAccountCreationWithFreighter(
  publicKey,
  newAccount,
  coSignedXdr
) {
  // Validation only: passing a placeholder sequence keeps this call offline.
  buildSponsoredAccountCreationEnvelope({
    sponsor: publicKey,
    newAccount,
    sequence: "0",
  });

  if (!coSignedXdr) {
    throw new Error(
      "The new account must co-sign this transaction before it is submitted."
    );
  }

  const sourceAccount = await getServer().loadAccount(publicKey);
  const expected = buildSponsoredAccountCreationEnvelope({
    sponsor: publicKey,
    newAccount,
    sequence: sourceAccount.sequenceNumber(),
  });

  const coSigned = StellarSdk.TransactionBuilder.fromXDR(
    coSignedXdr,
    currentPassphrase()
  );

  if (coSigned.hash().toString("hex") !== expected.hash().toString("hex")) {
    throw new Error(
      "The co-signed envelope does not match this sponsorship transaction."
    );
  }
  if (!hasSignatureFrom(coSigned, newAccount)) {
    throw new Error(
      "The co-signed envelope is missing the new account's signature."
    );
  }

  const signed = await signWithFreighter(coSignedXdr, publicKey);
  const result = await submitSignedTransaction(signed, {
    label: "sponsorAccount",
    sourceAccount: publicKey,
    bypassCoordinator: true,
  });

  return {
    hash: result.hash,
    newAccount,
    sponsor: publicKey,
    confirmed: result.successful !== false,
  };
}

/**
 * Extend the code TTL of a Soroban contract's Wasm, separate from the instance.
 *
 * @param {string} publicKey Source account
 * @param {string} wasmHash Hex-encoded Wasm hash
 * @param {number} extendTo New TTL ledger deadline
 * @param {number} currentLedger Latest ledger sequence
 * @returns {Promise<{ hash: string, deadline: number }>}
 */
export async function extendCodeTTL(publicKey, wasmHash, extendTo, currentLedger) {
  if (!wasmHash || !/^[0-9a-fA-F]{64}$/.test(wasmHash)) {
    throw new Error("Wasm hash must be exactly 64 hexadecimal characters.");
  }

  if (extendTo <= currentLedger) {
    throw new Error("TTL deadline must be in the future.");
  }

  const sourceAccount = await sorobanRpc.getAccount(publicKey);
  const codeKey = StellarSdk.xdr.LedgerKey.contractCode(
    new StellarSdk.xdr.LedgerKeyContractCode({
      hash: hexToBytes(wasmHash),
    })
  );

  const sorobanData = new StellarSdk.SorobanDataBuilder().setReadOnly([codeKey]).build();

  const transaction = new StellarSdk.TransactionBuilder(sourceAccount, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: currentPassphrase(),
  })
    .setSorobanData(sorobanData)
    .addOperation(
      StellarSdk.Operation.extendFootprintTtl({
        extendTo: extendTo - currentLedger,
      })
    )
    .setTimeout(180)
    .build();

  const prepared = await prepareSorobanTransaction(
    (tx) => sorobanRpc.prepareTransaction(tx),
    transaction
  );
  const signedTx = await signWithFreighter(prepared.toXDR(), publicKey);
  rememberSubmission(signedTx, { label: "extendCodeTtl", sourceAccount: publicKey });
  const result = await sorobanRpc.sendTransaction(signedTx);

  if (result.status === "ERROR") {
    throw new Error("Code TTL extension rejected by the network.");
  }

  return { hash: result.hash, deadline: extendTo };
}

export {
  inspectMultisigEnvelope,
  mergeEnvelopeSignatures,
  addSignatureToEnvelopeWithFreighter,
  submitMultisigEnvelope,
} from "./multisigEnvelope";

export async function confirmPaymentWithFreighter(prepared, publicKey) {
  if (!prepared?.transaction) {
    throw new Error("Confirm a prepared payment transaction first.");
  }
  if (!publicKey) {
    throw new Error("A connected Stellar account is required.");
  }
  const signedTx = await signWithFreighter(
    prepared.transaction.toXDR(),
    publicKey
  );
  return submitSignedTransaction(signedTx, { label: "payment", sourceAccount: publicKey });
}

/** Resubmit a stored signed envelope after the user asks for it. */
export async function resubmitStoredEnvelope(envelopeXdr) {
  const transaction = StellarSdk.TransactionBuilder.fromXDR(
    envelopeXdr,
    currentPassphrase()
  );
  const operations = transaction.innerTransaction?.operations || transaction.operations || [];
  const soroban = operations.some(
    (operation) =>
      operation.type === "invokeHostFunction" ||
      operation.type === "extendFootprintTtl" ||
      operation.type === "restoreFootprint"
  );
  if (soroban) {
    rememberSubmission(transaction, { label: "resubmit" });
    return sorobanRpc.sendTransaction(transaction);
  }
  return submitSignedTransaction(transaction, { label: "resubmit" });
}

export function computeWasmHash(wasmBytes) {
  const bytes = normalizeWasmBytes(wasmBytes);
  const hashBytes = StellarSdk.hash(Buffer.from(bytes));
  return Buffer.from(hashBytes).toString("hex");
}

export function compareWasmHashes(localHash, onChainHash) {
  if (!onChainHash) {
    return {
      match: false,
      message: "There is no on-chain hash.",
      hasOnChainHash: false,
    };
  }
  if (!localHash) {
    return {
      match: false,
      message: "No local wasm hash available.",
      hasOnChainHash: true,
    };
  }
  const match = localHash.toLowerCase() === onChainHash.toLowerCase();
  return {
    match,
    hasOnChainHash: true,
    message: match
      ? "The installed code is this lab's wasm."
      : "The installed code differs from this lab's wasm.",
  };
}

export async function readPausedState(contractId) {
  if (!StellarSdk.StrKey.isValidContract(contractId)) {
    throw new Error(
      "Contract ID must be a valid Soroban contract strkey (C…)."
    );
  }
  const contract = new StellarSdk.Contract(contractId);
  const source = new StellarSdk.Account(ZERO_ADDRESS, "0");
  const tx = buildContractTx(contract, "paused", [], source, 30);
  try {
    const sim = await sorobanRpc.simulateTransaction(tx);
    if (sim.error) {
      if (sim.error.includes("MissingValue")) {
        return false;
      }
      throw sorobanSimulateError(sim, { contractId, functionName: "paused" });
    }
    return sim.result?.retval ? Boolean(StellarSdk.scValToNative(sim.result.retval)) : false;
  } catch (err) {
    const raw = `${err?.message || ""} ${err?.cause?.message || ""}`;
    if (raw.includes("MissingValue")) {
      return false;
    }
    throw err;
  }
}

export function filterEventsByBuilder(events = [], builderAddress) {
  if (!builderAddress || !builderAddress.trim()) {
    return { events: events || [], active: false, filteredOutNonBuilder: false };
  }
  const trimmed = builderAddress.trim();
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(trimmed)) {
    throw new Error("Invalid builder address.");
  }
  const matching = (events || []).filter((e) => {
    const addr = e.caller || e.builder;
    return addr === trimmed;
  });
  return {
    events: matching,
    active: true,
    filteredOutNonBuilder: true,
  };
}
