/**
 * Decode Soroban simulation errors and failed transaction statuses.
 *
 * Contract calls fail as a host string, a result XDR, or a diagnostic event
 * list. This module turns those inputs into one structured value so the Lab
 * can show a short sentence and keep the raw diagnostics behind a disclosure.
 */

import * as StellarSdk from "@stellar/stellar-sdk";
import { Buffer } from "buffer";

/** Per-contract error tables. Kitewell codes match `contracts/kitewell/src/lib.rs`. */
export const CONTRACT_ERROR_TABLES = Object.freeze({
  kitewell: Object.freeze({
    1: Object.freeze({ name: "EmptyName", message: "Enter a builder name to register." }),
    2: Object.freeze({ name: "AlreadyInit", message: "This contract has already been initialised." }),
    3: Object.freeze({
      name: "NotAdmin",
      message: "Only the lab admin can do that. The transaction was not submitted.",
    }),
    4: Object.freeze({
      name: "Paused",
      message: "Registration is paused by the lab admin. Unpause it to register.",
    }),
    5: Object.freeze({ name: "NoPendingAdmin", message: "There is no pending admin to accept." }),
    6: Object.freeze({
      name: "NotRegistered",
      message: "This builder is not registered, so there is nothing to remove.",
    }),
    7: Object.freeze({
      name: "AlreadyHasRole",
      message: "That address already holds this role.",
    }),
    8: Object.freeze({
      name: "RoleNotHeld",
      message: "That address does not hold this role.",
    }),
    9: Object.freeze({
      name: "LastAdmin",
      message: "The last admin cannot revoke its own Admin role.",
    }),
    10: Object.freeze({
      name: "Blocked",
      message: "This address was removed by a moderator and cannot register until the block is lifted.",
    }),
    11: Object.freeze({
      name: "NotBlocked",
      message: "This address does not have an active moderator block.",
    }),
    12: Object.freeze({
      name: "TooEarly",
      message: "This action cannot be executed yet. Wait until the delay has elapsed.",
    }),
    13: Object.freeze({
      name: "Expired",
      message: "This queued action has expired and can no longer be executed.",
    }),
    14: Object.freeze({ name: "UnknownAction", message: "That queued action does not exist." }),
    15: Object.freeze({
      name: "InvalidDelay",
      message: "The delay must be between 720 and 120960 ledgers.",
    }),
  }),
});

const CATEGORY_SENTENCES = Object.freeze({
  auth: "The contract call is missing a required authorization.",
  budget: "The contract call exceeded its resource budget.",
  storage: "The contract call failed while reading or writing ledger storage.",
  archived: "A ledger entry this call needs is archived and must be restored.",
  host: "The contract call failed on the host.",
});

function textOf(value) {
  if (value == null || typeof value === "function") return "";
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.message || String(value);
  if (typeof value === "object") {
    return (
      textOf(value.error) ||
      textOf(value.message) ||
      textOf(value.result) ||
      ""
    );
  }
  return String(value);
}

function contractIdOf(value) {
  if (!value) return null;
  if (typeof value === "string") {
    if (StellarSdk.StrKey.isValidContract(value)) return value;
    return null;
  }
  try {
    if (typeof value.contractId === "function") {
      const raw = value.contractId();
      return StellarSdk.StrKey.encodeContract(raw);
    }
    if (value.contractId) return contractIdOf(value.contractId);
  } catch {
    return null;
  }
  return null;
}

function nativeOf(value) {
  if (value == null) return null;
  if (typeof value !== "object" || typeof value.switch !== "function") return value;
  try {
    return StellarSdk.scValToNative(value);
  } catch {
    return null;
  }
}

function symbolName(value) {
  const native = nativeOf(value);
  if (typeof native === "string") return native;
  if (typeof value === "string") return value;
  return null;
}

/**
 * RPC responses parsed by the SDK hold `xdr.DiagnosticEvent` instances, whose
 * fields are methods. Base64 strings are parsed first. Plain objects pass
 * through unchanged.
 */
