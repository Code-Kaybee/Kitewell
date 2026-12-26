import * as StellarSdk from "@stellar/stellar-sdk";
import { isValidStellarAddress } from "./addressValidate.js";
import { parsePaginationParams, MAX_CURSOR_LENGTH } from "./paginationParams.js";
import { PaginationError } from "./paginationParamsErrors.js";
import { resolveRequestNetwork } from "./networkConfig.js";
import { formatErrorResponse } from "./errorResponseShape.js";

/**
 * Declarative description of every backend route and its parameters.
 *
 * The route table is plain data so a documentation or spec generator can read
 * it. It also drives validation: unknown query parameters are rejected with
 * `400` and the shared error shape, and every parameter is converted to a
 * typed value before a handler sees it.
 */
export const ROUTE_SCHEMAS = Object.freeze([
  route("health", "GET", "/health"),
  route("network", "GET", "/api/network", { query: { network: { type: "network" } } }),
  route("sponsorReadiness", "GET", "/api/sponsor/readiness"),
  route("sponsorChallenge", "GET", "/api/sponsor/challenge/:subject", {
    pathParams: { subject: { type: "string", minLength: 1, maxLength: 200 } },
  }),
  route("sponsorSession", "POST", "/api/sponsor/session"),
  route("sponsorFeeBump", "POST", "/api/sponsor/fee-bump"),
  route("registry", "GET", "/api/registry", { query: { network: { type: "network" } } }),
  route("registryBuilders", "GET", "/api/registry/builders", {
    query: {
      network: { type: "network" },
      start: { type: "integer", min: 0, max: 0xffffffff, default: 0, label: "start" },
      limit: { type: "integer", min: 1, max: 50, default: 10, label: "limit" },
    },
  }),
  route("registryBuilder", "GET", "/api/registry/builders/:address", {
    // A builder may be a contract account (a passkey account), so C-addresses are valid here.
    pathParams: { address: { type: "address", allowContract: true } },
    query: { network: { type: "network" } },
  }),
  route("account", "GET", "/api/account/:address", {
    pathParams: { address: { type: "address" } },
    query: { network: { type: "network" } },
  }),
  route("accounts", "GET", "/api/accounts", {
    // The handler checks the count and each address, per address.
    query: { addresses: { type: "string" }, network: { type: "network" } },
  }),
  route("payments", "GET", "/api/payments/:address", {
    pathParams: { address: { type: "address" } },
    query: {
      network: { type: "network" },
      limit: { type: "paginationLimit", minLimit: 1, maxLimit: 50, defaultLimit: 15 },
      cursor: { type: "cursor" },
    },
  }),
  route("registryEvents", "GET", "/api/registry/events", {
    query: {
      limit: { type: "paginationLimit", minLimit: 1, maxLimit: 200, defaultLimit: 50 },
      cursor: { type: "cursor", allowColon: true },
      kind: { type: "string", minLength: 1, maxLength: 64 },
      address: { type: "address" },
    },
  }),
  route("streamAccount", "GET", "/api/stream/account/:address", {
    pathParams: { address: { type: "address" } },
    query: {
      network: { type: "network" },
      types: { type: "streamTypes" },
      cursor: { type: "streamCursor" },
    },
  }),
]);

function route(id, method, path, extra = {}) {
  return Object.freeze({
    id,
    method,
    path,
    pathParams: Object.freeze(extra.pathParams || {}),
    query: Object.freeze(extra.query || {}),
    unknownQuery: "reject",
  });
}

const CURSOR_CHARS = /^[A-Za-z0-9._:-]+$/;
const STREAM_CURSOR = /^\d+(?:-\d+)?$/;
const STREAM_TYPES = ["payments", "effects"];

/**
 * Validate and parse one request against a route in {@link ROUTE_SCHEMAS}.
 *
 * On success returns `{ params, query, network }` where `params` are the path
 * parameters, `query` has typed query values, and `network` is the resolved
 * network preset (or `null` when the route has no network parameter). On
 * failure sends a `400` with `{ error: { code, message } }` and returns `null`.
 */
