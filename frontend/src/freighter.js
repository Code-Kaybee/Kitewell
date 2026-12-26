import { isBuilderAddress } from "./builderLookup";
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
  applyFeeMargins,
  assertFeeCeiling,
  buildMarginedSimulation,
  DEFAULT_NETWORK_LIMITS,
  hasMaterialFeeChange,
  isInsufficientResourceError,
  isReadOnlyCall,
  isSimulationStale,
  parseSimulationAuthorizationAddresses,
  parseSimulationFees,
  parseTransactionResultFee,
} from "./simulationFees";
import { pageBuilderAddresses } from "./builderDirectory";
import {
  accountsCreatedInTransaction,
  deriveSigningRequirements,
  describeShortfall,
  evaluateSigningRequirements,
  requiredAccountIds,
} from "./signingRequirements";
import {
  getFeeControls,
  resolveSorobanInclusionFee,
} from "./feeSetting";
import { createKitewellClient, describeContractError } from "./kitewellClient";
import { normalizePendingAction } from "./pendingActionRow";
import { requestSponsoredFeeBump, fetchRegistryViaApi, submitTransactionViaBackend } from "./api";
import { isBackendSubmitEnabled } from "./submitModeSetting";
import { capabilities } from "./capabilities";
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
import { readWasmContractMeta } from "./contractMeta.js";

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
  DEFAULT_BASE_RESERVE_STROOPS,
  assertSponsorOnboardingBalance,
  formatStroops,
  minimumBalanceInStroops,
  onboardingReserveSummary,
  parseXlmToStroops,
  remainsAboveMinimum,
} from "./accountReserve";
import { buildEscrowClaimants, deriveBalanceIds } from "./escrowFlow";
import {
  MAX_CLAIMANTS,
  predicatePresets,
  predicateToXdr,
  validatePredicate,
} from "./claimPredicate";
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

import {
  assertMemoRequirement,
  checkMemoRequired,
  clearMemoRequiredCache,
  hasTransactionMemo,
  MemoRequiredError,
} from "./memoRequired";

export {
  checkMemoRequired,
  clearMemoRequiredCache,
  hasTransactionMemo,
  MemoRequiredError,
};

/**
 * Account records loaded in the last few seconds, by Horizon URL and id, so
 * the signing check reuses the record a flow just loaded instead of asking
 * Horizon a second time.
 */
const RECENT_ACCOUNT_TTL_MS = 15_000;
const recentAccounts = new Map();

function pruneRecentAccounts(now = Date.now()) {
  for (const [key, hit] of recentAccounts) {
    if (now - hit.at > RECENT_ACCOUNT_TTL_MS) recentAccounts.delete(key);
  }
}

function rememberAccount(horizonUrl, id, record) {
  pruneRecentAccounts();
  recentAccounts.set(`${horizonUrl}|${id}`, { record, at: Date.now() });
}

