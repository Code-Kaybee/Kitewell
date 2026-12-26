import * as StellarSdk from "@stellar/stellar-sdk";
import {
  getFeeControls,
  getFeePerOperation,
  resolveSorobanInclusionFee,
} from "./feeSetting.js";
import {
  applyFeeMargins,
  assertFeeCeiling,
  buildMarginedSimulation,
  hasMaterialFeeChange,
  isInsufficientResourceError,
  isSimulationStale,
  parseTransactionResultFee,
} from "./simulationFees";
import {
  CONTRACT_ERROR_TABLES,
  decodeSorobanFailure,
  prepareSorobanTransaction,
  sorobanConfirmError,
  sorobanSimulateError,
} from "./sorobanErrorDecode";
import { rememberSignedSubmission } from "./inflightStore";
import { submitTransactionViaBackend } from "./api";
import { isBackendSubmitEnabled } from "./submitModeSetting";

/**
 * Generated client for `contracts/kitewell`.
 *
 * `KITEWELL_CONTRACT_SPEC` mirrors the contract's public interface — method
 * names, argument types, and result types — as produced by the Stellar CLI's
 * bindings generator for the contract spec. It is the single place the Lab
 * learns how to call the contract, so the hand-written invoke in the UI cannot
 * drift from the deployed contract unnoticed.
 *
 * The Rust contract remains the source of truth: `kitewellClient.test.js`
 * parses `contracts/kitewell/src/lib.rs` and fails when a contract method that
 * this client declares (or the Lab needs) has moved, changed arity, or gone.
 */

/** Read-only invokes need a funded-looking source; the zero address works. */
export const ZERO_ADDRESS =
  "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

const POLL_ATTEMPTS = 15;
const POLL_INTERVAL_MS = 2000;

/**
 * Contract spec subset used by the frontend.
 *
 * `args` are Soroban types from the contract's `#[contractimpl]` signatures and
 * `result` is the declared return type. `read: true` methods are simulated
 * only; the rest are signed invokes.
 */
export const KITEWELL_CONTRACT_SPEC = Object.freeze({
  contract: "kitewell",
  methods: Object.freeze({
    lab_name: { args: [], result: "string", read: true },
    builder_count: { args: [], result: "u32", read: true },
    get_builder: { args: ["address"], result: "Option<string>", read: true },
    removal_of: { args: ["address"], result: "Option<Removal>", read: true },
    get_admin: { args: [], result: "Option<address>", read: true },
    has_role: { args: ["address", "Role"], result: "bool", read: true },
    list_role_members: { args: ["Role", "u32", "u32"], result: "Vec<address>", read: true },
    register: { args: ["address", "string"], result: "Result<(), Error>", read: false },
    unregister: { args: ["address"], result: "Result<(), Error>", read: false },
    rename: { args: ["address", "string"], result: "Result<(), Error>", read: false },
    propose_admin: { args: ["address", "address"], result: "Result<(), Error>", read: false },
    accept_admin: { args: ["address"], result: "Result<(), Error>", read: false },
    set_paused: { args: ["address", "bool"], result: "Result<(), Error>", read: false },
    grant_role: { args: ["address", "address", "Role"], result: "Result<(), Error>", read: false },
    revoke_role: { args: ["address", "address", "Role"], result: "Result<(), Error>", read: false },
    pending_actions: { args: ["u32", "u32"], result: "Vec<PendingAction>", read: true },
    execute: { args: ["address", "u64"], result: "Result<(), Error>", read: false },
    cancel: { args: ["address", "u64"], result: "Result<(), Error>", read: false },
    moderate_remove: { args: ["address", "address", "u32"], result: "Result<(), Error>", read: false },
    lift_block: { args: ["address", "address"], result: "Result<(), Error>", read: false },
  }),
});

/**
 * Plain-language versions of the contract's `Error` enum
 * (`contracts/kitewell/src/lib.rs`).
 */
export const CONTRACT_ERROR_MESSAGES = Object.freeze(
  Object.fromEntries(
    Object.entries(CONTRACT_ERROR_TABLES.kitewell).map(([code, entry]) => [
      code,
      entry.message,
    ])
  )
);

/**
 * Turn a Soroban host error into a user-facing sentence.
 *
 * Existing callers keep this name. The sentence comes from the decoder so a
 * contract code, host error, or failed status all resolve the same way.
 */