export function validateRouteRequest(routeId, req, res) {
  const schema = ROUTE_SCHEMAS.find((entry) => entry.id === routeId);
  if (!schema) throw new Error(`Unknown route schema: ${routeId}`);

  const queryInput = req.query && typeof req.query === "object" ? req.query : {};

  // Unknown query parameters are rejected, one rule for every route.
  for (const key of Object.keys(queryInput)) {
    if (!Object.hasOwn(schema.query, key)) {
      sendInvalid(res, "unknown_query", `Unknown query parameter "${clip(key)}"`);
      return null;
    }
  }
  for (const [key, value] of Object.entries(queryInput)) {
    if (Array.isArray(value) || (value !== undefined && typeof value !== "string")) {
      sendInvalid(res, "invalid_query", `Query parameter "${key}" must be a single string`);
      return null;
    }
  }

  const params = {};
  for (const [name, spec] of Object.entries(schema.pathParams)) {
    try {
      params[name] = parseValue(spec, req.params?.[name], name);
    } catch (error) {
      sendInvalid(res, error.code || "invalid_parameter", error.message);
      return null;
    }
  }

  const query = {};
  let network = null;
  try {
    // Resolve the network once so every route reports the same error.
    if (Object.hasOwn(schema.query, "network")) {
      const requested = queryInput.network ?? req.get("x-kitewell-network");
      try {
        network = resolveRequestNetwork(requested);
      } catch (error) {
        throw validationError("unsupported_network", error.message);
      }
      query.network = network.network;
    }
    for (const [name, spec] of Object.entries(schema.query)) {
      if (name === "network") continue;
      query[name] = parseValue(spec, queryInput[name], name);
    }
    if (Object.hasOwn(schema.query, "cursor") && query.cursor) {
      const allowColon = schema.query.cursor.allowColon === true;
      const pattern = allowColon ? CURSOR_CHARS : /^[A-Za-z0-9._-]+$/;
      if (!pattern.test(query.cursor)) {
        throw validationError("invalid_cursor", "cursor contains unsupported characters");
      }
    }
  } catch (error) {
    if (error instanceof PaginationError) {
      const message = error.code === "invalid_cursor" ? "Invalid cursor" : error.message;
      sendInvalid(res, error.code, message);
      return null;
    }
    if (error?.code === "unsupported_network") {
      sendInvalid(res, "unsupported_network", error.message);
      return null;
    }
    sendInvalid(res, error.code || "invalid_parameter", error.message);
    return null;
  }

  return { params, query, network };
}

function parseValue(spec, raw, name) {
  if (raw === undefined || raw === null || raw === "") {
    if (spec.type === "paginationLimit") return spec.defaultLimit;
    if (spec.type === "integer") return spec.default;
    if (spec.type === "network") return null;
    if (spec.type === "cursor" || spec.type === "streamCursor") return null;
    if (spec.type === "streamTypes") return "payments,effects";
    if (spec.type === "address") return null;
    return null;
  }
  if (typeof raw !== "string") {
    throw validationError("invalid_parameter", `Invalid ${name}`);
  }

  switch (spec.type) {
    case "address": {
      if (spec.allowContract && StellarSdk.StrKey.isValidContract(raw)) return raw;
      // Use the shared format check first, then confirm the StrKey checksum.
      if (!isValidStellarAddress(raw) || !StellarSdk.StrKey.isValidEd25519PublicKey(raw)) {
        throw validationError("invalid_address", "Invalid Stellar public key");
      }
      return raw;
    }
    case "network":
      return raw;
    case "paginationLimit": {
      // parsePaginationParams handles bounds, defaults and integer parsing.
      const parsed = parsePaginationParams({ limit: raw }, {
        minLimit: spec.minLimit,
        maxLimit: spec.maxLimit,
        defaultLimit: spec.defaultLimit,
      });
      return parsed.limit;
    }
    case "cursor":
    case "streamCursor": {
      const parsed = parsePaginationParams({ cursor: raw });
      if (!parsed.cursor) return null;
      if (parsed.cursor.length > MAX_CURSOR_LENGTH) {
        throw validationError("invalid_cursor", "Invalid cursor");
      }
      if (spec.type === "streamCursor" && !STREAM_CURSOR.test(parsed.cursor)) {
        throw validationError("invalid_cursor", "Invalid cursor");
      }
      return parsed.cursor;
    }
    case "integer": {
      if (!/^(0|[1-9]\d*)$/.test(raw)) {
        throw validationError("invalid_parameter", `Invalid ${spec.label || name}`);
      }
      const value = Number(raw);
      if (!Number.isSafeInteger(value) || value < spec.min || value > spec.max) {
        throw validationError("invalid_parameter", `Invalid ${spec.label || name}`);
      }
      return value;
    }
    case "streamTypes": {
      const types = raw.split(",");
      if (
        types.length === 0 ||
        new Set(types).size !== types.length ||
        types.some((type) => !STREAM_TYPES.includes(type))
      ) {
        throw validationError("invalid_parameter", "Invalid stream types");
      }
      return raw;
    }
    case "string": {
      if (spec.minLength != null && raw.length < spec.minLength) {
        throw validationError("invalid_parameter", `Invalid ${name}`);
      }
      if (spec.maxLength != null && raw.length > spec.maxLength) {
        throw validationError("invalid_parameter", `Invalid ${name}`);
      }
      return raw;
    }
    default:
      throw new Error(`Unknown parameter type: ${spec.type}`);
  }
}

function validationError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function sendInvalid(res, code, message) {
  res.status(400).json(formatErrorResponse(code, message));
}

function clip(value) {
  const text = String(value);
  return text.length > 40 ? `${text.slice(0, 40)}...` : text;
}
