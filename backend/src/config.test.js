import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as StellarSdk from "@stellar/stellar-sdk";

import {
  CONFIG_SCHEMA,
  CONFIG_NAMES,
  loadConfig,
  loadConfigOrThrow,
  printableConfig,
} from "./config.js";

const root = fileURLToPath(new URL("../..", import.meta.url));

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

test("defaults load when the environment is empty and the result is frozen", () => {
  const { config, problems } = loadConfig({});
  assert.deepEqual(problems, []);
  assert.equal(config.port, 8787);
  assert.equal(config.network.network, "TESTNET");
  assert.equal(config.rateLimit.windowMs, 60000);
  assert.equal(config.rateLimit.max, null);
  assert.equal(config.contractId, null);
  assert.equal(config.store.driver, "file");
  assert.equal(config.indexer.intervalMs, 5000);
  assert.equal(config.sponsor.maxOperations, 2);
  assert.equal(Object.isFrozen(config), true);
  assert.equal(Object.isFrozen(config.rateLimit), true);
  assert.equal(Object.isFrozen(config.sponsor), true);
  assert.equal(Object.isFrozen(config.network), true);
});

test("blank and whitespace-only values count as unset", () => {
  const { config, problems } = loadConfig({
    PORT: "   ",
    RATE_LIMIT_MAX: "",
    KITEWELL_CONTRACT_ID: "  ",
    STORE_DRIVER: " ",
  });
  assert.deepEqual(problems, []);
  assert.equal(config.port, 8787);
  assert.equal(config.rateLimit.max, null);
  assert.equal(config.contractId, null);
  assert.equal(config.store.driver, "file");
});

test("explicit values are parsed into typed fields", () => {
  const contract = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 5));
  const seed = StellarSdk.Keypair.random().secret();
  const { config, problems } = loadConfig({
    PORT: "9000",
    NETWORK: "futurenet",
    RATE_LIMIT_WINDOW_MS: "1000",
    RATE_LIMIT_MAX: "7",
    KITEWELL_CONTRACT_ID: contract,
    STORE_DRIVER: "memory",
    INDEXER_DISABLED: "true",
    INDEXER_START_LEDGER: "123",
    INDEXER_INTERVAL_MS: "2500",
    INDEXER_PAGE_LIMIT: "20",
    SPONSOR_SEED: seed,
    SPONSOR_MAX_OPERATIONS: "3",
    VITE_API_BASE: "https://api.example.com/",
    VITE_CSP_PRESET_HOSTS_ONLY: "true",
  });
  assert.deepEqual(problems, []);
  assert.equal(config.port, 9000);
  assert.equal(config.network.network, "FUTURENET");
  assert.equal(config.network.friendbotUrl, null);
  assert.equal(config.rateLimit.windowMs, 1000);
  assert.equal(config.rateLimit.max, 7);
  assert.equal(config.contractId, contract);
  assert.equal(config.store.driver, "memory");
  assert.equal(config.indexer.disabled, true);
  assert.equal(config.indexer.startLedger, 123);
  assert.equal(config.indexer.intervalMs, 2500);
  assert.equal(config.indexer.pageLimit, 20);
  assert.equal(config.sponsor.maxOperations, 3);
  assert.equal(config.frontend.apiBase, "https://api.example.com");
  assert.equal(config.frontend.cspPresetHostsOnly, true);
});