export function describeContractError(error) {
  if (error?.decoded?.message) return error.decoded.message;
  const decoded = decodeSorobanFailure(error);
  return decoded.message || "Contract invoke failed.";
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Encode a native JS value as the ScVal the contract signature expects. */
function toScVal(type, value) {
  if (type === "address") {
    return StellarSdk.nativeToScVal(value, { type: "address" });
  }
  if (type === "bool") {
    return StellarSdk.nativeToScVal(Boolean(value), { type: "bool" });
  }
  if (type === "string") {
    return StellarSdk.nativeToScVal(value, { type: "string" });
  }
  if (type === "u32") {
    return StellarSdk.nativeToScVal(Number(value), { type: "u32" });
  }
  if (type === "u64") {
    return StellarSdk.nativeToScVal(BigInt(value), { type: "u64" });
  }
  if (type === "Role") {
    return StellarSdk.xdr.ScVal.scvVec([
      StellarSdk.xdr.ScVal.scvSymbol(String(value)),
    ]);
  }
  return StellarSdk.nativeToScVal(value);
}

/** Decode a contract return value, unwrapping Soroban `Option<T>`. */
function fromScVal(result, scVal) {
  if (!scVal) {
    if (result === "u32") return 0;
    if (result === "bool") return false;
    return null;
  }

  const native = StellarSdk.scValToNative(scVal);
  if (result.startsWith("Option<")) {
    // Option<T> arrives as an empty vec (None) or a one-element vec (Some).
    return Array.isArray(native) ? (native.length > 0 ? native[0] : null) : native;
  }
  if (result === "u32") return Number(native);
  if (result === "bool") return Boolean(native);
  return native;
}

function assertContractId(contractId) {
  if (!StellarSdk.StrKey.isValidContract(contractId)) {
    throw new Error("Contract ID must be a valid Soroban contract strkey (C…).");
  }
}

/**
 * Create a spec-driven client for one deployed Kitewell contract.
 *
 * @param {object} options
 * @param {string} options.contractId Deployed contract id (C…).
 * @param {string} options.networkPassphrase Passphrase used to build and
 *   submit invokes; required (from the captured network context).
 * @param {string} options.rpcUrl Soroban RPC URL; required (from the captured
 *   network context). No Testnet default is applied.
 * @param {object} [options.server] Injected Soroban RPC server (tests).
 * @param {string|number|bigint} [options.feeOverride] Optional inclusion fee
 *   override for contract calls (separate from the user's fee setting).
 * @param {object} [options.feeControls] Override margin/ceiling controls.
 * @param {number} [options.maxLedgerDrift] Ledger drift that forces a
 *   re-simulation before signing.
 */
export function createKitewellClient({
  contractId,
  networkPassphrase,
  rpcUrl,
  server,
  networkId = null,
  feeOverride = null,
  feeControls = {},
  maxLedgerDrift = 5,
} = {}) {
  assertContractId(contractId);
  if (!server && (typeof rpcUrl !== "string" || !rpcUrl.trim())) {
    throw new Error("An RPC URL from the active network context is required.");
  }
  if (typeof networkPassphrase !== "string" || !networkPassphrase.trim()) {
    throw new Error("A network passphrase from the active network context is required.");
  }

  const contract = new StellarSdk.Contract(contractId);
  const rpc = server || new StellarSdk.rpc.Server(rpcUrl);

  function controlsFor(override = {}) {
    return { ...getFeeControls(), ...feeControls, ...(override || {}) };
  }

  function inclusionFeeFor(override = null, controls = controlsFor()) {
    const chosen = override ?? feeOverride ?? controls.contractFee ?? null;
    return resolveSorobanInclusionFee(
      chosen,
      getFeePerOperation() ?? StellarSdk.BASE_FEE
    );
  }

  function buildTransaction(method, args, sourceAccount, timeout = 60, options = {}) {
    const spec = KITEWELL_CONTRACT_SPEC.methods[method];
    if (!spec) throw new Error(`Unknown Kitewell contract method: ${method}`);

    const scArgs = args.map((value, index) => toScVal(spec.args[index], value));
    const fee =
      options.fee ??
      (spec.read
        ? getFeePerOperation() ?? StellarSdk.BASE_FEE
        : inclusionFeeFor(options.feeOverride));

    return new StellarSdk.TransactionBuilder(sourceAccount, {
      fee,
      networkPassphrase,
    })
      .addOperation(contract.call(method, ...scArgs))
      .setTimeout(timeout)
      .build();
  }

  async function read(method, values = []) {
    const spec = KITEWELL_CONTRACT_SPEC.methods[method];
    if (!spec || !spec.read) {
      throw new Error(`Unknown Kitewell read method: ${method}`);
    }

    const source = new StellarSdk.Account(ZERO_ADDRESS, "0");
    const transaction = buildTransaction(method, values, source, 30);
    const simulation = await rpc.simulateTransaction(transaction);

    if (simulation.error) {
      throw sorobanSimulateError(simulation, {
        contractId,
        functionName: method,
      });
    }

    return fromScVal(spec.result, simulation.result?.retval ?? null);
  }

  /**
   * Sign and submit a state-changing invoke.
   *
   * @param {string} publicKey Source account that signs.
   * @param {string} method Contract method.
   * @param {unknown[]} args Arguments matching `KITEWELL_CONTRACT_SPEC`.
   * @param {(xdr: string) => Promise<object>} signer Returns a signed
   *   `StellarSdk.Transaction` for the prepared XDR.
   * @returns {Promise<{ hash: string, returnValue: unknown, confirmed: boolean }>}
   */
  async function invoke(publicKey, method, args, signer, invokeOptions = {}) {
    const spec = KITEWELL_CONTRACT_SPEC.methods[method];
    if (!spec || spec.read) {
      throw new Error(`Unknown Kitewell invoke method: ${method}`);
    }
    if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
      throw new Error("Connect a valid Freighter address first.");
    }

    const controls = controlsFor(invokeOptions.controls);
    const maxFee = invokeOptions.maxFee ?? controls.maxFee;
    const drift = invokeOptions.maxLedgerDrift ?? maxLedgerDrift;
    const consumedSequences = new Set();
    let marginBoost = 0;
    let retried = false;
    let lastFailure = null;
    let currentTransaction;
    const providedState =
      invokeOptions.simulation &&
      (invokeOptions.simulation.simulation || invokeOptions.simulation.margined)
        ? invokeOptions.simulation
        : invokeOptions.simulation
          ? { simulation: invokeOptions.simulation, margined: invokeOptions.margined }
          : null;
    let simulationState = providedState
      ? {
          simulation: providedState.simulation,
          margined: providedState.margined,
          formKey: providedState.formKey ?? invokeOptions.formKey ?? null,
          ledger:
            providedState.ledger ??
            providedState.simulation?.latestLedger ??
            providedState.simulation?.ledger ??
            null,
        }
      : null;
    let previousMargined =
      invokeOptions.previousSimulation?.margined ??
      invokeOptions.previousSimulation ??
      simulationState?.margined ??
      null;

    const sequenceOf = (transaction) => {
      try {
        return String(transaction.sequenceNumber());
      } catch {
        return transaction.sequence != null ? String(transaction.sequence) : null;
      }
    };
    const isConsumed = (sequence) => {
      if (!sequence) return false;
      const next = BigInt(sequence);
      for (const used of consumedSequences) {
        if (next <= BigInt(used)) return true;
      }
      return false;
    };
    const build = async () => {
      const sourceAccount = await rpc.getAccount(publicKey);
      return buildTransaction(method, args, sourceAccount, 60, {
        feeOverride: invokeOptions.feeOverride,
      });
    };
    const retryWithFreshSequence = async () => {
      retried = true;
      marginBoost = Math.max(50, marginBoost + 50);
      simulationState = null;
      if (typeof invokeOptions.rebuild === "function") {
        currentTransaction = await invokeOptions.rebuild(publicKey);
      } else {
        currentTransaction = await build();
      }
    };
    const latestLedger = async () => {
      if (invokeOptions.latestLedger !== undefined) return invokeOptions.latestLedger;
      if (typeof rpc.getLatestLedger === "function") {
        try {
          const ledger = await rpc.getLatestLedger();
          return ledger?.sequence ?? null;
        } catch {
          /* staleness check is best-effort */
        }
      }
      return null;
    };

    currentTransaction = await build();

    attempts: for (let attempt = 0; attempt < 2; attempt += 1) {
      const instructionMarginPercent = Math.min(
        100,
        (invokeOptions.instructionMarginPercent ?? controls.instructionMarginPercent) +
          marginBoost
      );
      const resourceMarginPercent = Math.min(
        100,
        (invokeOptions.resourceMarginPercent ?? controls.resourceMarginPercent) +
          marginBoost
      );

      let state = null;
      try {
        const stale =
          !simulationState ||
          !simulationState.margined ||
          (invokeOptions.formKey &&
            simulationState.formKey !== invokeOptions.formKey) ||
          isSimulationStale(
            simulationState?.simulation,
            await latestLedger(),
            drift
          );
        if (attempt > 0 || stale) {
          let simulation;
          if (typeof rpc.simulateTransaction === "function") {
            simulation = await rpc.simulateTransaction(currentTransaction);
          }
          if (simulation?.error && isInsufficientResourceError(simulation.error)) {
            const error = new Error(String(simulation.error));
            error.code = "INSUFFICIENT_RESOURCES";
            throw error;
          }
          if (simulation && !simulation.error) {
            const margined = applyFeeMargins(simulation, {
              inclusionFee: currentTransaction.fee,
              instructionMarginPercent,
              resourceMarginPercent,
              networkLimits: invokeOptions.networkLimits,
              readOnly: false,
            });
            if (margined.error) {
              if (isInsufficientResourceError(margined.error)) {
                const error = new Error(String(margined.error));
                error.code = "INSUFFICIENT_RESOURCES";
                throw error;
              }
            } else {
              if (
                attempt === 0 &&
                previousMargined &&
                hasMaterialFeeChange(
                  previousMargined,
                  margined,
                  invokeOptions.materialChangeOptions
                ) &&
                !invokeOptions.confirmMaterialChange
              ) {
                let confirmed = false;
                if (typeof invokeOptions.confirmFeeChange === "function") {
                  confirmed = await invokeOptions.confirmFeeChange(
                    previousMargined,
                    margined
                  );
                }
                if (!confirmed) {
                  const error = new Error(
                    `The simulated fee changed materially (${previousMargined.totalFee} to ${margined.totalFee} stroops). Confirm the new fee before signing.`
                  );
                  error.code = "FEE_CHANGED";
                  error.previousFee = previousMargined;
                  error.newFee = margined;
                  throw error;
                }
              }
              state = {
                simulation,
                margined,
                ledger:
                  simulation.latestLedger ?? simulation.ledger ?? null,
                formKey: invokeOptions.formKey ?? null,
              };
              simulationState = state;
              previousMargined = margined;
            }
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
            (tx) => rpc.prepareTransaction(tx),
            currentTransaction,
            { contractId, functionName: method }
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

      assertFeeCeiling(prepared.fee, maxFee);

      const preparedSequence = sequenceOf(prepared);
      if (isConsumed(preparedSequence)) {
        const error = new Error(
          `Transaction sequence ${preparedSequence} was already consumed. Build a fresh transaction with a new account sequence before retrying.`
        );
        error.code = "SEQUENCE_REUSED";
        throw error;
      }

      const signed = await signer(prepared.toXDR());
      rememberSignedSubmission(signed, {
        label: method,
        fingerprint: `${method}:${JSON.stringify(args)}`,
        sourceAccount: publicKey,
        networkPassphrase,
      });

      let sendResult = null;
      try {
        if (isBackendSubmitEnabled() && networkId) {
          try {
            const record = await submitTransactionViaBackend(signed.toXDR(), networkId);
            if (record.state === "failed") {
              throw new Error(
                `Contract invoke rejected by the network. Tx hash: ${record.hash}`
              );
            }
            sendResult = {
              hash: record.hash,
              status: record.state === "success" ? "SUCCESS" : "PENDING",
            };
          } catch (error) {
            if (!error?.backendUnreachable) throw error;
            sendResult = null;
          }
        }
        if (!sendResult) sendResult = await rpc.sendTransaction(signed);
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
        const error = new Error(
          `Contract invoke rejected by the network. Tx hash: ${sendResult.hash}`
        );
        error.decoded = decodeSorobanFailure(
          {
            error: sendResult.errorResult || sendResult.error || error.message,
            resultXdr: sendResult.errorResultXdr || sendResult.resultXdr,
            diagnosticEvents: sendResult.diagnosticEvents,
            phase: "confirm",
            contractId,
            functionName: method,
          }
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
          lastFailure = error;
          await retryWithFreshSequence();
          continue attempts;
        }
        throw error;
      }
      if (preparedSequence) consumedSequences.add(preparedSequence);

      if (typeof rpc.getTransaction !== "function") {
        const result = {
          hash: sendResult.hash,
          returnValue: null,
          confirmed: false,
        };
        if (retried) result.retried = true;
        return result;
      }

      // RPC submission is asynchronous: poll getTransaction until applied.
      for (let poll = 0; poll < POLL_ATTEMPTS; poll += 1) {
        const status = await rpc.getTransaction(sendResult.hash);
        if (status.status === "SUCCESS") {
          const { chargedFee, refund } = parseTransactionResultFee(status);
          const result = {
            hash: sendResult.hash,
            returnValue: status.returnValue
              ? StellarSdk.scValToNative(status.returnValue)
              : null,
            confirmed: true,
          };
          if (chargedFee !== null) result.chargedFee = chargedFee;
          if (refund !== null) result.refund = refund;
          if (chargedFee !== null || refund !== null) {
            result.fee = { chargedFee, refund };
          }
          if (retried) result.retried = true;
          return result;
        }
        if (status.status === "FAILED") {
          const failure = sorobanConfirmError(
            "Contract invoke",
            sendResult.hash,
            status
          );
          if (
            attempt === 0 &&
            (isInsufficientResourceError(status) ||
              isInsufficientResourceError(failure))
          ) {
            lastFailure = failure;
            await retryWithFreshSequence();
            continue attempts;
          }
          throw failure;
        }
        await sleep(POLL_INTERVAL_MS);
      }

      // Still pending after the polling window; the tx may land shortly.
      const result = {
        hash: sendResult.hash,
        returnValue: null,
        confirmed: false,
      };
      if (retried) result.retried = true;
      return result;
    }
    throw lastFailure || new Error("Contract invoke failed.");
  }

  return {
    contractId,
    spec: KITEWELL_CONTRACT_SPEC,

    labName: () => read("lab_name"),
    builderCount: () => read("builder_count"),
    getBuilder: (address) => read("get_builder", [address]),
    removalOf: (address) => read("removal_of", [address]),
    getAdmin: () => read("get_admin"),

    /**
     * Read every value the Lab tab renders in one parallel round.
     *
     * @param {string|null} viewerAddress Address whose registration to show.
     */
    async readState(viewerAddress) {
      const viewer = viewerAddress || ZERO_ADDRESS;
      const [labName, builderCount, builder, admin] = await Promise.all([
        read("lab_name"),
        read("builder_count"),
        read("get_builder", [viewer]),
        read("get_admin"),
      ]);

      return { labName, builderCount, builder, paused: false, admin };
    },

    register: (publicKey, name, signer, options) =>
      invoke(publicKey, "register", [publicKey, name], signer, options),
    unregister: (publicKey, signer, options) =>
      invoke(publicKey, "unregister", [publicKey], signer, options),
    rename: (publicKey, newName, signer, options) =>
      invoke(publicKey, "rename", [publicKey, newName], signer, options),
    proposeAdmin: (admin, newAdmin, signer, options) =>
      invoke(admin, "propose_admin", [admin, newAdmin], signer, options),
    acceptAdmin: (newAdmin, signer, options) =>
      invoke(newAdmin, "accept_admin", [newAdmin], signer, options),
    setPaused: (admin, paused, signer, options) =>
      invoke(admin, "set_paused", [admin, paused], signer, options),
    grantRole: (admin, address, role, signer, options) =>
      invoke(admin, "grant_role", [admin, address, role], signer, options),
    revokeRole: (admin, address, role, signer, options) =>
      invoke(admin, "revoke_role", [admin, address, role], signer, options),
    pendingActions: (start = 0, limit = 50) =>
      read("pending_actions", [start, limit]),
    execute: (caller, id, signer, options) =>
      invoke(caller, "execute", [caller, id], signer, options),
    cancel: (admin, id, signer, options) =>
      invoke(admin, "cancel", [admin, id], signer, options),
    moderateRemove: (moderator, address, reason, signer, options) =>
      invoke(moderator, "moderate_remove", [moderator, address, reason], signer, options),
    liftBlock: (caller, address, signer, options) =>
      invoke(caller, "lift_block", [caller, address], signer, options),
  };
}
