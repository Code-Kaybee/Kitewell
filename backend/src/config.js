import * as StellarSdk from "@stellar/stellar-sdk";
import { NETWORK_PRESETS, resolveNetwork } from "./networkConfig.js";
import { redactFields } from "./logRedact.js";
import { rateLimitOptionsFromEnv } from "./rateLimit.js";
import { resolveContractIds } from "./contractIds.js";
import { parseTrustProxy } from "./clientKey.js";

/**
 * One validated configuration schema for the whole monorepo.
 *
 * Every environment variable the backend or frontend reads is declared here
 * with its layer, default value, whether it is required, and its meaning. The
 * README table and both `.env.example` files are checked against this list by
 * `config-shape.test.js`, so documentation cannot drift from the code.
 */
export const CONFIG_SCHEMA = Object.freeze({
  PORT: { layer: "backend", default: "8787", required: false, type: "port", description: "HTTP port the API listens on" },
  NETWORK: { layer: "backend", default: "TESTNET", required: false, type: "network", description: "Stellar network: TESTNET or FUTURENET" },
  HORIZON_URL: { layer: "backend", default: "(NETWORK preset)", required: false, type: "url", description: "Horizon API base URL override" },
  FRIENDBOT_URL: { layer: "backend", default: "(NETWORK preset)", required: false, type: "url", description: "Friendbot funding endpoint override" },
  EXPLORER_BASE: { layer: "backend", default: "(NETWORK preset)", required: false, type: "url", description: "Block explorer base for deep links" },
  SOROBAN_RPC_URL: { layer: "backend", default: "(NETWORK preset)", required: false, type: "url", description: "Soroban RPC URL override" },
  RATE_LIMIT_WINDOW_MS: { layer: "backend", default: "60000", required: false, type: "positiveInt", description: "Time for an empty rate-limit bucket to refill" },
  RATE_LIMIT_MAX: { layer: "backend", default: "(unset)", required: false, type: "nonNegativeInt", description: "One budget for every route group not set individually" },
  RATE_LIMIT_CHEAP_MAX: { layer: "backend", default: "120", required: false, type: "nonNegativeInt", description: "Requests per client per window for cheap reads; `0` disables the group" },
  RATE_LIMIT_UPSTREAM_MAX: { layer: "backend", default: "60", required: false, type: "nonNegativeInt", description: "Requests per client per window for Horizon and RPC reads; `0` disables the group" },
  RATE_LIMIT_STREAMS_MAX: { layer: "backend", default: "20", required: false, type: "nonNegativeInt", description: "Stream opens per client per window; `0` disables the group" },
  RATE_LIMIT_WRITES_MAX: { layer: "backend", default: "20", required: false, type: "nonNegativeInt", description: "Sponsor writes per client per window; `0` disables the group" },
  RATE_LIMIT_IPV6_PREFIX: { layer: "backend", default: "64", required: false, type: "positiveInt", description: "Leading bits that identify an IPv6 client" },
  RATE_LIMIT_MAX_ENTRIES: { layer: "backend", default: "10000", required: false, type: "positiveInt", description: "Rate-limit buckets kept in memory" },
  RATE_LIMIT_SUBJECT_GROUPS: { layer: "backend", default: "(unset)", required: false, type: "string", description: "Groups that count a signed-in caller by identity" },
  TRUST_PROXY: { layer: "backend", default: "(unset)", required: false, type: "string", description: "Trusted reverse proxies: a hop count, or a list of addresses or CIDR ranges" },
  KITEWELL_CONTRACT_ID_TESTNET: { layer: "backend", default: "(unset)", required: false, type: "contract", description: "Kitewell contract id on Testnet" },
  KITEWELL_CONTRACT_ID_FUTURENET: { layer: "backend", default: "(unset)", required: false, type: "contract", description: "Kitewell contract id on Futurenet" },
  KITEWELL_CONTRACT_ID: { layer: "backend", default: "(unset)", required: false, type: "contract", description: "Contract id for `NETWORK`, used when that network's own variable is unset" },
  STORE_DRIVER: { layer: "backend", default: "file", required: false, type: "enum(file|memory)", description: "Persistence driver: `file` (durable JSON snapshot) or `memory` (ephemeral)" },
  STORE_PATH: { layer: "backend", default: "./data/kitewell-store.json", required: false, type: "string", description: "File path used when `STORE_DRIVER=file`" },
  INDEXER_DISABLED: { layer: "backend", default: "0", required: false, type: "boolean", description: "Set to `1` to skip the background registry indexer" },
  INDEXER_START_LEDGER: { layer: "backend", default: "(latest ledger)", required: false, type: "nonNegativeInt", description: "First ledger for the indexer on a fresh store" },
  INDEXER_INTERVAL_MS: { layer: "backend", default: "5000", required: false, type: "positiveInt", description: "Delay between indexer polls" },
  INDEXER_PAGE_LIMIT: { layer: "backend", default: "100", required: false, type: "positiveInt", description: "Events requested per indexer page" },
  SPONSOR_SEED: { layer: "backend", default: "(unset)", required: false, type: "secret", description: "Optional fee-bump sponsor signing seed; never commit it" },
  SPONSOR_DB_PATH: { layer: "backend", default: "(in-memory)", required: false, type: "string", description: "Durable SQLite path for the sponsor quota/audit ledger" },
  SPONSOR_CLASSIC_OPERATIONS: { layer: "backend", default: "payment,changeTrust,manageData,bumpSequence", required: false, type: "string", description: "Classic operation types the sponsor allows" },
  SPONSOR_MAX_OPERATIONS: { layer: "backend", default: "2", required: false, type: "positiveInt", description: "Maximum operations in one sponsored transaction" },
  SPONSOR_MAX_INNER_FEE: { layer: "backend", default: "100000", required: false, type: "nonNegativeInt", description: "Maximum inner fee in stroops" },
  SPONSOR_MAX_RESOURCE_FEE: { layer: "backend", default: "50000", required: false, type: "nonNegativeInt", description: "Maximum Soroban resource fee in stroops" },
  SPONSOR_MAX_DURATION_SECONDS: { layer: "backend", default: "120", required: false, type: "positiveInt", description: "Maximum inner transaction time bound" },
  SPONSOR_MAX_OUTER_FEE: { layer: "backend", default: "200000", required: false, type: "nonNegativeInt", description: "Maximum outer fee-bump fee in stroops" },
  SPONSOR_LOW_BALANCE_STROOPS: { layer: "backend", default: "10000000", required: false, type: "nonNegativeInt", description: "Sponsor balance below which readiness reports low balance" },
  SPONSOR_PERIOD_MS: { layer: "backend", default: "86400000", required: false, type: "positiveInt", description: "Quota window length" },
  SPONSOR_SUBJECT_COUNT: { layer: "backend", default: "5", required: false, type: "nonNegativeInt", description: "Sponsored transactions allowed per subject per period" },
  SPONSOR_SUBJECT_STROOPS: { layer: "backend", default: "500000", required: false, type: "nonNegativeInt", description: "Sponsored stroops allowed per subject per period" },
  SPONSOR_GLOBAL_COUNT: { layer: "backend", default: "100", required: false, type: "nonNegativeInt", description: "Sponsored transactions allowed globally per period" },
  SPONSOR_GLOBAL_STROOPS: { layer: "backend", default: "10000000", required: false, type: "nonNegativeInt", description: "Sponsored stroops allowed globally per period" },
  AUTH_ENABLED: { layer: "backend", default: "(unset)", required: false, type: "boolean", description: "Set to `true` to require SEP-10 auth secrets, or `false` to disable authentication" },
  AUTH_SERVER_SEED: { layer: "backend", default: "(unset)", required: false, type: "secret", description: "Server signing seed for SEP-10 challenges; never commit it" },
  AUTH_TOKEN_SECRET: { layer: "backend", default: "(unset)", required: false, type: "secret", description: "HMAC secret for issued bearer tokens, at least 32 characters; never commit it" },
  AUTH_HOME_DOMAIN: { layer: "backend", default: "kitewell.local", required: false, type: "string", description: "Home domain named in SEP-10 challenges" },
  AUTH_CHALLENGE_TTL_SEC: { layer: "backend", default: "300", required: false, type: "positiveInt", description: "Seconds a SEP-10 challenge stays valid" },
  AUTH_TOKEN_TTL_SEC: { layer: "backend", default: "900", required: false, type: "positiveInt", description: "Seconds an issued bearer token stays valid" },
  AUDIT_OPERATORS: { layer: "backend", default: "(unset)", required: false, type: "string", description: "Comma-separated accounts allowed to read the audit log" },
  AUDIT_RETENTION: { layer: "backend", default: "10000", required: false, type: "nonNegativeInt", description: "Audit entries kept before pruning" },
  VITE_API_BASE: { layer: "frontend", default: "(unset in production)", required: false, type: "url", description: "Backend API base URL used by the frontend" },
  VITE_CSP_PRESET_HOSTS_ONLY: { layer: "frontend", default: "false", required: false, type: "boolean", description: "Build with `connect-src` limited to the backend and preset hosts" },
  VITE_WALLETCONNECT_PROJECT_ID: { layer: "frontend", default: "(unset)", required: false, type: "string", description: "WalletConnect Cloud project id; without it the WalletConnect option is disabled" },
  VITE_PASSKEY_ACCOUNT_WASM_HASH: { layer: "frontend", default: "(unset)", required: false, type: "string", description: "Testnet wasm hash of `contracts/passkey_account`; the built-in hash is used when unset" },
});