function recentAccount(horizonUrl, id) {
  const key = `${horizonUrl}|${id}`;
  const hit = recentAccounts.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > RECENT_ACCOUNT_TTL_MS) {
    recentAccounts.delete(key);
    return null;
  }
  return hit.record;
}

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
  const server = getHorizonServerFor(ctx);
  const horizonUrl = ctx.horizonUrl;
  // Remember loaded accounts so the signing check can reuse them.
  return new Proxy(server, {
    get(target, prop, receiver) {
      if (prop === "loadAccount") {
        return async (id, ...rest) => {
          const record = await target.loadAccount(id, ...rest);
          rememberAccount(horizonUrl, id, record);
          return record;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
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

export function buildContractTx(
  contract,
  method,
  args,
  sourceAccount,
  timeout = 60,
  options = {}
) {
  const fee =
    options.fee ??
    resolveSorobanInclusionFee(options.feeOverride, StellarSdk.BASE_FEE);
  return new StellarSdk.TransactionBuilder(sourceAccount, {
    fee,
    networkPassphrase: options.passphrase ?? currentPassphrase(),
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

/** Build a contract invoke again from a fresh account sequence. */
function contractCallBuilder(contract, method, args, publicKey, timeout = 60, options = {}) {
  return async () => {
    const sourceAccount = await sorobanRpc.getAccount(publicKey);
    return buildContractTx(contract, method, args, sourceAccount, timeout, options);
  };
}

/** Normalize a runner result for the per-call return shapes. */
function confirmedSubmission(submitted, extra = {}) {
  const result = {
    hash: submitted.hash,
    confirmed: Boolean(submitted.status),
    ...extra,
  };
  if (submitted.chargedFee !== undefined) result.chargedFee = submitted.chargedFee;
  if (submitted.refund !== undefined) result.refund = submitted.refund;
  if (submitted.fee !== undefined) result.fee = submitted.fee;
  if (submitted.retried) result.retried = true;
  return result;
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

/** Read Soroban network limits from RPC when available, else protocol defaults. */
async function readRpcNetworkLimits() {
  const limits = { ...DEFAULT_NETWORK_LIMITS };
  try {
    const server = getActiveRpcServer();
    const getNetwork = server?.getNetwork;
    if (typeof getNetwork !== "function") return limits;
    const info = await getNetwork.call(server);
    const source = info?.limits || info || {};
    for (const field of [
      "maxInstructions",
      "maxReadBytes",
      "maxWriteBytes",
      "maxFootprintEntries",
      "maxResourceFee",
    ]) {
      const value = source[field] ?? source[field.replace(/^max/, "max_")];
      const number = Number(value);
      if (Number.isFinite(number) && number > 0) limits[field] = number;
    }
  } catch {
    // Use protocol defaults when the RPC does not expose limits.
  }
  return limits;
}

function simulationResultFields(margined, simulation) {
  if (!margined || margined.error) return {};
  const hasResources = Boolean(
    simulation?.transactionData ||
      simulation?.transaction_data ||
      margined.instructions !== null ||
      margined.readBytes !== null ||
      margined.writeBytes !== null ||
      margined.footprintEntries !== null ||
      margined.restorePreamble ||
      margined.refundableFee !== null
  );
  if (!hasResources) return {};
  return {
    instructions: margined.instructions,
    readBytes: margined.readBytes,
    writeBytes: margined.writeBytes,
    footprintEntries: margined.footprintEntries,
    readOnlyEntries: margined.readOnlyEntries,
    writeEntries: margined.writeEntries,
    refundableFee: margined.refundableFee,
    restorePreamble: margined.restorePreamble,
    readOnly: margined.readOnly ?? isReadOnlyCall(simulation),
    baseResourceFee: margined.baseResourceFee,
    marginedResourceFee: margined.resourceFee,
    marginedInstructions: margined.instructions,
    marginedTotalFee: margined.totalFee,
    capped: margined.capped,
    margins: margined.margins,
  };
}

function feeResultFields(status) {
  const { chargedFee, refund } = parseTransactionResultFee(status);
  const fields = {};
  if (chargedFee !== null) fields.chargedFee = chargedFee;
  if (refund !== null) fields.refund = refund;
  if (chargedFee !== null || refund !== null) {
    fields.fee = { chargedFee, refund };
  }
  return fields;
}

/**
 * Simulate a Soroban transaction and apply the configured safety margins.
 * Read-only calls return the full breakdown with `readOnly: true`.
 */
export async function simulateSorobanContract(transaction, options = {}) {
  if (typeof sorobanRpc.simulateTransaction !== "function") return null;
  const simulation = await sorobanRpc.simulateTransaction(transaction);
  if (simulation === undefined || simulation === null) return null;
  if (simulation.error) {
    if (isInsufficientResourceError(simulation.error)) {
      const error = new Error(String(simulation.error));
      error.code = "INSUFFICIENT_RESOURCES";
      error.simulation = simulation;
      throw error;
    }
    // Let prepareTransaction surface contract errors consistently; some RPC
    // mocks only stub prepareTransaction.
    if (options.throwOnSimulationError) {
      const error = new Error(describeContractError(simulation.error));
      error.simulation = simulation;
      throw error;
    }
    return null;
  }
  const controls = { ...getFeeControls(), ...(options.controls || {}) };
  const limits = options.networkLimits || (await readRpcNetworkLimits());
  const margined = applyFeeMargins(simulation, {
    inclusionFee: options.inclusionFee ?? transaction.fee,
    instructionMarginPercent:
      options.instructionMarginPercent ?? controls.instructionMarginPercent,
    resourceMarginPercent:
      options.resourceMarginPercent ?? controls.resourceMarginPercent,
    networkLimits: limits,
    readOnly: options.readOnly,
    transaction,
  });
  if (margined.error) {
    if (isInsufficientResourceError(margined.error)) {
      const error = new Error(String(margined.error));
      error.code = "INSUFFICIENT_RESOURCES";
      throw error;
    }
    return null;
  }
  return {
    simulation,
    margined,
    limits,
    formKey: options.formKey ?? null,
    ledger:
      simulation.latestLedger ??
      simulation.ledger ??
      simulation.ledgerSequence ??
      simulation.ledger_sequence ??
      null,
  };
}

function transactionSequence(transaction) {
  try {
    return String(transaction.sequenceNumber());
  } catch {
    return transaction.sequence != null ? String(transaction.sequence) : null;
  }
}

function consumedSequenceError(sequence) {
  const error = new Error(
    `Transaction sequence ${sequence} was already consumed. Build a fresh transaction with a new account sequence before retrying.`
  );
  error.code = "SEQUENCE_REUSED";
  return error;
}

async function rebuildSorobanTransaction(transaction, publicKey, options = {}) {
  const rebuild =
    options.rebuild ??
    options.buildTransaction ??
    options.rebuildTransaction ??
    null;
  if (typeof rebuild === "function") {
    return rebuild(publicKey);
  }
  if (typeof sorobanRpc.getAccount !== "function") {
    throw new Error("Cannot refresh the account sequence before retrying.");
  }
  const freshAccount = await sorobanRpc.getAccount(publicKey);
  const builder = new StellarSdk.TransactionBuilder(freshAccount, {
    fee: options.inclusionFee ?? transaction.fee,
    networkPassphrase: currentPassphrase(),
  });
  for (const operation of transaction.tx.operations()) {
    builder.addOperation(operation);
  }
  if (transaction.memo && transaction.memo.type !== "none") {
    builder.addMemo(transaction.memo);
  }
  try {
    const ext = transaction.toEnvelope().v1().tx().ext();
    const data = typeof ext?.value === "function" ? ext.value() : null;
    if (data && typeof data.resources === "function") {
      builder.setSorobanData(new StellarSdk.SorobanDataBuilder(data).build());
    }
  } catch {
    /* no Soroban extension on this transaction */
  }
  const bounds = transaction.timeBounds;
  if (bounds && Number(bounds.maxTime) > 0) {
    builder.setTimebounds(Number(bounds.minTime) || 0, Number(bounds.maxTime));
  } else {
    builder.setTimeout(options.timeout ?? 180);
  }
  return builder.build();
}

/**
 * Shared Soroban runner: simulate with margins, enforce the fee ceiling,
 * re-simulate on stale ledgers or changed inputs, ask for re-confirmation on a
 * material fee change, retry once on insufficient resources with a higher
 * margin and a fresh account sequence, assemble, sign, submit, and poll.
 * Returns the charged fee and refund when reported.
 */
export async function runSorobanTransaction(
  transaction,
  publicKey,
  label,
  options = {}
) {
  const controls = { ...getFeeControls(), ...(options.controls || {}) };
  const maxFee = options.maxFee ?? controls.maxFee;
  const maxLedgerDrift = options.maxLedgerDrift ?? 5;
  const providedState =
    options.simulation &&
    (options.simulation.simulation || options.simulation.margined)
      ? options.simulation
      : options.simulation
        ? { simulation: options.simulation, margined: options.margined }
        : null;
  let simulationState = providedState
    ? {
        simulation: providedState.simulation,
        margined: providedState.margined,
        limits: providedState.limits ?? options.networkLimits,
        formKey:
          providedState.formKey ?? options.formKey ?? options.simulationKey ?? null,
        ledger:
          providedState.ledger ??
          providedState.simulation?.latestLedger ??
          providedState.simulation?.ledger ??
          options.simulationLedger ??
          null,
      }
    : null;
  let previousMargined =
    options.previousSimulation?.margined ??
    options.previousSimulation ??
    simulationState?.margined ??
    null;
  let currentTransaction = transaction;
  let marginBoost = 0;
  let retried = false;
  let lastFailure = null;
  const consumedSequences = new Set();

  const currentLedger = async () => {
    if (options.latestLedger !== undefined) return options.latestLedger;
    try {
      const server = getActiveRpcServer();
      if (typeof server?.getLatestLedger === "function") {
        const ledger = await server.getLatestLedger();
        return ledger?.sequence ?? null;
      }
    } catch {
      /* staleness check is best-effort */
    }
    return null;
  };

  const mustResimulate = async () => {
    if (!simulationState || !simulationState.simulation) return true;
    if (options.formKey && simulationState.formKey !== options.formKey) return true;
    const latest = await currentLedger();
    return isSimulationStale(simulationState.simulation, latest, maxLedgerDrift);
  };

  const isConsumed = (sequence) => {
    if (!sequence) return false;
    const next = BigInt(sequence);
    for (const used of consumedSequences) {
      if (next <= BigInt(used)) return true;
    }
    return false;
  };

  const retryWithFreshSequence = async () => {
    retried = true;
    marginBoost = Math.max(50, marginBoost + 50);
    simulationState = null;
    currentTransaction = await rebuildSorobanTransaction(
      currentTransaction,
      publicKey,
      options
    );
  };

  attempts: for (let attempt = 0; attempt < 2; attempt += 1) {
    const instructionMarginPercent = Math.min(
      100,
      (options.instructionMarginPercent ?? controls.instructionMarginPercent) +
        marginBoost
    );
    const resourceMarginPercent = Math.min(
      100,
      (options.resourceMarginPercent ?? controls.resourceMarginPercent) +
        marginBoost
    );

    let state = null;
    try {
      if (
        attempt > 0 ||
        !simulationState ||
        !simulationState.margined ||
        (await mustResimulate())
      ) {
        const fresh = await simulateSorobanContract(currentTransaction, {
          ...options,
          controls,
          formKey: options.formKey,
          instructionMarginPercent,
          resourceMarginPercent,
        });
        if (fresh) {
          if (
            attempt === 0 &&
            previousMargined &&
            hasMaterialFeeChange(
              previousMargined,
              fresh.margined,
              options.materialChangeOptions
            ) &&
            !options.confirmMaterialChange
          ) {
            let confirmed = false;
            if (typeof options.confirmFeeChange === "function") {
              confirmed = await options.confirmFeeChange(
                previousMargined,
                fresh.margined
              );
            }
            if (!confirmed) {
              const error = new Error(
                `The simulated fee changed materially (${previousMargined.totalFee} to ${fresh.margined.totalFee} stroops). Confirm the new fee before signing.`
              );
              error.code = "FEE_CHANGED";
              error.previousFee = previousMargined;
              error.newFee = fresh.margined;
              throw error;
            }
          }
          state = fresh;
          simulationState = fresh;
          previousMargined = fresh.margined;
        }
      } else {
        state = simulationState;
      }
    } catch (error) {
      if (
        error?.code === "FEE_CHANGED" ||
        error?.code === "FEE_CEILING" ||
        error?.code === "SEQUENCE_REUSED"
      ) {
        throw error;
      }
      if (attempt === 0 && isInsufficientResourceError(error)) {
        lastFailure = error;
        await retryWithFreshSequence();
        continue attempts;
      }
      throw error;
    }

    let prepared = null;
    try {
      if (state?.simulation && state.margined && !state.margined.error) {
        try {
          prepared = StellarSdk.rpc
            .assembleTransaction(
              currentTransaction,
              buildMarginedSimulation(state.simulation, state.margined)
            )
            .build();
        } catch {
          prepared = null;
        }
      }
      if (!prepared) {
        if (
          state?.margined &&
          state.margined.totalFee !== null &&
          state.margined.totalFee !== undefined
        ) {
          assertFeeCeiling(state.margined.totalFee, maxFee);
        }
        prepared = await prepareSorobanTransaction(
          (tx) => sorobanRpc.prepareTransaction(tx),
          currentTransaction
        );
      }
    } catch (error) {
      if (
        error?.code === "FEE_CEILING" ||
        error?.code === "SEQUENCE_REUSED"
      ) {
        throw error;
      }
      if (attempt === 0 && isInsufficientResourceError(error)) {
        lastFailure = error;
        await retryWithFreshSequence();
        continue attempts;
      }
      throw error;
    }

    // The assembled fee includes the resource fee and the inclusion fee.
    assertFeeCeiling(prepared.fee, maxFee);

    const preparedSequence = transactionSequence(prepared);
    if (isConsumed(preparedSequence)) {
      throw consumedSequenceError(preparedSequence);
    }

    const signedTx = await signWithFreighter(prepared.toXDR(), publicKey);
    rememberSubmission(signedTx, { label, sourceAccount: publicKey });

    let sendResult;
    try {
      const backendRecord = await submitEnvelopeThroughBackend(signedTx);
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
    } catch (error) {
      if (preparedSequence) consumedSequences.add(preparedSequence);
      if (attempt === 0 && isInsufficientResourceError(error)) {
        lastFailure = error;
        await retryWithFreshSequence();
        continue attempts;
      }
      throw error;
    }

    if (sendResult.status === "ERROR") {
      const failure = new Error(
        `${label} rejected by the network. Tx hash: ${sendResult.hash}`
      );
      if (
        attempt === 0 &&
        isInsufficientResourceError(
          sendResult.error ||
            sendResult.errorResult ||
            sendResult.resultXdr ||
            sendResult
        )
      ) {
        lastFailure = failure;
        await retryWithFreshSequence();
        continue attempts;
      }
      throw failure;
    }
    if (preparedSequence) consumedSequences.add(preparedSequence);

    if (typeof sorobanRpc.getTransaction !== "function") {
      return {
        hash: sendResult.hash,
        returnValue: null,
        status: null,
        ...(retried ? { retried: true } : {}),
      };
    }
    // RPC submission is asynchronous: poll getTransaction until applied.
    for (let poll = 0; poll < POLL_ATTEMPTS; poll += 1) {
      const status = await sorobanRpc.getTransaction(sendResult.hash);
      if (status.status === "SUCCESS") {
        return {
          hash: sendResult.hash,
          returnValue: status.returnValue ?? null,
          status,
          ...feeResultFields(status),
          ...(retried ? { retried: true } : {}),
        };
      }
      if (status.status === "FAILED") {
        const confirmError = sorobanConfirmError(label, sendResult.hash, status);
        if (
          attempt === 0 &&
          (isInsufficientResourceError(status) ||
            isInsufficientResourceError(confirmError))
        ) {
          lastFailure = confirmError;
          await retryWithFreshSequence();
          continue attempts;
        }
        throw confirmError;
      }
      await sleep(POLL_INTERVAL_MS);
    }
    // Still pending after the polling window; the tx may land shortly.
    return {
      hash: sendResult.hash,
      returnValue: null,
      status: null,
      ...(retried ? { retried: true } : {}),
    };
  }
  throw lastFailure || new Error(`${label} failed.`);
}

/** Prepare, sign with Freighter, submit, and poll until the tx is applied. */
async function prepareSignSubmit(transaction, publicKey, label, options = {}) {
  return runSorobanTransaction(transaction, publicKey, label, options);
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
  const networkId = getActiveNetwork().id;
  if (capabilities.can("registry", { networkId })) {
    try {
      return await fetchRegistryViaApi(contractId, viewerAddress, networkId);
    } catch (error) {
      capabilities.recordFailure(error);
      // The backend may be offline or configured for a different contract.
    }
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
  const build = async () => {
    const sourceAccount = await sorobanRpc.getAccount(publicKey);
    return new StellarSdk.TransactionBuilder(sourceAccount, {
      fee: resolveSorobanInclusionFee(null, StellarSdk.BASE_FEE),
      networkPassphrase: currentPassphrase(),
    })
      .addOperation(StellarSdk.Operation.uploadContractWasm({ wasm }))
      .setTimeout(60)
      .build();
  };
  const transaction = await build();

  const submitted = await prepareSignSubmit(transaction, publicKey, "Wasm upload", {
    rebuild: build,
  });
  if (!submitted.status) {
    throw new Error(
      `Wasm upload submitted (${submitted.hash}) but not confirmed; install stopped.`
    );
  }
  return { wasmHash: StellarSdk.hash(wasm), hash: submitted.hash };
}

/** Create the contract instance from an uploaded Wasm hash and constructor admin. */
async function createKitewellContract(publicKey, wasmHash, salt, admin) {
  const build = async () => {
    const sourceAccount = await sorobanRpc.getAccount(publicKey);
    return new StellarSdk.TransactionBuilder(sourceAccount, {
      fee: resolveSorobanInclusionFee(null, StellarSdk.BASE_FEE),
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
  };
  const transaction = await build();

  const submitted = await prepareSignSubmit(
    transaction,
    publicKey,
    "Contract create",
    { rebuild: build }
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
  const rebuild = contractCallBuilder(contract, "init", [
    StellarSdk.nativeToScVal(publicKey, { type: "address" }),
  ], publicKey);
  const transaction = await rebuild();

  const submitted = await prepareSignSubmit(transaction, publicKey, "Contract init", {
    rebuild,
  });
  return confirmedSubmission(submitted);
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
  const rebuild = contractCallBuilder(
    contract,
    "propose_admin",
    [
      StellarSdk.nativeToScVal(publicKey, { type: "address" }),
      StellarSdk.nativeToScVal(newAdminAddress, { type: "address" }),
    ],
    publicKey
  );
  const transaction = await rebuild();

  const submitted = await prepareSignSubmit(transaction, publicKey, "Propose admin", {
    rebuild,
  });
  return confirmedSubmission(submitted);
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
export async function simulateRegisterBuilder(publicKey, contractId, name, options = {}) {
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
    sourceAccount,
    60,
    { feeOverride: options.feeOverride }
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
  const controls = { ...getFeeControls(), ...(options.controls || {}) };
  const limits = options.networkLimits || (await readRpcNetworkLimits());
  const margined =
    fees.error || !hasReturnValue
      ? null
      : applyFeeMargins(simulation, {
          inclusionFee: transaction.fee,
          instructionMarginPercent:
            options.instructionMarginPercent ?? controls.instructionMarginPercent,
          resourceMarginPercent:
            options.resourceMarginPercent ?? controls.resourceMarginPercent,
          networkLimits: limits,
          readOnly: options.readOnly,
        });
  const extra = simulationResultFields(margined, simulation);
  return {
    ...fees,
    ...extra,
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
    ...((simulation?.latestLedger ??
      simulation?.ledger ??
      simulation?.ledgerSequence ??
      null) !== null
      ? {
          ledger:
            simulation.latestLedger ??
            simulation.ledger ??
            simulation.ledgerSequence,
        }
      : {}),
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
  const rebuild = contractCallBuilder(
    contract,
    "accept_admin",
    [StellarSdk.nativeToScVal(publicKey, { type: "address" })],
    publicKey
  );
  const transaction = await rebuild();

  const submitted = await prepareSignSubmit(transaction, publicKey, "Accept admin", {
    rebuild,
  });
  return confirmedSubmission(submitted);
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
  const rebuild = contractCallBuilder(
    contract,
    "rename",
    [
      StellarSdk.nativeToScVal(publicKey, { type: "address" }),
      StellarSdk.nativeToScVal(trimmed, { type: "string" }),
    ],
    publicKey
  );
  const transaction = await rebuild();

  const submitted = await prepareSignSubmit(transaction, publicKey, "Contract invoke", {
    rebuild,
  });
  return confirmedSubmission(submitted);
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

  const restoreOp = StellarSdk.Operation.restoreFootprint({
    source: publicKey,
  });
  const rebuild = async () => {
    const sourceAccount = await sorobanRpc.getAccount(publicKey);
    return new StellarSdk.TransactionBuilder(sourceAccount, {
      fee: resolveSorobanInclusionFee(null, StellarSdk.BASE_FEE),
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
  };
  const transaction = await rebuild();

  const submitted = await prepareSignSubmit(
    transaction,
    publicKey,
    "Restore operation",
    { rebuild }
  );
  return confirmedSubmission(submitted);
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
  const rebuild = contractCallBuilder(
    contract,
    method,
    [
      StellarSdk.nativeToScVal(publicKey, { type: "address" }),
      StellarSdk.nativeToScVal(address, { type: "address" }),
      roleToScVal(role),
    ],
    publicKey
  );
  const transaction = await rebuild();

  const submitted = await prepareSignSubmit(transaction, publicKey, "Role change", {
    rebuild,
  });
  return confirmedSubmission(submitted);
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
  const rebuild = contractCallBuilder(
    contract,
    method,
    [
      StellarSdk.nativeToScVal(publicKey, { type: "address" }),
      StellarSdk.nativeToScVal(address, { type: "address" }),
      ...extraArgs,
    ],
    publicKey
  );
  const transaction = await rebuild();

  const submitted = await prepareSignSubmit(transaction, publicKey, "Moderation", {
    rebuild,
  });
  return confirmedSubmission(submitted);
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
  expectedPassphrase = currentPassphrase(),
  options = {}
) {
  if (expectedPassphrase && typeof expectedPassphrase === "object") {
    options = expectedPassphrase;
    expectedPassphrase = currentPassphrase();
  }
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
    freighterSigner(publicKey),
    options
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
  expectedPassphrase = currentPassphrase(),
  options = {}
) {
  if (expectedPassphrase && typeof expectedPassphrase === "object") {
    options = expectedPassphrase;
    expectedPassphrase = currentPassphrase();
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }

  await assertFreighterNetwork(expectedPassphrase);

  return kitewellClient(contractId).unregister(
    publicKey,
    freighterSigner(publicKey),
    options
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
  // Stop before the wallet opens when this key alone cannot authorise it.
  await assertConnectedKeyCanAuthorise(transaction, publicKey);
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

/** Error code for a transaction the connected key cannot fully authorise. */
export const COSIGN_REQUIRED_CODE = "COSIGN_REQUIRED";

/** Error code for a connected key that is not a signer on any account needed. */
export const NOT_A_SIGNER_CODE = "NOT_A_SIGNER";

/** Window event the app listens to so it can offer the co-sign hand-off. */
export const COSIGN_REQUIRED_EVENT = "kitewell:cosign-required";

/**
 * Check, before the wallet opens, that the connected key can authorise every
 * account the transaction needs at the threshold its operations require.
 *
 * Accounts are loaded from Horizon; an account created earlier in the same
 * transaction has no record yet and counts as master-key-only. An account
 * whose record carries no signer list is skipped rather than guessed.
 *
 * @returns {Promise<object>} The evaluation (see signingRequirements.js).
 * @throws {Error} code {@link NOT_A_SIGNER_CODE} when the key is not a signer
 *   at all, or {@link COSIGN_REQUIRED_CODE} with `error.cosign` when more
 *   signatures are needed; in the latter case a {@link COSIGN_REQUIRED_EVENT}
 *   is dispatched so the app can offer to sign and hand off to co-signing.
 */
export async function assertConnectedKeyCanAuthorise(transaction, publicKey) {
  const requirements = deriveSigningRequirements(transaction);
  const created = accountsCreatedInTransaction(requirements);
  const horizonUrl = contextFor().horizonUrl;
  const server = getServer();
  const records = {};
  for (const id of requiredAccountIds(requirements)) {
    if (created.has(id)) continue;
    const recent = recentAccount(horizonUrl, id);
    if (recent) {
      records[id] = recent;
      continue;
    }
    try {
      records[id] = await server.loadAccount(id);
    } catch {
      records[id] = null;
    }
  }

  const evaluation = evaluateSigningRequirements(requirements, records, {
    connectedKey: publicKey,
    transaction,
  });
  const known = [...evaluation.accounts, ...(evaluation.inner?.accounts ?? [])];
  if (known.length === 0) return evaluation;

  if (!evaluation.connectedIsSigner) {
    const error = new Error(
      `The connected account ${publicKey} is not a signer on ${known
        .map((row) => row.account)
        .join(", ")}. Nothing was signed.`
    );
    error.code = NOT_A_SIGNER_CODE;
    throw error;
  }

  if (known.some((row) => row.needsMoreSignatures)) {
    const shortfall = describeShortfall(evaluation);
    const error = new Error(
      `Your key alone cannot authorise this transaction. ${shortfall.join(" ")} Nothing was signed or submitted. You can sign it and hand it to co-signing instead.`
    );
    error.code = COSIGN_REQUIRED_CODE;
    error.cosign = { unsignedXdr: transaction.toXDR(), publicKey, evaluation, shortfall };
    if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
      window.dispatchEvent(new CustomEvent(COSIGN_REQUIRED_EVENT, { detail: error.cosign }));
    }
    throw error;
  }
  return evaluation;
}

/**
 * Sign an envelope with Freighter without submitting it, for the co-sign
 * flow. Returns the signed envelope XDR.
 */
export async function signForCosignWithFreighter(unsignedXdr, publicKey) {
  if (!unsignedXdr) throw new Error("No envelope to sign.");
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  const signedTx = await signWithFreighter(unsignedXdr, publicKey);
  return signedTx.toXDR();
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


/**
 * Build an SDK claim predicate. Accepts either a claimPredicate model
 * node (#776, full grammar) or the legacy (mode, ledgerTime) pair:
 * "unconditional" | "notBefore" | "notAfter".
 */
export function buildClaimPredicate(modeOrNode, ledgerTime) {
  if (modeOrNode && typeof modeOrNode === "object") {
    return predicateToXdr(modeOrNode);
  }
  const mode = modeOrNode;
  if (mode === "unconditional") {
    return StellarSdk.Claimant.predicateUnconditional();
  }
  const normalized = String(ledgerTime ?? "").trim();
  if (!/^\d+$/.test(normalized)) {
    throw new Error("Ledger time must be a non-negative Unix timestamp.");
  }
  if (mode === "notBefore") {
    return predicateToXdr(predicatePresets.afterTime(normalized));
  }
  if (mode === "notAfter") {
    return predicateToXdr(predicatePresets.untilDeadline(normalized));
  }
  throw new Error("Unsupported claim predicate.");
}

/**
 * Normalise a claimant list ([{ destination, predicate }]) into SDK
 * Claimant objects, enforcing the protocol maximum and rejecting
 * duplicate destinations (#776).
 */
export function buildClaimants(claimants) {
  if (!Array.isArray(claimants) || claimants.length === 0) {
    throw new Error("Add at least one claimant.");
  }
  if (claimants.length > MAX_CLAIMANTS) {
    throw new Error(
      `A claimable balance can have at most ${MAX_CLAIMANTS} claimants.`
    );
  }
  const seen = new Set();
  return claimants.map((claimant) => {
    const destination = String(claimant?.destination ?? "").trim();
    if (!StellarSdk.StrKey.isValidEd25519PublicKey(destination)) {
      throw new Error("Claimant must be a valid Stellar public key (G…).");
    }
    if (seen.has(destination)) {
      throw new Error(`Duplicate claimant ${destination}.`);
    }
    seen.add(destination);
    const predicate = claimant.predicate ?? { type: "unconditional" };
    validatePredicate(predicate);
    return new StellarSdk.Claimant(destination, predicateToXdr(predicate));
  });
}

function resolveSdkAsset(asset) {
  if (!asset) throw new Error("Choose an asset you hold.");
  return asset.isNative
    ? StellarSdk.Asset.native()
    : new StellarSdk.Asset(asset.code, asset.issuer);
}

/**
 * Create a claimable balance. Either pass `claimants`
 * ([{ destination, predicate }] model nodes, up to 10) or the legacy
 * single `claimant` + `predicateMode`/`ledgerTime` pair.
 */
export async function createClaimableBalanceWithFreighter({
  publicKey,
  claimant,
  claimants,
  amount,
  asset,
  predicateMode = "unconditional",
  ledgerTime = "",
} = {}) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  const sdkAsset = resolveSdkAsset(asset);
  const normalizedAmount = normalizeAmount(amount, "Claimable balance amount");
  if (parseFloat(normalizedAmount) <= 0) {
    throw new Error("Claimable balance amount must be greater than zero.");
  }
  const sdkClaimants = claimants
    ? buildClaimants(claimants)
    : buildClaimants([
        {
          destination: claimant,
          predicate:
            predicateMode === "unconditional"
              ? { type: "unconditional" }
              : predicateMode === "notBefore"
                ? predicatePresets.afterTime(String(ledgerTime).trim())
                : predicateMode === "notAfter"
                  ? predicatePresets.untilDeadline(String(ledgerTime).trim())
                  : (() => {
                      throw new Error("Unsupported claim predicate.");
                    })(),
        },
      ]);

  const sourceAccount = await loadClassicSource(publicKey);
  const transaction = buildClassic(sourceAccount, [
      StellarSdk.Operation.createClaimableBalance({
        asset: sdkAsset,
        amount: normalizedAmount,
        claimants: sdkClaimants,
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

/**
 * Create one or more time-boxed escrows in a single transaction (#777).
 * Each escrow: recipient claims until the deadline, sender reclaims
 * after it. Returns { result, balanceIds } with ids derived from the
 * built transaction (verify against Horizon after submission).
 */
export async function createEscrowsWithFreighter({ publicKey, escrows } = {}) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  if (!Array.isArray(escrows) || escrows.length === 0) {
    throw new Error("Add at least one escrow.");
  }
  if (escrows.length > MAX_COMPOSED_OPERATIONS) {
    throw new Error(
      `A transaction can contain at most ${MAX_COMPOSED_OPERATIONS} operations.`
    );
  }
  const operations = escrows.map((escrow) => {
    const normalizedAmount = normalizeAmount(escrow.amount, "Escrow amount");
    if (parseFloat(normalizedAmount) <= 0) {
      throw new Error("Escrow amount must be greater than zero.");
    }
    return StellarSdk.Operation.createClaimableBalance({
      asset: resolveSdkAsset(escrow.asset),
      amount: normalizedAmount,
      claimants: buildClaimants(
        buildEscrowClaimants({
          sender: publicKey,
          recipient: escrow.recipient,
          deadlineSec: escrow.deadlineSec,
        })
      ),
    });
  });
  const sourceAccount = await getServer().loadAccount(publicKey);
  const builder = new StellarSdk.TransactionBuilder(sourceAccount, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: currentPassphrase(),
  });
  operations.forEach((operation) => builder.addOperation(operation));
  const transaction = builder.setTimeout(180).build();
  const balanceIds = deriveBalanceIds(transaction);
  const result = await signAndSubmit(transaction, publicKey);
  return { result, balanceIds };
}

/**
 * Claim a claimable balance, optionally adding the missing trustline
 * in the same transaction first (#777 incoming escrows).
 */
export async function claimWithOptionalTrustlineWithFreighter(
  publicKey,
  balanceId,
  trustlineAsset = null
) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  const normalizedId = normalizeClaimableBalanceId(balanceId);
  const sourceAccount = await getServer().loadAccount(publicKey);
  const builder = new StellarSdk.TransactionBuilder(sourceAccount, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: currentPassphrase(),
  });
  if (trustlineAsset && !trustlineAsset.isNative) {
    builder.addOperation(
      StellarSdk.Operation.changeTrust({
        asset: new StellarSdk.Asset(trustlineAsset.code, trustlineAsset.issuer),
      })
    );
  }
  const transaction = builder
    .addOperation(
      StellarSdk.Operation.claimClaimableBalance({ balanceId: normalizedId })
    )
    .setTimeout(180)
    .build();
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

/**
 * Build, sign and submit one batch-payout chunk (#778). Rows carry an
 * `action` from batchPayout validation: payment | create-account |
 * claimable (recipient until the reclaim delay, sender after it).
 * Failures carry { failedIndex, code } for isolation, or
 * { unknownOutcome, hash } when Horizon gave no verdict — the caller
 * must resolve the hash before any retry.
 */
export async function submitBatchChunkWithFreighter(
  publicKey,
  rows,
  { memo = "", memoType = "text", reclaimDelaySec = 30 * 86400 } = {}
) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  assertComposedEntries(rows);
  const nowSec = Math.floor(Date.now() / 1000);
  const operations = rows.map((row) => {
    const asset = resolvePaymentAsset(row.assetSpec);
    const amount = normalizeAmount(row.amount, "Payout amount");
    if (row.action === "create-account") {
      return StellarSdk.Operation.createAccount({
        destination: row.baseAddress || row.destination,
        startingBalance: amount,
      });
    }
    if (row.action === "claimable") {
      return StellarSdk.Operation.createClaimableBalance({
        asset,
        amount,
        claimants: buildClaimants(
          buildEscrowClaimants({
            sender: publicKey,
            recipient: row.baseAddress || row.destination,
            deadlineSec: String(nowSec + Number(reclaimDelaySec)),
          })
        ),
      });
    }
    return StellarSdk.Operation.payment({
      destination: row.destination,
      asset,
      amount,
    });
  });
  const sourceAccount = await getServer().loadAccount(publicKey);
  const builder = new StellarSdk.TransactionBuilder(sourceAccount, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: currentPassphrase(),
  });
  operations.forEach((operation) => builder.addOperation(operation));
  // Never shorten a memo: createMemo refuses one that does not fit.
  const chunkMemo = memo ? createMemo(memoType || "text", String(memo)) : null;
  if (chunkMemo) builder.addMemo(chunkMemo);
  const transaction = builder.setTimeout(180).build();
  const signedTx = await signWithFreighter(transaction.toXDR(), publicKey);
  try {
    return await getServer().submitTransaction(signedTx);
  } catch (error) {
    const failure = getTransactionFailure(error);
    if (failure) {
      const codes =
        error?.response?.data?.extras?.result_codes?.operations || [];
      const failedIndex = getFailedOperationIndex(error);
      const wrapped = new Error("Batch transaction failed on the network.");
      wrapped.failedIndex = failedIndex;
      wrapped.code =
        (failedIndex !== undefined && codes[failedIndex]) || "tx_failed";
      throw wrapped;
    }
    // No Horizon verdict: the transaction may or may not have applied.
    const wrapped = new Error(
      "Batch transaction outcome is unknown; it will be checked by hash before any retry."
    );
    wrapped.unknownOutcome = true;
    wrapped.hash = signedTx.hash().toString("hex");
    wrapped.maxTime = Number(transaction.timeBounds?.maxTime) || null;
    throw wrapped;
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
  memo = "",
  options = {}
) {
  const isAccountAddress =
    StellarSdk.StrKey.isValidEd25519PublicKey(destination) ||
    StellarSdk.StrKey.isValidMed25519PublicKey(destination);
  if (!isAccountAddress) {
    throw new Error(
      "Destination must be a valid Stellar public key (G…). A muxed address (M…) is also accepted."
    );
  }

  const paymentAsset = resolvePaymentAsset(asset);
  const transactionMemo = createMemo(memoType, memo);
  await assertMemoRequirement({
    destination,
    memo: transactionMemo,
    allowMissingMemo: Boolean(options?.allowMissingMemo),
    server: getServer(),
    bypassCache: true,
  });

  return buildUnsignedEnvelope(
    publicKey,
    [
      StellarSdk.Operation.payment({
        destination,
        asset: paymentAsset,
        amount: amount.toString(),
      }),
    ],
    { memo: transactionMemo }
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

  await assertConnectedKeyCanAuthorise(
    StellarSdk.TransactionBuilder.fromXDR(unsignedXdr, currentPassphrase()),
    publicKey
  );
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
  maxTime = null,
  options = {}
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

  const paymentAsset = resolvePaymentAsset(asset);
  const transactionMemo = createMemo(memoType, memo);
  await assertMemoRequirement({
    destination: resolvedDestination,
    memo: transactionMemo,
    allowMissingMemo: Boolean(options?.allowMissingMemo),
    server: getServer(),
    bypassCache: true,
  });
  const sourceAccount = await loadClassicSource(publicKey);
  const transaction = buildClassic(
    sourceAccount,
    [
      StellarSdk.Operation.payment({
        destination: resolvedDestination,
        asset: paymentAsset,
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
  memoType = "text",
  memo = "",
  allowMissingMemo = false,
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
  const transactionMemo = createMemo(memoType, memo);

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

  const server = getServer();
  await assertMemoRequirement({
    destination: resolvedDestination,
    memo: transactionMemo,
    allowMissingMemo: Boolean(allowMissingMemo),
    server,
    bypassCache: true,
  });

  // Load the account immediately before building so a stale sequence is refused.
  const sourceAccount = await loadClassicSource(publicKey);
  const transaction = buildClassic(sourceAccount, [operation], {
    memo: transactionMemo,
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
  const rebuild = async () => {
    const account = await sorobanRpc.getAccount(publicKey);
    return buildSacTransferTransaction(
      publicKey,
      destination,
      amount,
      asset,
      account.sequence
    );
  };
  const transaction = await rebuild();
  const submitted = await prepareSignSubmit(
    transaction,
    publicKey,
    "Asset contract transfer",
    { rebuild }
  );
  return confirmedSubmission(submitted, { network: ctx.id });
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
  retypeDestination,
  options = {}
) {
  validateAccountMerge(publicKey, destination, retypeDestination);
  const transactionMemo = createMemo(
    options?.memoType ?? "text",
    options?.memo ?? ""
  );
  const blockers = await getAccountMergeBlockers(publicKey);
  if (blockers.length) {
    throw new Error(
      `Account cannot be merged. Remove these blockers first: ${blockers.join("; ")}`
    );
  }
  await assertMemoRequirement({
    destination,
    memo: transactionMemo,
    allowMissingMemo: Boolean(options?.allowMissingMemo),
    server: getServer(),
    bypassCache: true,
  });
  const sourceAccount = await loadClassicSource(publicKey);
  const transaction = buildClassic(sourceAccount, [
      StellarSdk.Operation.accountMerge({ destination })
    ], { memo: transactionMemo, timeout: 180 });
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
    const rebuild = contractCallBuilder(contract, method, args, publicKey, 180);
    const transaction = await rebuild();
    try {
      return await prepareSignSubmit(transaction, publicKey, "Commit-reveal", {
        rebuild,
      });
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
        if (isAddressTopic && caller && isBuilderAddress(caller)) {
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
        if (address && isBuilderAddress(address)) {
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
 * @returns {Promise<{ instanceTTL: number|null, codeTTL: number|null, wasmHash: string|null, currentLedger: number, contractMeta: Array<{key: string, value: string}> }>}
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
  let contractMeta = [];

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
                const codeEntry = codeResponse.entries[0];
                codeTTL = codeEntry.liveUntilLedgerSeq || null;
                if (codeEntry.val) {
                  try {
                    const codeData =
                      typeof codeEntry.val === "string"
                        ? StellarSdk.xdr.LedgerEntryData.fromXDR(codeEntry.val, "base64")
                        : codeEntry.val;
                    if (codeData.switch() === StellarSdk.xdr.LedgerEntryType.contractCode()) {
                      contractMeta = readWasmContractMeta(codeData.contractCode().code());
                    }
                  } catch (err) {
                    console.error("Error reading contract metadata:", err);
                  }
                }
              }
            }
          }
        }
      }
    }
  } catch (err) {
    console.error("Error reading TTL:", err);
  }

  return { instanceTTL, codeTTL, wasmHash, currentLedger, contractMeta };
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
  const latestLedger =
    options.latestLedger ??
    (await sorobanRpc.getLatestLedger()).sequence ??
    0;
  // The footprint is set here; the resource fee comes from simulation and
  // carries the configured safety margin instead of a fixed literal.
  const sorobanData = new StellarSdk.SorobanDataBuilder()
    .setFootprint([contract.getFootprint()], [])
    .build();

  // extendTo is relative to the latest ledger, not an absolute sequence.
  const extendBy = target - latestLedger;
  if (extendBy <= 0) {
    throw new Error(
      `New deadline (${target}) must be later than the latest ledger (${latestLedger}).`
    );
  }

  const rebuild = async () => {
    const sourceAccount = await sorobanRpc.getAccount(publicKey);
    return new StellarSdk.TransactionBuilder(sourceAccount, {
      fee: resolveSorobanInclusionFee(options.feeOverride, StellarSdk.BASE_FEE),
      networkPassphrase: currentPassphrase(),
      sorobanData,
    })
      .addOperation(StellarSdk.Operation.extendFootprintTtl({ extendTo: extendBy }))
      .setTimeout(180)
      .build();
  };
  const transaction = await rebuild();

  const submitted = await prepareSignSubmit(
    transaction,
    publicKey,
    "TTL extension",
    { ...options, rebuild, formKey: `ttl:${contractId}:${target}` }
  );
  return confirmedSubmission(submitted, { liveUntilLedgerSeq: target });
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

function normalizeOnboardingTrustlines(trustlines = []) {
  if (trustlines === null || trustlines === undefined) return [];
  if (!Array.isArray(trustlines)) {
    throw new Error("Trustlines must be a list of assets.");
  }
  return trustlines.map((entry, index) => {
    const item = entry && typeof entry === "object" ? entry : {};
    const code = item.assetCode ?? item.code ?? item.asset_code ?? "";
    const issuer = item.assetIssuer ?? item.issuer ?? item.asset_issuer ?? "";
    if (!String(code).trim() || !StellarSdk.StrKey.isValidEd25519PublicKey(issuer)) {
      throw new Error(
        `Trustline ${index + 1} needs a valid asset code and issuer.`
      );
    }
    const asset = buildAsset({ isNative: false, code, issuer });
    const limit = formatTrustlineLimit(item.limit ?? "1000000").formatted;
    return { asset, limit };
  });
}

function normalizeOnboardingDataEntries(dataEntries = []) {
  if (dataEntries === null || dataEntries === undefined) return [];
  if (!Array.isArray(dataEntries)) {
    throw new Error("Data entries must be a list of name and value pairs.");
  }
  return dataEntries.map((entry, index) => {
    let rawName;
    let rawValue;
    if (typeof entry === "string") {
      const separator = entry.indexOf("=");
      rawName = separator >= 0 ? entry.slice(0, separator) : entry;
      rawValue = separator >= 0 ? entry.slice(separator + 1) : "";
    } else {
      rawName = entry?.name;
      rawValue = entry?.value ?? "";
    }
    const name = validateDataName(rawName);
    const value = validateDataValue(rawValue);
    return { name, value, index };
  });
}

function normalizeOnboardingSigners(signers = [], signerChanges = []) {
  const list =
    Array.isArray(signers) && signers.length > 0
      ? signers
      : Array.isArray(signerChanges)
        ? signerChanges
        : signers === null || signers === undefined
          ? []
          : [signers];
  if (!Array.isArray(list)) {
    throw new Error("Signer changes must be a list.");
  }
  return list.map((entry, index) => {
    let key;
    let rawWeight;
    if (typeof entry === "string") {
      const [splitKey, splitWeight = "1"] = entry.split(":");
      key = splitKey;
      rawWeight = splitWeight;
    } else {
      key =
        entry?.key ??
        entry?.publicKey ??
        entry?.ed25519PublicKey ??
        entry?.signerKey;
      rawWeight = entry?.weight ?? entry?.signerWeight ?? 1;
    }
    if (!StellarSdk.StrKey.isValidEd25519PublicKey(key)) {
      throw new Error(`Signer ${index + 1} must be a valid Stellar public key (G…).`);
    }
    const weight = Number(rawWeight);
    if (!Number.isInteger(weight) || weight < 0 || weight > 255) {
      throw new Error(`Signer ${index + 1} weight must be a whole number from 0 to 255.`);
    }
    return { key, weight };
  });
}

function normalizeStartingPayment(startingBalance, startingPayment) {
  const raw = startingBalance ?? startingPayment ?? "";
  const text = String(raw).trim();
  if (!text || text === "0" || /^0\.0+$/.test(text)) {
    return { amount: null, stroops: "0", xlm: "0.0000000" };
  }
  const stroops = parseXlmToStroops(text, "Starting payment");
  if (stroops <= 0n) {
    return { amount: null, stroops: "0", xlm: "0.0000000" };
  }
  return {
    amount: formatStroops(stroops),
    stroops: stroops.toString(),
    xlm: formatStroops(stroops),
  };
}

/** Signers that must sign a sponsored onboarding transaction. */
export function requiredSignersForOnboarding({ sponsor, newAccount } = {}) {
  const signers = [];
  if (sponsor) signers.push(sponsor);
  if (newAccount && newAccount !== sponsor) signers.push(newAccount);
  return signers;
}

/**
 * Build the single transaction for a sponsored onboarding bundle:
 * begin sponsoring, create account, optional starting XLM payment, any
 * number of trustlines with limits, optional data entries and signer changes
 * on the new account, then end sponsoring.
 *
 * The sponsor is the transaction source. Operations that create entries on
 * the new account (trustlines, data entries, signer changes) use the new
 * account as their source, and `endSponsoringFutureReserves` also uses the
 * new account as its source, as CAP-33 requires.
 *
 * Building only prepares the envelope — it never signs and never submits.
 */
export function buildSponsoredOnboardingEnvelope({
  sponsor,
  publicKey,
  newAccount,
  sponsoredAccount,
  sequence = "0",
  timeout = 180,
  startingBalance = "0",
  startingPayment = null,
  trustlines = [],
  dataEntries = [],
  signers = [],
  signerChanges = [],
} = {}) {
  const sponsorId = sponsor ?? publicKey;
  const newAccountId = newAccount ?? sponsoredAccount;

  if (!StellarSdk.StrKey.isValidEd25519PublicKey(sponsorId)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(newAccountId)) {
    throw new Error("New account must be a valid Stellar public key (G…).");
  }
  if (sponsorId === newAccountId) {
    throw new Error("Sponsoring the connected account itself is not allowed.");
  }

  const trustlineOperations = normalizeOnboardingTrustlines(trustlines);
  const dataOperations = normalizeOnboardingDataEntries(dataEntries);
  const signerOperations = normalizeOnboardingSigners(signers, signerChanges);
  const start = normalizeStartingPayment(startingBalance, startingPayment);

  const operations = [
    StellarSdk.Operation.beginSponsoringFutureReserves({
      sponsoredId: newAccountId,
      source: sponsorId,
    }),
    StellarSdk.Operation.createAccount({
      destination: newAccountId,
      startingBalance: "0",
      source: sponsorId,
    }),
  ];

  if (start.amount) {
    operations.push(
      StellarSdk.Operation.payment({
        destination: newAccountId,
        asset: StellarSdk.Asset.native(),
        amount: start.amount,
        source: sponsorId,
      })
    );
  }

  for (const { asset, limit } of trustlineOperations) {
    operations.push(
      StellarSdk.Operation.changeTrust({
        asset,
        limit,
        source: newAccountId,
      })
    );
  }

  for (const { name, value } of dataOperations) {
    operations.push(
      StellarSdk.Operation.manageData({
        name,
        value: Buffer.from(value, "utf8"),
        source: newAccountId,
      })
    );
  }

  for (const { key, weight } of signerOperations) {
    operations.push(
      StellarSdk.Operation.setOptions({
        signer: { ed25519PublicKey: key, weight },
        source: newAccountId,
      })
    );
  }

  operations.push(
    StellarSdk.Operation.endSponsoringFutureReserves({
      source: newAccountId,
    })
  );

  if (operations.length > MAX_COMPOSED_OPERATIONS) {
    throw new Error(
      `A sponsored onboarding bundle can contain at most ${MAX_COMPOSED_OPERATIONS} operations; this bundle needs ${operations.length}.`
    );
  }

  const sourceAccount = new StellarSdk.Account(sponsorId, sequence);
  return buildClassic(sourceAccount, operations, { timeout });
}

export const buildSponsoredOnboardingTransaction =
  buildSponsoredOnboardingEnvelope;

/**
 * Build the one transaction that creates a sponsored account with no extras:
 * begin sponsoring, create account with a zero starting balance, end
 * sponsoring. Retained for callers that only need the account reserve.
 */
export function buildSponsoredAccountCreationEnvelope({
  sponsor,
  newAccount,
  sequence = "0",
  timeout = 180,
} = {}) {
  return buildSponsoredOnboardingEnvelope({
    sponsor,
    newAccount,
    sequence,
    timeout,
    startingBalance: "0",
  });
}

function nativeBalanceInfo(account) {
  const native = (account?.balances || []).find(
    (balance) => balance.asset_type === "native" || balance.isNative
  );
  if (!native || native.balance === undefined || native.balance === null) {
    return null;
  }
  return {
    balance: String(native.balance),
    sellingLiabilities: String(
      native.selling_liabilities ?? native.sellingLiabilities ?? "0"
    ),
  };
}

async function readBaseReserveSafe() {
  try {
    return await getLatestBaseReserve();
  } catch {
    return DEFAULT_BASE_RESERVE_STROOPS;
  }
}

function onboardingReserveForTx({
  baseReserveInStroops,
  bundle,
  feeInStroops,
}) {
  return onboardingReserveSummary({
    baseReserveInStroops,
    trustlines: bundle.trustlines,
    dataEntries: bundle.dataEntries,
    signers: bundle.signers,
    signerChanges: bundle.signerChanges,
    startingPayment: bundle.startingPayment,
    feeInStroops,
  });
}

function assertSponsorCanCoverDraft({
  sourceAccount,
  baseReserveInStroops,
  lockedReserveInStroops,
  startingPayment,
  feeInStroops,
}) {
  const native = nativeBalanceInfo(sourceAccount);
  if (!native) {
    throw new Error(
      "Could not verify the sponsor's XLM balance before signing this onboarding bundle."
    );
  }
  return assertSponsorOnboardingBalance({
    sponsorBalance: native.balance,
    sponsorSellingLiabilities: native.sellingLiabilities,
    sponsorSubentryCount: Number(
      sourceAccount.subentry_count ?? sourceAccount.subentryCount ?? 0
    ),
    baseReserveInStroops,
    lockedReserveInStroops,
    startingPayment,
    feeInStroops,
  });
}

/**
 * Build an unsigned sponsored onboarding draft and check the sponsor's balance
 * covers the locked reserve, optional starting payment and fees.
 */
export async function createSponsoredOnboardingDraft(
  publicKey,
  bundle = {}
) {
  const sponsor = publicKey;
  const newAccount = bundle.newAccount ?? bundle.sponsoredAccount;
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(sponsor)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(newAccount)) {
    throw new Error("New account must be a valid Stellar public key (G…).");
  }
  if (sponsor === newAccount) {
    throw new Error("Sponsoring the connected account itself is not allowed.");
  }

  const server = getServer();
  const [sourceAccount, baseReserveInStroops] = await Promise.all([
    server.loadAccount(sponsor),
    readBaseReserveSafe(),
  ]);
  const startingBalance = bundle.startingBalance ?? bundle.startingPayment ?? "0";
  const transaction = buildSponsoredOnboardingEnvelope({
    ...bundle,
    sponsor,
    newAccount,
    sequence: sourceAccount.sequenceNumber(),
    startingBalance,
  });
  const start = normalizeStartingPayment(startingBalance, null);
  const reserve = onboardingReserveForTx({
    baseReserveInStroops,
    bundle: {
      trustlines: bundle.trustlines,
      dataEntries: bundle.dataEntries,
      signers: bundle.signers,
      signerChanges: bundle.signerChanges,
      startingPayment: start.xlm,
    },
    feeInStroops: transaction.fee,
  });
  const preflight = assertSponsorCanCoverDraft({
    sourceAccount,
    baseReserveInStroops,
    lockedReserveInStroops: reserve.lockedReserveInStroops,
    startingPayment: start.xlm,
    feeInStroops: transaction.fee,
  });
  const requiredSigners = requiredSignersForOnboarding({
    sponsor,
    newAccount,
  });
  const operations = transaction.operations.map((operation) => operation.type);

  return {
    xdr: transaction.toXDR(),
    hash: transaction.hash().toString("hex"),
    sponsor,
    newAccount,
    sequence: sourceAccount.sequenceNumber(),
    sponsorSequence: sourceAccount.sequenceNumber(),
    transactionSequence: transaction.sequence,
    requiredSigners,
    collectedSigners: [],
    missingSigners: requiredSigners,
    signatures: {},
    reserve: {
      ...reserve,
      baseReserveInStroops,
      startingPayment: start.xlm,
    },
    preflight,
    operationCount: operations.length,
    operations,
    bundle: {
      startingBalance: start.xlm,
      trustlines: Array.isArray(bundle.trustlines) ? bundle.trustlines : [],
      dataEntries: Array.isArray(bundle.dataEntries) ? bundle.dataEntries : [],
      signers: Array.isArray(bundle.signers) ? bundle.signers : [],
      signerChanges: Array.isArray(bundle.signerChanges) ? bundle.signerChanges : [],
    },
  };
}

export const createSponsoredAccountOnboardingDraft = createSponsoredOnboardingDraft;

/** True when `publicKey` signed `transaction` and the signature verifies. */
export function verifyTransactionSignature(transaction, publicKey) {
  if (!transaction || !StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    return false;
  }
  try {
    const hint = StellarSdk.Keypair.fromPublicKey(publicKey)
      .signatureHint()
      .toString("hex");
    const keypair = StellarSdk.Keypair.fromPublicKey(publicKey);
    const hash = transaction.hash();
    return (transaction.signatures || []).some((signature) => {
      try {
        if (signature.hint().toString("hex") !== hint) return false;
        const raw = signature.signature();
        const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        return keypair.verify(hash, bytes);
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

function parseEnvelopeXdr(xdr, passphrase = currentPassphrase()) {
  try {
    return StellarSdk.TransactionBuilder.fromXDR(String(xdr || "").trim(), passphrase);
  } catch {
    return null;
  }
}

/**
 * Inspect which required onboarding signers have valid signatures on an
 * envelope and whether its hash matches the draft.
 */
export function inspectSponsoredOnboardingSignatures(
  draft,
  signedXdr = null,
  passphrase = currentPassphrase()
) {
  const requiredSigners =
    Array.isArray(draft?.requiredSigners) && draft.requiredSigners.length > 0
      ? draft.requiredSigners
      : requiredSignersForOnboarding({
          sponsor: draft?.sponsor,
          newAccount: draft?.newAccount,
        });
  const envelopeXdr = signedXdr ?? draft?.xdr; 
  const transaction = parseEnvelopeXdr(envelopeXdr, passphrase);
  if (!transaction) {
    return {
      hash: null,
      expectedHash: draft?.hash ?? null,
      hashMatches: false,
      requiredSigners,
      collectedSigners: [],
      missingSigners: requiredSigners,
      invalidSigners: [],
      signaturesValid: false,
      valid: false,
      error: "The envelope XDR is invalid.",
    };
  }
  const hash = transaction.hash().toString("hex");
  const expectedHash = draft?.hash ?? hash;
  const hashMatches = hash === expectedHash;
  const collectedSigners = requiredSigners.filter((signer) =>
    verifyTransactionSignature(transaction, signer)
  );
  const missingSigners = requiredSigners.filter(
    (signer) => !collectedSigners.includes(signer)
  );
  const invalidSigners = requiredSigners.filter((signer) => {
    if (collectedSigners.includes(signer)) return false;
    const hint = StellarSdk.Keypair.fromPublicKey(signer)
      .signatureHint()
      .toString("hex");
    return (transaction.signatures || []).some(
      (signature) => signature.hint().toString("hex") === hint
    );
  });
  const signaturesValid = missingSigners.length === 0 && invalidSigners.length === 0;
  return {
    hash,
    expectedHash,
    hashMatches,
    requiredSigners,
    collectedSigners,
    missingSigners,
    invalidSigners,
    signaturesValid,
    valid: hashMatches && signaturesValid,
    transaction,
  };
}

export const verifySponsoredOnboardingEnvelope =
  inspectSponsoredOnboardingSignatures;

/**
 * Verify a pasted/co-signed onboarding envelope and record its valid
 * signatures on the draft. A different envelope hash is refused.
 */
export function collectSponsoredOnboardingSignature(
  draft,
  signedXdr,
  options = {}
) {
  if (!draft || typeof draft !== "object") {
    throw new Error("Build the sponsored onboarding draft first.");
  }
  if (!signedXdr || !String(signedXdr).trim()) {
    throw new Error("The signed onboarding envelope XDR is required.");
  }
  const passphrase = options.passphrase ?? currentPassphrase();
  const inspection = inspectSponsoredOnboardingSignatures(
    draft,
    String(signedXdr).trim(),
    passphrase
  );
  if (!inspection.transaction) {
    throw new Error("The signed onboarding envelope XDR is invalid.");
  }
  if (!inspection.hashMatches) {
    throw new Error(
      "The signed envelope does not match this sponsorship transaction."
    );
  }
  if (inspection.invalidSigners.length > 0) {
    throw new Error(
      `The signed envelope has an invalid signature for ${inspection.invalidSigners[0]}.`
    );
  }
  if (inspection.collectedSigners.length === 0) {
    throw new Error(
      "The signed envelope does not contain a required sponsorship signature yet."
    );
  }
  if (
    options.requiredSigner &&
    !inspection.collectedSigners.includes(options.requiredSigner)
  ) {
    throw new Error(
      `The signed envelope is missing a valid signature from ${options.requiredSigner}.`
    );
  }

  return {
    ...draft,
    xdr: inspection.transaction.toXDR(),
    collectedSigners: inspection.collectedSigners,
    missingSigners: inspection.missingSigners,
    signatures: inspection.collectedSigners.reduce(
      (acc, signer) => ({ ...acc, [signer]: true }),
      {}
    ),
  };
}

export const addSponsoredOnboardingSignature =
  collectSponsoredOnboardingSignature;
export const acceptSponsoredOnboardingSignature =
  collectSponsoredOnboardingSignature;

/**
 * Add a signature to the onboarding draft with the currently connected wallet.
 * This is the in-wallet co-sign path for the new account or the sponsor.
 */
export async function coSignSponsoredOnboardingDraft(
  draft,
  publicKey,
  options = {}
) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  if (!draft || !draft.xdr || !draft.hash) {
    throw new Error("Build the sponsored onboarding draft first.");
  }
  const passphrase = options.passphrase ?? currentPassphrase();
  const inspection = inspectSponsoredOnboardingSignatures(
    draft,
    draft.xdr,
    passphrase
  );
  if (!inspection.hashMatches) {
    throw new Error(
      "The draft envelope does not match this sponsorship transaction."
    );
  }
  if (!inspection.requiredSigners.includes(publicKey)) {
    throw new Error(
      `This onboarding draft does not need a signature from ${publicKey}.`
    );
  }
  if (inspection.collectedSigners.includes(publicKey)) {
    return {
      ...draft,
      collectedSigners: inspection.collectedSigners,
      missingSigners: inspection.missingSigners,
    };
  }

  const signed = await signWithFreighter(draft.xdr, publicKey);
  const signedInspection = inspectSponsoredOnboardingSignatures(
    draft,
    signed.toXDR(),
    passphrase
  );
  if (!signedInspection.hashMatches) {
    throw new Error(
      "The signed envelope does not match this sponsorship transaction."
    );
  }
  if (!verifyTransactionSignature(signed, publicKey)) {
    throw new Error(
      `Freighter did not return a valid signature for ${publicKey}.`
    );
  }
  return collectSponsoredOnboardingSignature(draft, signed.toXDR(), {
    passphrase,
    requiredSigner: publicKey,
  });
}

export const coSignSponsoredAccountOnboarding = coSignSponsoredOnboardingDraft;

export const SPONSOR_SEQUENCE_CHANGED_CODE = "SPONSOR_SEQUENCE_CHANGED";

/**
 * Submit a sponsored onboarding draft. The envelope hash must match the draft,
 * every required signature must verify, and the sponsor's sequence must not
 * have moved since the draft was built. A moved sequence invalidates the
 * collected signatures and stops submission.
 */
export async function submitSponsoredOnboardingDraft(draft, options = {}) {
  const opts =
    typeof options === "string" ? { signedXdr: options } : options || {};
  const sponsor = draft?.sponsor;
  const newAccount = draft?.newAccount;
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(sponsor)) {
    throw new Error("Connect a valid Freighter address first.");
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(newAccount)) {
    throw new Error("New account must be a valid Stellar public key (G…).");
  }
  if (!draft?.hash || !draft?.xdr) {
    throw new Error("Build the sponsored onboarding draft first.");
  }

  const server = getServer();
  const sourceAccount = await server.loadAccount(sponsor);
  const currentSequence = sourceAccount.sequenceNumber();
  const draftTransaction = parseEnvelopeXdr(draft.xdr, currentPassphrase());
  if (!draftTransaction) {
    throw new Error("The onboarding draft envelope is invalid.");
  }
  const draftSponsorSequence =
    draft.sequence ??
    draft.sponsorSequence ??
    (BigInt(draftTransaction.sequence) - 1n).toString();
  if (String(currentSequence) !== String(draftSponsorSequence)) {
    const error = new Error(
      "The sponsor's sequence changed since this draft was built. Collected signatures are invalid; build a new draft before signing."
    );
    error.code = SPONSOR_SEQUENCE_CHANGED_CODE;
    error.expectedSequence = String(draftSponsorSequence);
    error.currentSequence = String(currentSequence);
    error.invalidatedSignatures = true;
    throw error;
  }

  if (draft.reserve) {
    const native = nativeBalanceInfo(sourceAccount);
    if (native) {
      assertSponsorOnboardingBalance({
        sponsorBalance: native.balance,
        sponsorSellingLiabilities: native.sellingLiabilities,
        sponsorSubentryCount: Number(
          sourceAccount.subentry_count ?? sourceAccount.subentryCount ?? 0
        ),
        baseReserveInStroops:
          draft.reserve.baseReserveInStroops ??
          DEFAULT_BASE_RESERVE_STROOPS,
        lockedReserveInStroops: draft.reserve.lockedReserveInStroops,
        startingPayment:
          draft.reserve.startingPayment ??
          draft.reserve.startingPaymentXlm ??
          "0",
        feeInStroops: draft.reserve.feeInStroops ?? "0",
      });
    }
  }

  let workingDraft = draft;
  const incomingXdr =
    opts.signedXdr ?? opts.coSignedXdr ?? opts.xdr ?? draft.xdr;
  if (String(incomingXdr).trim() !== String(draft.xdr).trim()) {
    workingDraft = collectSponsoredOnboardingSignature(draft, incomingXdr, {
      passphrase: currentPassphrase(),
    });
  }

  const before = inspectSponsoredOnboardingSignatures(
    workingDraft,
    workingDraft.xdr,
    currentPassphrase()
  );
  if (!before.transaction) {
    throw new Error("The onboarding envelope XDR is invalid.");
  }
  if (!before.hashMatches) {
    throw new Error(
      "The signed envelope does not match this sponsorship transaction."
    );
  }
  if (before.invalidSigners.length > 0) {
    throw new Error(
      `The signed envelope has an invalid signature for ${before.invalidSigners[0]} yet.`
    );
  }
  const requiredSigners = before.requiredSigners;
  const otherMissing = before.missingSigners.filter(
    (signer) => signer !== sponsor
  );
  if (otherMissing.length > 0) {
    if (otherMissing.includes(newAccount)) {
      throw new Error("The envelope is missing the new account's signature.");
    }
    throw new Error(
      `The envelope is missing required signatures: ${otherMissing.join(", ")}.`
    );
  }

  let finalTransaction = before.transaction;
  if (!before.collectedSigners.includes(sponsor)) {
    const signed = await signWithFreighter(workingDraft.xdr, sponsor);
    const after = inspectSponsoredOnboardingSignatures(
      workingDraft,
      signed.toXDR(),
      currentPassphrase()
    );
    if (!after.hashMatches) {
      throw new Error(
        "The signed envelope does not match this sponsorship transaction."
      );
    }
    if (!verifyTransactionSignature(signed, sponsor)) {
      throw new Error("Freighter did not return a valid sponsor signature.");
    }
    const stillMissing = after.missingSigners;
    if (stillMissing.length > 0) {
      if (stillMissing.includes(newAccount)) {
        throw new Error("The envelope is missing the new account's signature.");
      }
      throw new Error(
        `The envelope is missing required signatures: ${stillMissing.join(", ")}.`
      );
    }
    finalTransaction = after.transaction;
  }

  const finalInspection = inspectSponsoredOnboardingSignatures(
    workingDraft,
    finalTransaction.toXDR(),
    currentPassphrase()
  );
  if (!finalInspection.valid) {
    if (!finalInspection.hashMatches) {
      throw new Error(
        "The signed envelope does not match this sponsorship transaction."
      );
    }
    if (finalInspection.missingSigners.includes(newAccount)) {
      throw new Error("The envelope is missing the new account's signature.");
    }
    throw new Error(
      `The envelope is missing required signatures: ${finalInspection.missingSigners.join(", ")}.`
    );
  }

  const result = await submitSignedTransaction(finalTransaction, {
    label: "sponsorOnboarding",
    sourceAccount: sponsor,
    accountId: sponsor,
    bypassCoordinator: true,
  });

  return {
    hash: result.hash,
    newAccount,
    sponsor,
    confirmed: result.successful !== false,
    collectedSigners: requiredSigners,
    sequence: String(draftSponsorSequence),
  };
}

export const sponsorOnboardingWithFreighter = submitSponsoredOnboardingDraft;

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
  if (!verifyTransactionSignature(coSigned, newAccount)) {
    throw new Error(
      "The co-signed envelope is missing the new account's signature."
    );
  }

  const signed = await signWithFreighter(coSignedXdr, publicKey);
  if (!verifyTransactionSignature(signed, publicKey)) {
    throw new Error("Freighter did not return a valid sponsor signature.");
  }
  if (!verifyTransactionSignature(signed, newAccount)) {
    throw new Error(
      "The co-signed envelope is missing the new account's signature."
    );
  }
  if (signed.hash().toString("hex") !== expected.hash().toString("hex")) {
    throw new Error(
      "The co-signed envelope does not match this sponsorship transaction."
    );
  }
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
export async function extendCodeTTL(publicKey, wasmHash, extendTo, currentLedger, options = {}) {
  if (!wasmHash || !/^[0-9a-fA-F]{64}$/.test(wasmHash)) {
    throw new Error("Wasm hash must be exactly 64 hexadecimal characters.");
  }

  if (extendTo <= currentLedger) {
    throw new Error("TTL deadline must be in the future.");
  }

  const codeKey = StellarSdk.xdr.LedgerKey.contractCode(
    new StellarSdk.xdr.LedgerKeyContractCode({
      hash: hexToBytes(wasmHash),
    })
  );

  const sorobanData = new StellarSdk.SorobanDataBuilder().setReadOnly([codeKey]).build();

  const rebuild = async () => {
    const sourceAccount = await sorobanRpc.getAccount(publicKey);
    return new StellarSdk.TransactionBuilder(sourceAccount, {
      fee: resolveSorobanInclusionFee(options.feeOverride, StellarSdk.BASE_FEE),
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
  };
  const transaction = await rebuild();

  const submitted = await prepareSignSubmit(
    transaction,
    publicKey,
    "Code TTL extension",
    { ...options, rebuild, formKey: `code-ttl:${wasmHash}:${extendTo}` }
  );

  const result = { hash: submitted.hash, deadline: extendTo };
  if (submitted.chargedFee !== undefined) result.chargedFee = submitted.chargedFee;
  if (submitted.refund !== undefined) result.refund = submitted.refund;
  if (submitted.fee !== undefined) result.fee = submitted.fee;
  if (submitted.retried) result.retried = true;
  return result;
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
  if (!isBuilderAddress(trimmed)) {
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