test("every invalid value is reported instead of falling back silently", () => {
  const cases = [
    [{ PORT: "abc" }, /PORT must be a whole number/],
    [{ PORT: "0" }, /PORT must be a whole number/],
    [{ PORT: "-1" }, /PORT must be a whole number/],
    [{ PORT: "1.5" }, /PORT must be a whole number/],
    [{ PORT: "70000" }, /PORT must be a whole number/],
    [{ RATE_LIMIT_MAX: "abc" }, /RATE_LIMIT_MAX must be a non-negative whole number/],
    [{ RATE_LIMIT_UPSTREAM_MAX: "-1" }, /RATE_LIMIT_UPSTREAM_MAX must be a non-negative whole number/],
    [{ RATE_LIMIT_SUBJECT_GROUPS: "bogus" }, /RATE_LIMIT_SUBJECT_GROUPS/],
    [{ TRUST_PROXY: "not-an-address" }, /TRUST_PROXY/],
    [{ KITEWELL_CONTRACT_ID_FUTURENET: "nope" }, /KITEWELL_CONTRACT_ID_FUTURENET/],
    [{ RATE_LIMIT_WINDOW_MS: "0" }, /RATE_LIMIT_WINDOW_MS must be a whole number/],
    [{ NETWORK: "MAINNET" }, /Unsupported NETWORK/],
    [{ STORE_DRIVER: "bogus" }, /STORE_DRIVER must be "file" or "memory"/],
    [{ INDEXER_DISABLED: "maybe" }, /INDEXER_DISABLED must be 0, 1, true or false/],
    [{ INDEXER_START_LEDGER: "-4" }, /INDEXER_START_LEDGER must be a non-negative/],
    [{ KITEWELL_CONTRACT_ID: "not-a-contract" }, /KITEWELL_CONTRACT_ID/],
    [{ HORIZON_URL: "not a url" }, /HORIZON_URL must be a valid URL/],
    [{ HORIZON_URL: "ftp://example.com" }, /HORIZON_URL must be an http or https URL/],
    [{ SPONSOR_SEED: "SINVALID" }, /SPONSOR_SEED must be a valid/],
    [{ SPONSOR_MAX_OPERATIONS: "0" }, /SPONSOR_MAX_OPERATIONS must be a whole number/],
    [{ VITE_CSP_PRESET_HOSTS_ONLY: "sometimes" }, /VITE_CSP_PRESET_HOSTS_ONLY/],
    [{ VITE_API_BASE: "not a url" }, /VITE_API_BASE must be a valid URL/],
  ];
  for (const [env, pattern] of cases) {
    const { problems } = loadConfig(env);
    assert.ok(problems.some((p) => pattern.test(p)), `${JSON.stringify(env)} -> ${problems.join("; ")}`);
    assert.throws(() => loadConfigOrThrow(env), pattern);
  }
});

test("all problems are listed in one startup error message", () => {
  const { problems } = loadConfig({ PORT: "abc", RATE_LIMIT_MAX: "x", STORE_DRIVER: "x" });
  assert.equal(problems.length, 3);
  assert.throws(
    () => loadConfigOrThrow({ PORT: "abc", RATE_LIMIT_MAX: "x" }),
    (error) => /PORT/.test(error.message) && /RATE_LIMIT_MAX/.test(error.message) && /\n {2}- /.test(error.message),
  );
});

test("--print-config output redacts the sponsor seed", () => {
  const seed = StellarSdk.Keypair.random().secret();
  const { config } = loadConfig({ SPONSOR_SEED: seed, PORT: "8788" });
  const printed = printableConfig(config);
  assert.equal(printed.SPONSOR_SEED, "[redacted]");
  assert.equal(printed.PORT, "8788");
  assert.equal(JSON.stringify(printed).includes(seed), false);
});

test("schema names match backend/.env.example, frontend/.env.example and the README tables", () => {
  const backendExample = read("../.env.example").matchAll(/^#?\s*([A-Z][A-Z0-9_]*)=/gm);
  const frontendExample = read("../../frontend/.env.example").matchAll(/^#?\s*([A-Z][A-Z0-9_]*)=/gm);
  const readme = read("../../README.md").matchAll(/^\| `([A-Z][A-Z0-9_]*)` \|/gm);

  const names = (matches) => [...matches].map((match) => match[1]).sort();
  const schema = [...CONFIG_NAMES].sort();
  const backendSchema = CONFIG_NAMES.filter((name) => CONFIG_SCHEMA[name].layer === "backend").sort();
  const frontendSchema = CONFIG_NAMES.filter((name) => CONFIG_SCHEMA[name].layer === "frontend").sort();

  assert.deepEqual(names(backendExample), backendSchema, "backend/.env.example drifted from CONFIG_SCHEMA");
  assert.deepEqual(names(frontendExample), frontendSchema, "frontend/.env.example drifted from CONFIG_SCHEMA");
  assert.deepEqual(names(readme), schema, "README environment tables drifted from CONFIG_SCHEMA");
});