export const CONFIG_NAMES = Object.freeze(Object.keys(CONFIG_SCHEMA));

const DEFAULT_PORT = 8787;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_STORE_PATH = "./data/kitewell-store.json";
const DEFAULT_INDEXER_INTERVAL_MS = 5_000;
const DEFAULT_INDEXER_PAGE_LIMIT = 100;
const MAX_DISPLAY_LENGTH = 40;

/**
 * Load and validate the whole environment.
 *
 * Empty and whitespace-only values count as unset. Numeric variables reject
 * non-numeric text, negative values and zero where zero is meaningless; they
 * never fall back silently. Every problem is collected so startup can print
 * one message that names all of them.
 *
 * @param {Record<string, unknown>} [env]
 * @returns {{ config: Readonly<object>, problems: string[] }}
 */
export function loadConfig(env = process.env) {
  const source = env && typeof env === "object" && !Array.isArray(env) ? env : {};
  const problems = [];

  const raw = (name) => {
    const value = source[name];
    if (value === undefined || value === null) return "";
    if (typeof value !== "string") {
      problems.push(`${name} must be a string`);
      return "";
    }
    return value.trim();
  };
  const values = Object.fromEntries(CONFIG_NAMES.map((name) => [name, raw(name)]));

  const port = intValue("PORT", values.PORT, { min: 1, max: 65535, fallback: DEFAULT_PORT, problems });
  const rateProblems = problems.length;
  const rateWindow = intValue("RATE_LIMIT_WINDOW_MS", values.RATE_LIMIT_WINDOW_MS, { min: 1, fallback: DEFAULT_RATE_LIMIT_WINDOW_MS, problems });
  // RATE_LIMIT_MAX stays unset by default so each route group keeps its own budget.
  const rateMax = optionalIntValue("RATE_LIMIT_MAX", values.RATE_LIMIT_MAX, { min: 0, problems });
  for (const group of ["CHEAP", "UPSTREAM", "STREAMS", "WRITES"]) {
    optionalIntValue(`RATE_LIMIT_${group}_MAX`, values[`RATE_LIMIT_${group}_MAX`], { min: 0, problems });
  }
  intValue("RATE_LIMIT_IPV6_PREFIX", values.RATE_LIMIT_IPV6_PREFIX, { min: 1, max: 128, fallback: 64, problems });
  intValue("RATE_LIMIT_MAX_ENTRIES", values.RATE_LIMIT_MAX_ENTRIES, { min: 1, fallback: 10_000, problems });
  if (problems.length === rateProblems) {
    try {
      rateLimitOptionsFromEnv(values);
    } catch (error) {
      problems.push(error.message);
    }
  }
  try {
    parseTrustProxy(values.TRUST_PROXY);
  } catch (error) {
    problems.push(error.message);
  }

  let network;
  try {
    network = resolveNetwork({ ...source, NETWORK: values.NETWORK });
  } catch (error) {
    problems.push(error.message);
    network = resolveNetwork({});
  }

  for (const key of ["HORIZON_URL", "FRIENDBOT_URL", "EXPLORER_BASE", "SOROBAN_RPC_URL"]) {
    if (!values[key]) continue;
    try {
      const url = new URL(values[key]);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        problems.push(`${key} must be an http or https URL`);
      }
    } catch {
      problems.push(`${key} must be a valid URL`);
    }
  }

  let contractId = null;
  if (values.KITEWELL_CONTRACT_ID) {
    if (StellarSdk.StrKey.isValidContract(values.KITEWELL_CONTRACT_ID)) {
      contractId = values.KITEWELL_CONTRACT_ID;
    } else {
      problems.push(`Invalid KITEWELL_CONTRACT_ID "${display(values.KITEWELL_CONTRACT_ID)}": expected a contract id (C...)`);
    }
  }
  for (const name of ["KITEWELL_CONTRACT_ID_TESTNET", "KITEWELL_CONTRACT_ID_FUTURENET"]) {
    if (values[name] && !StellarSdk.StrKey.isValidContract(values[name])) {
      problems.push(`Invalid ${name} "${display(values[name])}": expected a contract id (C...)`);
    }
  }
  let contractIds = {};
  try {
    contractIds = resolveContractIds({ ...values, KITEWELL_CONTRACT_ID: contractId ?? "" }, network.network);
  } catch {
    // Reported above, by variable name.
  }

  let storeDriver = (values.STORE_DRIVER || "file").toLowerCase();
  if (storeDriver !== "file" && storeDriver !== "memory") {
    problems.push('STORE_DRIVER must be "file" or "memory"');
    storeDriver = "file";
  }

  const indexerDisabled = booleanValue("INDEXER_DISABLED", values.INDEXER_DISABLED, { fallback: false, problems });
  const indexerStart = optionalIntValue("INDEXER_START_LEDGER", values.INDEXER_START_LEDGER, { min: 0, problems });
  const indexerInterval = intValue("INDEXER_INTERVAL_MS", values.INDEXER_INTERVAL_MS, { min: 1, fallback: DEFAULT_INDEXER_INTERVAL_MS, problems });
  const indexerPageLimit = intValue("INDEXER_PAGE_LIMIT", values.INDEXER_PAGE_LIMIT, { min: 1, fallback: DEFAULT_INDEXER_PAGE_LIMIT, problems });

  const sponsor = {
    seed: values.SPONSOR_SEED,
    dbPath: values.SPONSOR_DB_PATH,
    classicOperations: values.SPONSOR_CLASSIC_OPERATIONS || CONFIG_SCHEMA.SPONSOR_CLASSIC_OPERATIONS.default,
    maxOperations: intValue("SPONSOR_MAX_OPERATIONS", values.SPONSOR_MAX_OPERATIONS, { min: 1, fallback: 2, problems }),
    maxInnerFee: intValue("SPONSOR_MAX_INNER_FEE", values.SPONSOR_MAX_INNER_FEE, { min: 0, fallback: 100_000, problems }),
    maxResourceFee: intValue("SPONSOR_MAX_RESOURCE_FEE", values.SPONSOR_MAX_RESOURCE_FEE, { min: 0, fallback: 50_000, problems }),
    maxDurationSeconds: intValue("SPONSOR_MAX_DURATION_SECONDS", values.SPONSOR_MAX_DURATION_SECONDS, { min: 1, fallback: 120, problems }),
    maxOuterFee: intValue("SPONSOR_MAX_OUTER_FEE", values.SPONSOR_MAX_OUTER_FEE, { min: 0, fallback: 200_000, problems }),
    lowBalanceStroops: intValue("SPONSOR_LOW_BALANCE_STROOPS", values.SPONSOR_LOW_BALANCE_STROOPS, { min: 0, fallback: 10_000_000, problems }),
    periodMs: intValue("SPONSOR_PERIOD_MS", values.SPONSOR_PERIOD_MS, { min: 1, fallback: 86_400_000, problems }),
    subjectCount: intValue("SPONSOR_SUBJECT_COUNT", values.SPONSOR_SUBJECT_COUNT, { min: 0, fallback: 5, problems }),
    subjectStroops: intValue("SPONSOR_SUBJECT_STROOPS", values.SPONSOR_SUBJECT_STROOPS, { min: 0, fallback: 500_000, problems }),
    globalCount: intValue("SPONSOR_GLOBAL_COUNT", values.SPONSOR_GLOBAL_COUNT, { min: 0, fallback: 100, problems }),
    globalStroops: intValue("SPONSOR_GLOBAL_STROOPS", values.SPONSOR_GLOBAL_STROOPS, { min: 0, fallback: 10_000_000, problems }),
  };

  if (values.SPONSOR_SEED) {
    try {
      StellarSdk.Keypair.fromSecret(values.SPONSOR_SEED);
    } catch {
      problems.push("SPONSOR_SEED must be a valid Stellar secret key");
    }
  }
  if (values.VITE_API_BASE) {
    try {
      const url = new URL(values.VITE_API_BASE);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        problems.push("VITE_API_BASE must be an http or https URL");
      }
    } catch {
      problems.push("VITE_API_BASE must be a valid URL");
    }
  }
  const cspPresetOnly = booleanValue("VITE_CSP_PRESET_HOSTS_ONLY", values.VITE_CSP_PRESET_HOSTS_ONLY, { fallback: false, problems });

  const config = deepFreeze({
    port,
    network: { ...network },
    urls: {
      horizonUrl: network.horizonUrl,
      friendbotUrl: network.friendbotUrl,
      explorerBase: network.explorerBase,
      sorobanRpcUrl: network.sorobanRpcUrl,
    },
    rateLimit: {
      windowMs: rateWindow,
      max: rateMax,
      groups: {
        cheap: values.RATE_LIMIT_CHEAP_MAX,
        upstream: values.RATE_LIMIT_UPSTREAM_MAX,
        streams: values.RATE_LIMIT_STREAMS_MAX,
        writes: values.RATE_LIMIT_WRITES_MAX,
      },
      ipv6Prefix: values.RATE_LIMIT_IPV6_PREFIX,
      maxEntries: values.RATE_LIMIT_MAX_ENTRIES,
      subjectGroups: values.RATE_LIMIT_SUBJECT_GROUPS,
    },
    trustProxy: values.TRUST_PROXY,
    contractId,
    contractIds,
    store: { driver: storeDriver, path: values.STORE_PATH || DEFAULT_STORE_PATH },
    indexer: { disabled: indexerDisabled, startLedger: indexerStart, intervalMs: indexerInterval, pageLimit: indexerPageLimit },
    sponsor,
    frontend: {
      apiBase: values.VITE_API_BASE ? values.VITE_API_BASE.replace(/\/$/, "") : null,
      cspPresetHostsOnly: cspPresetOnly,
    },
  });

  return { config, problems };
}