function plainDiagnostic(entry) {
  let value = entry;
  if (typeof value === "string") {
    try {
      value = StellarSdk.xdr.DiagnosticEvent.fromXDR(value, "base64");
    } catch {
      return {};
    }
  }
  if (!value || typeof value.event !== "function") return value;
  try {
    const event = value.event();
    let contractId = null;
    try {
      const raw = event.contractId?.();
      if (raw) contractId = StellarSdk.StrKey.encodeContract(raw);
    } catch {
      contractId = null;
    }
    const body = event.body().v0();
    return {
      inSuccessfulContractCall: Boolean(value.inSuccessfulContractCall()),
      event: { contractId, topics: body.topics(), data: body.data() },
    };
  } catch {
    return {};
  }
}

/** A 32-byte contract hash (the `fn_call` topic) as a C… strkey. */
function contractFromBytes(value) {
  if (!(value instanceof Uint8Array) || value.length !== 32) return null;
  try {
    return StellarSdk.StrKey.encodeContract(Buffer.from(value));
  } catch {
    return null;
  }
}

/** Turn one diagnostic event into a readable row. */
export function decodeDiagnosticEvent(input) {
  const entry = plainDiagnostic(input);
  const event = entry?.event ?? entry ?? {};
  const topics = Array.isArray(event.topic)
    ? event.topic.map((topic) => nativeOf(topic) ?? symbolName(topic) ?? String(topic))
    : Array.isArray(event.topics)
      ? event.topics.map((topic) => nativeOf(topic) ?? topic)
      : [];
  const data = event.value !== undefined ? nativeOf(event.value) : nativeOf(event.data) ?? event.data ?? null;
  return {
    contractId: contractIdOf(event) || contractIdOf(entry) || null,
    topics,
    data,
    inSuccessfulContractCall: Boolean(entry?.inSuccessfulContractCall),
  };
}

function errorCodeFromNative(value) {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (value && typeof value === "object") {
    // scValToNative gives { type: "system" } for host errors: not a contract code.
    if (value.type !== undefined && value.type !== "contract") return null;
    if (Number.isInteger(value.code)) return value.code;
    if (Number.isInteger(value.value)) return value.value;
    if (value.contract != null) return errorCodeFromNative(value.contract);
  }
  return null;
}