/** Throw one readable message that lists every problem. */
export function loadConfigOrThrow(env = process.env) {
  const result = loadConfig(env);
  if (result.problems.length > 0) {
    throw new Error(
      `Kitewell configuration is invalid:\n${result.problems.map((p) => `  - ${p}`).join("\n")}`,
    );
  }
  return result.config;
}

/**
 * Flatten a loaded config back to environment variable names. Used by
 * `--print-config` and by code that still accepts an env-shaped record.
 */
export function configToEnv(config) {
  return {
    PORT: String(config.port),
    NETWORK: config.network.network,
    HORIZON_URL: config.urls.horizonUrl,
    FRIENDBOT_URL: config.urls.friendbotUrl ?? "",
    EXPLORER_BASE: config.urls.explorerBase,
    SOROBAN_RPC_URL: config.urls.sorobanRpcUrl,
    RATE_LIMIT_WINDOW_MS: String(config.rateLimit.windowMs),
    RATE_LIMIT_MAX: config.rateLimit.max == null ? "" : String(config.rateLimit.max),
    RATE_LIMIT_CHEAP_MAX: config.rateLimit.groups?.cheap ?? "",
    RATE_LIMIT_UPSTREAM_MAX: config.rateLimit.groups?.upstream ?? "",
    RATE_LIMIT_STREAMS_MAX: config.rateLimit.groups?.streams ?? "",
    RATE_LIMIT_WRITES_MAX: config.rateLimit.groups?.writes ?? "",
    RATE_LIMIT_IPV6_PREFIX: config.rateLimit.ipv6Prefix ?? "",
    RATE_LIMIT_MAX_ENTRIES: config.rateLimit.maxEntries ?? "",
    RATE_LIMIT_SUBJECT_GROUPS: config.rateLimit.subjectGroups ?? "",
    TRUST_PROXY: config.trustProxy ?? "",
    KITEWELL_CONTRACT_ID_TESTNET: config.contractIds?.TESTNET ?? "",
    KITEWELL_CONTRACT_ID_FUTURENET: config.contractIds?.FUTURENET ?? "",
    KITEWELL_CONTRACT_ID: config.contractId ?? "",
    STORE_DRIVER: config.store.driver,
    STORE_PATH: config.store.path,
    INDEXER_DISABLED: config.indexer.disabled ? "1" : "0",
    INDEXER_START_LEDGER: config.indexer.startLedger == null ? "" : String(config.indexer.startLedger),
    INDEXER_INTERVAL_MS: String(config.indexer.intervalMs),
    INDEXER_PAGE_LIMIT: String(config.indexer.pageLimit),
    SPONSOR_SEED: config.sponsor.seed,
    SPONSOR_DB_PATH: config.sponsor.dbPath,
    SPONSOR_CLASSIC_OPERATIONS: config.sponsor.classicOperations,
    SPONSOR_MAX_OPERATIONS: String(config.sponsor.maxOperations),
    SPONSOR_MAX_INNER_FEE: String(config.sponsor.maxInnerFee),
    SPONSOR_MAX_RESOURCE_FEE: String(config.sponsor.maxResourceFee),
    SPONSOR_MAX_DURATION_SECONDS: String(config.sponsor.maxDurationSeconds),
    SPONSOR_MAX_OUTER_FEE: String(config.sponsor.maxOuterFee),
    SPONSOR_LOW_BALANCE_STROOPS: String(config.sponsor.lowBalanceStroops),
    SPONSOR_PERIOD_MS: String(config.sponsor.periodMs),
    SPONSOR_SUBJECT_COUNT: String(config.sponsor.subjectCount),
    SPONSOR_SUBJECT_STROOPS: String(config.sponsor.subjectStroops),
    SPONSOR_GLOBAL_COUNT: String(config.sponsor.globalCount),
    SPONSOR_GLOBAL_STROOPS: String(config.sponsor.globalStroops),
    VITE_API_BASE: config.frontend.apiBase ?? "",
    VITE_CSP_PRESET_HOSTS_ONLY: config.frontend.cspPresetHostsOnly ? "true" : "false",
  };
}

/** Effective values as a printable object, with secrets redacted. */
export function printableConfig(config) {
  const redacted = redactFields(configToEnv(config));
  return redacted.ok ? redacted.value : { error: redacted.error };
}

/** Names for the generated README table. */
export function backendEnvNames() {
  return CONFIG_NAMES.filter((name) => CONFIG_SCHEMA[name].layer === "backend");
}

export function frontendEnvNames() {
  return CONFIG_NAMES.filter((name) => CONFIG_SCHEMA[name].layer === "frontend");
}

function intValue(name, raw, { min, max = Number.MAX_SAFE_INTEGER, fallback, problems }) {
  if (raw === "") return fallback;
  if (!/^\d+$/.test(raw)) {
    problems.push(`${name} must be a whole number between ${min} and ${max}; got "${display(raw)}"`);
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    problems.push(`${name} must be a whole number between ${min} and ${max}; got "${display(raw)}"`);
    return fallback;
  }
  return value;
}

function optionalIntValue(name, raw, { min, problems }) {
  if (raw === "") return null;
  if (!/^\d+$/.test(raw)) {
    problems.push(`${name} must be a non-negative whole number; got "${display(raw)}"`);
    return null;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min) {
    problems.push(`${name} must be a non-negative whole number; got "${display(raw)}"`);
    return null;
  }
  return value;
}

function booleanValue(name, raw, { fallback, problems }) {
  if (raw === "") return fallback;
  const value = raw.toLowerCase();
  if (value === "1" || value === "true") return true;
  if (value === "0" || value === "false") return false;
  problems.push(`${name} must be 0, 1, true or false; got "${display(raw)}"`);
  return fallback;
}

function display(value) {
  return value.length > MAX_DISPLAY_LENGTH ? `${value.slice(0, MAX_DISPLAY_LENGTH)}...` : value;
}

function deepFreeze(value) {
  if (value && typeof value === "object") {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}

export { NETWORK_PRESETS };