function contractErrorFromEvent(row) {
  const topics = row.topics || [];
  const joined = topics.map((topic) => String(topic)).join(" ");
  const fromText = joined.match(/Error\(Contract,\s*#(\d+)\)/i);
  if (fromText) return Number(fromText[1]);

  for (const topic of topics) {
    const code = errorCodeFromNative(topic);
    if (code != null && (String(topics[0]).toLowerCase() === "error" || topics.length > 1)) {
      if (String(topics[0]).toLowerCase() === "error") return code;
    }
  }

  const dataCode = errorCodeFromNative(row.data);
  if (dataCode != null && String(topics[0] || "").toLowerCase() === "error") return dataCode;
  return null;
}

function functionFromEvent(row) {
  const topics = row.topics || [];
  if (String(topics[0] || "").toLowerCase() !== "fn_call") return null;
  // A real fn_call event carries the function name as the third topic.
  if (typeof topics[2] === "string") return topics[2];
  const data = row.data;
  if (typeof data === "string") return data;
  if (Array.isArray(data) && typeof data[0] === "string") return data[0];
  return null;
}

/**
 * Walk diagnostic events and keep the innermost contract call that failed.
 *
 * `fn_call` / `fn_return` events form the call stack. The last contract error
 * is attributed to the contract at the top of that stack.
 */
function innermostFromDiagnostics(events) {
  const rows = (events || []).map(decodeDiagnosticEvent);
  const stack = [];
  let found = null;

  for (const row of rows) {
    const head = String(row.topics?.[0] || "").toLowerCase();
    if (head === "fn_call") {
      stack.push({
        // On a real fn_call event the callee is the second topic; the event's
        // own contract id is the caller.
        contractId:
          contractFromBytes(row.topics[1]) ||
          row.contractId ||
          (typeof row.topics[1] === "string" ? row.topics[1] : null),
        functionName: functionFromEvent(row),
      });
      continue;
    }
    if (head === "fn_return") {
      stack.pop();
      continue;
    }

    const code = contractErrorFromEvent(row);
    if (code == null) continue;
    const frame = stack[stack.length - 1] || {};
    found = {
      code,
      contractId: row.contractId || frame.contractId || null,
      functionName: frame.functionName || null,
    };
  }

  return { rows, found };
}

function categoryFromText(text) {
  const value = String(text || "");
  if (/Error\(Contract,\s*#\d+\)/i.test(value)) return "contract";
  if (/archiv/i.test(value) || /restore.*(entry|footprint)|entry.*archiv/i.test(value)) {
    return "archived";
  }
  if (/budget|cpu.?limit|memory.?limit|exceeded.?limit|resource.?limit/i.test(value)) {
    return "budget";
  }
  if (/auth|authori[sz]ation|Unauthorized|Error\(Auth/i.test(value)) return "auth";
  if (/storage|footprint|ledger.?entry|MissingValue/i.test(value)) return "storage";
  if (/unreachable|trap/i.test(value)) return "host";
  return value ? "host" : "host";
}

function codeFromText(text) {
  const match = String(text || "").match(/Error\(Contract,\s*#(\d+)\)/i);
  return match ? Number(match[1]) : null;
}

function contractMessage(code, contractName = "kitewell") {
  const table = CONTRACT_ERROR_TABLES[contractName] || {};
  const known = table[code];
  if (known) return known.message;
  return `The contract failed with error code ${code}.`;
}

function sentenceFor(category, code, contractName) {
  if (category === "contract" && code != null) return contractMessage(code, contractName);
  return CATEGORY_SENTENCES[category] || CATEGORY_SENTENCES.host;
}

function resultCodeFromXdr(resultXdr) {
  if (!resultXdr) return { ok: true, code: null, text: "" };
  try {
    const parsed =
      typeof resultXdr === "string"
        ? StellarSdk.xdr.TransactionResult.fromXDR(resultXdr, "base64")
        : resultXdr;
    const result = parsed.result?.() ?? parsed.result;
    const name = result?.switch?.().name || "";
    const operations = typeof result?.results === "function" ? result.results() : [];
    const first = operations?.[0];
    const inner = first?.tr?.() ?? first?.tr;
    const host = inner?.invokeHostFunctionResult?.() ?? inner?.invokeHostFunctionResult;
    const hostName = host?.switch?.().name || "";
    return { ok: true, code: hostName || name, text: hostName || name };
  } catch {
    return { ok: false, code: null, text: "" };
  }
}

function categoryFromResultCode(code) {
  if (!code) return null;
  if (/EntryArchived/i.test(code)) return "archived";
  if (/ResourceLimitExceeded/i.test(code)) return "budget";
  if (/Trapped/i.test(code)) return "host";
  return null;
}

function diagnosticList(input) {
  if (Array.isArray(input?.diagnosticEvents)) return input.diagnosticEvents;
  if (Array.isArray(input?.diagnosticEventsXdr)) return input.diagnosticEventsXdr;
  if (Array.isArray(input?.events)) return input.events;
  return [];
}

function resultXdrOf(input) {
  return input?.resultXdr || input?.result_xdr || input?.errorResultXdr || null;
}

/**
 * True when a failed status carries result XDR, diagnostics, or an error
 * string the decoder can read. A bare `{ status: "FAILED" }` does not.
 */
export function hasSorobanFailureEvidence(status) {
  if (!status || typeof status !== "object") return false;
  if (resultXdrOf(status)) return true;
  if (diagnosticList(status).length > 0) return true;
  return Boolean(status.error);
}

/**
 * Decode a simulation error or a failed transaction status.
 *
 * @param {unknown} input Error, host string, or RPC status object.
 * @param {{ contractName?: string }} [options]
 */
export function decodeSorobanFailure(input, options = {}) {
  const contractName = options.contractName || "kitewell";
  const source = input && typeof input === "object" ? input : { error: input };
  const text = [...new Set(
    [textOf(input), textOf(source.error), textOf(source.message)].filter(Boolean)
  )].join("\n");

  const events = diagnosticList(source);
  const { rows, found } = innermostFromDiagnostics(events);
  const xdr = resultCodeFromXdr(resultXdrOf(source));
  const textCode = codeFromText(text);
  const code = found?.code ?? textCode;
  let category = code != null ? "contract" : categoryFromText(text);

  if (code == null) {
    const fromXdr = categoryFromResultCode(xdr.code);
    if (fromXdr) category = fromXdr;
    if (!xdr.ok && resultXdrOf(source)) category = "host";
  }

  if (!text && !found && events.length === 0 && !xdr.code) {
    category = "host";
  }

  const trapped = /unreachable|trap/i.test(text) || /Trapped/i.test(xdr.code || "");
  let message = sentenceFor(category, code, contractName);
  if (category === "host" && trapped && code == null) {
    message = "The contract trapped before returning an error value.";
  } else if (category === "host" && !xdr.ok && resultXdrOf(source) && !text) {
    message = "The transaction result could not be read.";
  } else if (category === "host" && text && code == null && !trapped) {
    // Keep an unknown host string visible when no tighter category matched
    // and the text is already a short failure sentence.
    if (categoryFromText(text) === "host" && text.length < 180 && !/Error\(/.test(text)) {
      message = text;
    }
  }

  if (source.phase === "simulate" && category === "budget") {
    message = "The simulation exceeded the resource budget.";
  }
  if (source.phase === "confirm" && category === "budget") {
    message = "The contract call exceeded its resource budget while it was applied.";
  }

  return {
    category,
    code: code ?? null,
    contractId: found?.contractId || source.contractId || null,
    functionName: found?.functionName || source.functionName || null,
    message,
    diagnostics: rows,
  };
}

/**
 * Build an Error that carries the decoded Soroban failure.
 *
 * @param {unknown} source
 * @param {{ hash?: string, phase?: string, contractId?: string, functionName?: string }} [extras]
 */
export function decodedSorobanError(source, extras = {}) {
  if (source?.decoded) return source;
  const payload =
    source && typeof source === "object" && !(source instanceof Error)
      ? { ...source, ...extras }
      : {
          error: source,
          message: source?.message,
          diagnosticEvents: source?.diagnosticEvents || source?.events,
          resultXdr: source?.resultXdr || source?.result_xdr || source?.errorResultXdr,
          ...extras,
        };
  const decoded = decodeSorobanFailure(payload);
  const error = new Error(decoded.message);
  error.decoded = decoded;
  error.phase = extras.phase || source?.phase || null;
  if (extras.hash) error.hash = extras.hash;
  if (source instanceof Error) error.cause = source;
  return error;
}

/**
 * Decode a failed simulation and throw an error that carries the result.
 *
 * @param {unknown} simulation Simulation response or thrown error.
 * @param {{ contractId?: string, functionName?: string }} [extras]
 */
export function sorobanSimulateError(simulation, extras = {}) {
  const source =
    simulation && typeof simulation === "object" && !(simulation instanceof Error)
      ? { ...simulation, phase: "simulate", ...extras }
      : simulation;
  return decodedSorobanError(source, { phase: "simulate", ...extras });
}

/**
 * Prepare a Soroban transaction and decode a simulation failure.
 *
 * @param {(transaction: object) => Promise<object>} prepare
 * @param {object} transaction
 * @param {{ contractId?: string, functionName?: string }} [extras]
 */
export async function prepareSorobanTransaction(prepare, transaction, extras = {}) {
  try {
    return await prepare(transaction);
  } catch (err) {
    if (err?.decoded) throw err;
    throw decodedSorobanError(err, { phase: "simulate", ...extras });
  }
}

/**
 * Build the error thrown when `getTransaction` reports `FAILED`.
 *
 * A status with result XDR or diagnostic events uses the decoded sentence.
 * A bare failed status keeps the previous hash-tagged label so callers that
 * only know the transaction failed still see which call and hash failed.
 *
 * @param {string} label
 * @param {string} hash
 * @param {object} status
 */
export function sorobanConfirmError(label, hash, status) {
  const error = decodedSorobanError(
    { ...(status || {}), phase: "confirm" },
    { hash, phase: "confirm" }
  );
  error.message = hasSorobanFailureEvidence(status)
    ? `${error.decoded.message} Tx hash: ${hash}`
    : `${label} failed on-chain. Tx hash: ${hash}`;
  return error;
}
