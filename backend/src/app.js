import express from "express";
import cors from "cors";
import * as StellarSdk from "@stellar/stellar-sdk";
import { mapBalances } from "./mapBalances.js";
import { parseTrustProxy } from "./clientKey.js";
import { createMemoryStore, createRateLimiter, rateLimitOptionsFromEnv } from "./rateLimit.js";
import { resolveRequestNetwork } from "./networkConfig.js";
import { randomUUID } from "node:crypto";
import { createSponsorService } from "./sponsorService.js";
import { innerHashForAudit, SponsorRefusal } from "./sponsorPolicy.js";
import { mapTransactionFee, mapTransactionSources } from "./transactionFee.js";
import { createStreamGateway } from "./streamGateway.js";
import { securityHeaders } from "./securityHeaders.js";
import { resolveContractIds } from "./contractIds.js";
import { createSorobanRpcClient, readContractInstance } from "./sorobanRpc.js";
import { listRegistryEvents } from "./indexer.js";
import { createMultisigProposalService } from "./multisigProposals.js";
import { loadConfigOrThrow, configToEnv } from "./config.js";
import { validateRouteRequest } from "./routeValidation.js";
import { createCacheTtlMap } from "./cacheTtlMap.js";
import {
  fetchBalanceHistory,
  normalizeAsset,
  normalizeInterval,
  parseRange,
  parseIncludeEvents,
  parseTimeValue,
} from "./balanceHistory.js";

const ACCOUNT_BATCH_MAX = 20;

function readValue(result) {
  return result?.value ?? null;
}

/**
 * Build the Kitewell Express app.
 *
 * Every piece of ambient state (env vars, Horizon server, rate-limit buckets)
 * is created per call so tests can exercise routes without network access or
 * module-load side effects.
 *
 * @param {object} [options]
 * @param {object} [options.horizon] Horizon server to use for every request
 *   network, or a map `{ TESTNET, FUTURENET }` of servers (tests). Defaults to
 *   one real `StellarSdk.Horizon.Server` per network, created on first use.
 * @param {object} [options.rpc] Soroban RPC client for every network, or a
 *   `{ TESTNET, FUTURENET }` map of clients.
 * @param {Record<string, string|undefined>} [options.env] Environment source;
 *   defaults to `process.env`. Ignored when `options.config` is given.
 * @param {object} [options.config] Config object returned by `loadConfig()`.
 *   Tests pass an explicit object so they do not depend on environment values.
 * @param {object} [options.streamLimits] Override stream limits for tests.
 * @param {object} [options.store] Persistence handle from `openStore`. Tests
 *   inject a memory driver; production passes the migrated file store.
 * @param {object} [options.rateLimit] Limiter overrides: `store`, `now`,
 *   `subjectOf` (see `createRateLimiter`).
 * @returns {import("express").Express} The configured app (not listening).
 */
export function createApp({
  horizon,
  rpc,
  env = process.env,
  config,
  streamLimits,
  store = null,
  sponsorLedger,
  sponsorRpc,
  sponsorFetchRoot,
  sponsorClock,
  rateLimit: rateLimitOverrides,
} = {}) {
  const cfg = config ?? loadConfigOrThrow(env);
  const {
    network: NETWORK,
    passphrase: NETWORK_PASSPHRASE,
    horizonUrl: HORIZON_URL,
    friendbotUrl: FRIENDBOT_URL,
    explorerBase: EXPLORER_BASE,
    sorobanRpcUrl: SOROBAN_RPC_URL,
  } = cfg.network;

  /** Kitewell contract id per network, `null` where none is configured. */
  const contractIds = resolveContractIds(
    { ...env, KITEWELL_CONTRACT_ID: cfg.contractId ?? "" },
    NETWORK,
  );

  /** Horizon servers created lazily per network, so a read for one network
   * can never reuse a client pointed at another network's Horizon. */
  const serversByNetwork = new Map();
  const rpcByNetwork = new Map();

  function rpcFor(network) {
    const supplied = rpc && (typeof rpc.simulateRead === "function" ||
      typeof rpc.simulateTransaction === "function" ? rpc : rpc[network]);
    if (supplied?.simulateRead) return supplied;
    if (!rpcByNetwork.has(network)) {
      const config = resolveRequestNetwork(network);
      rpcByNetwork.set(network, createSorobanRpcClient({
        rpcUrl: network === NETWORK ? SOROBAN_RPC_URL : config.sorobanRpcUrl,
        passphrase: config.passphrase,
        server: supplied,
      }));
    }
    return rpcByNetwork.get(network);
  }

  function serverFor(network) {
    if (horizon) {
      // A single injected server serves every network (existing tests); a map
      // lets a test give each network its own stub.
      return typeof horizon.loadAccount === "function"
        ? horizon
        : horizon[network];
    }
    if (!serversByNetwork.has(network)) {
      const url =
        network === NETWORK
          ? HORIZON_URL
          : resolveRequestNetwork(network).horizonUrl;
      serversByNetwork.set(network, new StellarSdk.Horizon.Server(url));
    }
    return serversByNetwork.get(network);
  }

  // The configured network keeps its env URL overrides; any other network
  // uses its own preset URLs.
  function applyNetworkOverrides(network) {
    if (!network) return null;
    const isConfigured = network.network === NETWORK;
    return {
      ...network,
      horizonUrl: isConfigured ? HORIZON_URL : network.horizonUrl,
      friendbotUrl: isConfigured ? FRIENDBOT_URL : network.friendbotUrl,
      explorerBase: isConfigured ? EXPLORER_BASE : network.explorerBase,
      sorobanRpcUrl: isConfigured ? SOROBAN_RPC_URL : network.sorobanRpcUrl,
    };
  }

  /**
   * Resolve the request's network for a route that validates its own input.
   * Sends a 400 and returns `null` for an unsupported value.
   */
  function requestNetwork(req, res, requested = req.query.network ?? req.get("x-kitewell-network")) {
    let config;
    try {
      config = resolveRequestNetwork(requested);
    } catch (err) {
      res.status(400).json({ error: err.message });
      return null;
    }
    return applyNetworkOverrides(config);
  }

  function networkConfigFor(requested) {
    return applyNetworkOverrides(resolveRequestNetwork(requested));
  }

  const effectiveEnv = configToEnv(cfg);
  const app = express();
  // Forwarded addresses are ignored unless a trusted proxy is configured.
  app.set("trust proxy", parseTrustProxy(env.TRUST_PROXY));
  const sponsorService = effectiveEnv.SPONSOR_SEED ? createSponsorService({
    env: { ...effectiveEnv, NETWORK, HORIZON_URL, SOROBAN_RPC_URL, KITEWELL_CONTRACT_ID: contractIds[NETWORK] ?? "" }, passphrase: NETWORK_PASSPHRASE, horizon: serverFor(NETWORK),
    ledger: sponsorLedger, rpc: sponsorRpc, fetchRoot: sponsorFetchRoot, clock: sponsorClock,
  }) : null;
  app.locals.sponsorService = sponsorService;
  app.locals.store = store;
  const multisigProposals = store
    ? createMultisigProposalService({
        store,
        serverFor,
        resolveNetwork: networkConfigFor,
      })
    : null;
  app.locals.multisigProposals = multisigProposals;
  app.locals.closeMultisigProposals = () => multisigProposals?.close();
  const readCache = new Map();
  const cacheVersion = new Map();
  const balanceHistoryCache = createCacheTtlMap({ ttlMs: 60_000 });
  const cacheKey = (network, address, route) => `${network}:${address}:${route}`;
  const accountKey = (network, address) => `${network}:${address}`;
  const cached = (key) => {
    const entry = readCache.get(key);
    if (entry && entry.expires > Date.now()) return entry.value;
    readCache.delete(key);
    return null;
  };
  const save = (key, value, owner, version) => {
    if ((cacheVersion.get(owner) || 0) !== version) return value;
    if (readCache.size >= 500) readCache.delete(readCache.keys().next().value);
    readCache.set(key, { value, expires: Date.now() + 5000 });
    return value;
  };
  const gateway = createStreamGateway({
    serverFor,
    limits: streamLimits,
    invalidate(network, account) {
      const owner = accountKey(network, account);
      if (!cacheVersion.has(owner) && cacheVersion.size >= 5000) {
        cacheVersion.delete(cacheVersion.keys().next().value);
      }
      cacheVersion.set(owner, (cacheVersion.get(owner) || 0) + 1);
      const prefix = `${owner}:`;
      for (const key of readCache.keys()) if (key.startsWith(prefix)) readCache.delete(key);
    },
  });
  app.locals.closeStreams = gateway.shutdown;

  /** One JSON log line per request: method, path, status, ms */
  function requestLogger(req, res, next) {
    const start = process.hrtime.bigint();
    res.on("finish", () => {
      const ms =
        Math.round((Number(process.hrtime.bigint() - start) / 1e6) * 10) / 10;
      console.log(
        JSON.stringify({
          ts: new Date().toISOString(),
          method: req.method,
          path: req.originalUrl,
          status: res.statusCode,
          ms,
        }),
      );
    });
    next();
  }

  /** Token buckets per client and route group (own store per app) */
  const { maxEntries, ...rateLimitOptions } = rateLimitOptionsFromEnv(env);
  const rateLimit = createRateLimiter({
    ...rateLimitOptions,
    store: createMemoryStore({ maxEntries }),
    ...rateLimitOverrides,
  });

  app.disable("x-powered-by");
  app.use(securityHeaders);
  app.use(cors({ origin: true }));
  app.use(express.json());
  app.use(requestLogger);
  app.use("/api", rateLimit);

  app.get("/health", (req, res) => {
    if (!validateRouteRequest("health", req, res)) return;
    res.json({
      ok: true,
      service: "kitewell-backend",
      network: NETWORK,
      horizon: HORIZON_URL,
    });
  });

  function sponsorError(res, error, id) {
    const known = error instanceof SponsorRefusal;
    res.status(known ? error.status : 503).json({
      error: known ? error.message : "Sponsor service unavailable.",
      rule: known ? error.rule : "service_unavailable", requestId: id,
    });
  }

  app.get("/api/sponsor/readiness", async (req, res) => {
    if (!sponsorService) return res.status(503).json({ ready: false, reason: "not_configured" });
    if (!validateRouteRequest("sponsorReadiness", req, res)) return;
    try {
      const balance = await sponsorService.balance();
      res.status(balance < sponsorService.limits.lowBalance ? 503 : 200).json({
        ready: balance >= sponsorService.limits.lowBalance,
        sponsor: sponsorService.sponsor,
        balanceStroops: String(balance),
        lowBalanceStroops: String(sponsorService.limits.lowBalance),
      });
    } catch { res.status(503).json({ ready: false, reason: "balance_unavailable" }); }
  });

  app.get("/api/sponsor/challenge/:subject", (req, res) => {
    if (!sponsorService) return res.status(503).json({ error: "Sponsor service unavailable." });
    const parsed = validateRouteRequest("sponsorChallenge", req, res);
    if (!parsed) return;
    try { res.json(sponsorService.auth.challenge(parsed.params.subject)); }
    catch (error) { sponsorError(res, error); }
  });

  app.post("/api/sponsor/session", (req, res) => {
    if (!sponsorService) return res.status(503).json({ error: "Sponsor service unavailable." });
    if (!validateRouteRequest("sponsorSession", req, res)) return;
    try { res.json(sponsorService.auth.open(req.body?.id, req.body?.xdr)); }
    catch (error) { sponsorError(res, error); }
  });

  app.post("/api/sponsor/fee-bump", async (req, res) => {
    const id = randomUUID();
    if (!sponsorService) return res.status(503).json({ error: "Sponsor service unavailable.", requestId: id });
    if (!validateRouteRequest("sponsorFeeBump", req, res)) return;
    let subject = null;
    try {
      subject = sponsorService.auth.subject(req.get("authorization"));
      if (typeof req.body?.innerXdr !== "string" || req.body.innerXdr.length > 100000 ||
          typeof req.body?.network !== "string" ||
          (req.body?.submit !== undefined && typeof req.body.submit !== "boolean")) {
        throw new SponsorRefusal("request", "Provide innerXdr, network and optional submit boolean.");
      }
      const result = await sponsorService.request({ id, subject, xdr: req.body.innerXdr, network: req.body.network.toUpperCase(), submit: req.body.submit });
      res.json({ ...result, requestId: id });
    } catch (error) {
      // The service records decisions made after authentication itself.
      if (!subject || error.rule === "request") sponsorService.store.audit(id, subject, innerHashForAudit(req.body?.innerXdr, NETWORK_PASSPHRASE), error.rule || "session");
      sponsorError(res, error, id);
    }
  });

  function multisigError(res, error) {
    const status = Number.isInteger(error?.status)
      ? error.status
      : error?.response
        ? 502
        : 400;
    return res.status(status).json({
      error: status === 502
        ? "Multisig proposal service is unavailable."
        : error?.message || "Multisig proposal request failed.",
    });
  }

  function multisigAuthorization(req) {
    const authorization = typeof req?.get === "function"
      ? req.get("authorization")
      : req?.headers?.authorization;
    return multisigProposals.authenticate(authorization);
  }

  app.post("/api/multisig/auth/challenge", (req, res) => {
    if (!multisigProposals) {
      return res.status(503).json({ error: "Multisig proposal store is not available." });
    }
    try {
      const network = req.body?.network ?? req.query?.network ?? req.get("x-kitewell-network") ?? NETWORK;
      res.json(multisigProposals.challenge(req.body?.account, network));
    } catch (error) {
      multisigError(res, error);
    }
  });

  app.post("/api/multisig/auth/session", (req, res) => {
    if (!multisigProposals) {
      return res.status(503).json({ error: "Multisig proposal store is not available." });
    }
    try {
      res.json(multisigProposals.openSession(req.body?.id, req.body?.xdr));
    } catch (error) {
      multisigError(res, error);
    }
  });

  app.get("/api/multisig/proposals", async (req, res) => {
    if (!multisigProposals) {
      return res.status(503).json({ error: "Multisig proposal store is not available." });
    }
    try {
      const session = multisigAuthorization(req);
      res.json(await multisigProposals.list(session));
    } catch (error) {
      multisigError(res, error);
    }
  });

  app.post("/api/multisig/proposals", async (req, res) => {
    if (!multisigProposals) {
      return res.status(503).json({ error: "Multisig proposal store is not available." });
    }
    try {
      const session = multisigAuthorization(req);
      if (req.body?.network != null && req.body.network !== session.network) {
        return res.status(400).json({ error: "Proposal network must match the authenticated session." });
      }
      const proposal = await multisigProposals.create({
        ...session,
        xdr: req.body?.xdr,
        description: req.body?.description,
      });
      res.status(201).json(proposal);
    } catch (error) {
      multisigError(res, error);
    }
  });

  app.get("/api/multisig/proposals/:id", async (req, res) => {
    if (!multisigProposals) {
      return res.status(503).json({ error: "Multisig proposal store is not available." });
    }
    try {
      const proposal = await multisigProposals.get({
        ...multisigAuthorization(req),
        id: req.params.id,
      });
      if (!proposal) return res.status(404).json({ error: "Proposal not found." });
      res.json(proposal);
    } catch (error) {
      multisigError(res, error);
    }
  });

  app.delete("/api/multisig/proposals/:id", async (req, res) => {
    if (!multisigProposals) {
      return res.status(503).json({ error: "Multisig proposal store is not available." });
    }
    try {
      const removed = await multisigProposals.remove({
        ...multisigAuthorization(req),
        id: req.params.id,
      });
      if (!removed) return res.status(404).json({ error: "Proposal not found." });
      res.status(204).end();
    } catch (error) {
      multisigError(res, error);
    }
  });

  app.post("/api/multisig/proposals/:id/signatures", async (req, res) => {
    if (!multisigProposals) {
      return res.status(503).json({ error: "Multisig proposal store is not available." });
    }
    try {
      const proposal = await multisigProposals.addSignatures({
        ...multisigAuthorization(req),
        id: req.params.id,
        xdr: req.body?.xdr,
        signature: req.body?.signature,
      });
      if (!proposal) return res.status(404).json({ error: "Proposal not found." });
      res.json(proposal);
    } catch (error) {
      multisigError(res, error);
    }
  });

  app.post("/api/multisig/proposals/:id/submit", async (req, res) => {
    if (!multisigProposals) {
      return res.status(503).json({ error: "Multisig proposal store is not available." });
    }
    try {
      const proposal = await multisigProposals.submit({
        ...multisigAuthorization(req),
        id: req.params.id,
      });
      if (!proposal) return res.status(404).json({ error: "Proposal not found." });
      res.json(proposal);
    } catch (error) {
      multisigError(res, error);
    }
  });

  app.get("/api/network", async (req, res) => {
    const parsed = validateRouteRequest("network", req, res);
    if (!parsed) return;
    // Without a selection this describes the server's own network.
    const selected = req.query.network ?? req.get("x-kitewell-network");
    const network = applyNetworkOverrides(
      selected === undefined ? resolveRequestNetwork(NETWORK) : parsed.network,
    );
    const contractId = contractIds[network.network];
    let instance = { status: contractId ? "configured" : "not_deployed", wasmHash: null };
    if (contractId) {
      try {
        instance = await readContractInstance(rpcFor(network.network), contractId);
      } catch {
        // Keep network configuration available during RPC outages.
      }
    }
    res.json({
      network: network.network,
      horizonUrl: network.horizonUrl,
      friendbotUrl: network.friendbotUrl,
      explorerBase: network.explorerBase,
      sorobanRpcUrl: network.sorobanRpcUrl,
      passphrase: network.passphrase,
      contract: { kitewell: contractId, ...instance },
    });
  });

  function registryRequest(network, res) {
    const contractId = network ? contractIds[network.network] : null;
    if (!contractId) {
      res.status(503).json({ error: "Kitewell contract is not configured" });
      return null;
    }
    return { ...network, contractId };
  }

  function registryFailure(res, error) {
    if (/archived|restore/i.test(error?.message || "")) {
      return res.status(502).json({ error: "Contract or registry entry is archived" });
    }
    if (error?.simulation && /not found|missing value|unknown contract/i.test(error.message)) {
      return res.status(404).json({ error: "Contract not found on selected network" });
    }
    return res.status(502).json({ error: "Soroban RPC request failed" });
  }

  app.get("/api/registry", async (req, res) => {
    const parsed = validateRouteRequest("registry", req, res);
    if (!parsed) return;
    const network = registryRequest(applyNetworkOverrides(parsed.network), res);
    if (!network) return;
    const client = rpcFor(network.network);
    const { contractId } = network;
    try {
      const [labName, builderCount, paused, admin, pendingAdmin] = await Promise.all([
        client.simulateRead(contractId, "lab_name"),
        client.simulateRead(contractId, "builder_count"),
        client.simulateRead(contractId, "paused"),
        client.simulateRead(contractId, "get_admin"),
        client.simulateRead(contractId, "get_pending_admin"),
      ]);
      res.json({
        contractId,
        labName: readValue(labName),
        builderCount: readValue(builderCount),
        paused: readValue(paused),
        admin: readValue(admin),
        pendingAdmin: readValue(pendingAdmin),
        ledger: Math.max(...[labName, builderCount, paused, admin, pendingAdmin]
          .map((result) => result?.ledger || 0)) || (await client.getLatestLedger()).sequence,
      });
    } catch (error) {
      registryFailure(res, error);
    }
  });

  app.get("/api/registry/builders", async (req, res) => {
    const parsed = validateRouteRequest("registryBuilders", req, res);
    if (!parsed) return;
    const network = registryRequest(applyNetworkOverrides(parsed.network), res);
    if (!network) return;
    const { start, limit } = parsed.query;
    const client = rpcFor(network.network);
    const { contractId } = network;
    try {
      // The contract itself enforces a 50-address cap. Count determines whether
      // another page exists even when this request uses the full cap.
      const [page, count] = await Promise.all([
        client.simulateRead(contractId, "list_builders", [start, limit]),
        client.simulateRead(contractId, "builder_count"),
      ]);
      const addresses = readValue(page) || [];
      const rows = await Promise.all(addresses.map(async (address) => ({
        address,
        name: readValue(await client.simulateRead(contractId, "get_builder", [address])),
      })));
      const next = start + rows.length;
      res.json({ start, limit, rows, nextStart: next < readValue(count) ? next : null });
    } catch (error) {
      registryFailure(res, error);
    }
  });

  app.get("/api/registry/builders/:address", async (req, res) => {
    const parsed = validateRouteRequest("registryBuilder", req, res);
    if (!parsed) return;
    const network = registryRequest(applyNetworkOverrides(parsed.network), res);
    if (!network) return;
    const { address } = parsed.params;
    try {
      const name = readValue(await rpcFor(network.network)
        .simulateRead(network.contractId, "get_builder", [address]));
      if (name === null) return res.status(404).json({ error: "Builder not found" });
      res.json({ address, name });
    } catch (error) {
      registryFailure(res, error);
    }
  });

  app.get("/api/account/:address", async (req, res) => {
    const parsed = validateRouteRequest("account", req, res);
    if (!parsed) return;
    const { address } = parsed.params;
    const network = applyNetworkOverrides(parsed.network);
    const key = cacheKey(network.network, address, "account");
    const owner = accountKey(network.network, address);
    const version = cacheVersion.get(owner) || 0;
    const hit = cached(key);
    if (hit) return res.json(hit);

    try {
      const account = await serverFor(network.network).loadAccount(address);
      const balances = mapBalances(account.balances);

      res.json(save(key, {
        id: account.id,
        sequence: account.sequenceNumber(),
        subentryCount: account.subentry_count,
        lastModifiedLedger: account.last_modified_ledger ?? null,
        thresholds: account.thresholds,
        balances,
        signers: account.signers || [],
        dataEntries: Object.entries(account.data_attr || {})
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([name, value]) => ({ name, value })),
        explorerUrl: `${network.explorerBase}/account/${address}`,
      }, owner, version));
    } catch (err) {
      const status = err?.response?.status || 404;
      res.status(status === 404 ? 404 : 502).json({
        error:
          status === 404
            ? `Account not found on ${network.label}. Fund with Friendbot first.`
            : "Horizon request failed",
        detail: err?.message,
      });
    }
  });

  app.get("/api/account/:address/balance-history", async (req, res) => {
    const { address } = req.params;
    if (!StellarSdk.StrKey.isValidEd25519PublicKey(address)) {
      return res.status(400).json({ error: "Invalid Stellar public key" });
    }

    const network = requestNetwork(req, res);
    if (!network) return;

    let asset;
    let interval;
    let range;
    let includeEvents;
    try {
      asset = normalizeAsset(req.query.asset);
      interval = normalizeInterval(req.query.interval);
      range = parseRange({
        from: req.query.from,
        to: req.query.to,
        interval,
      });
      includeEvents = parseIncludeEvents(req.query);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }

    const fromKey = parseTimeValue(req.query.from);
    const toKey = parseTimeValue(req.query.to);
    const key = `${network.network}:${address}:balance-history:${asset.key}:${fromKey ?? "default"}:${toKey ?? "default"}:${interval}:${includeEvents ? 1 : 0}`;
    const hit = balanceHistoryCache.get(key);
    if (hit) return res.json(hit);

    try {
      const server = serverFor(network.network);
      const account = await server.loadAccount(address);
      const result = await fetchBalanceHistory({
        server,
        address,
        account,
        asset,
        fromMs: range.fromMs,
        toMs: range.toMs,
        interval,
        includeEvents,
      });
      balanceHistoryCache.set(key, result);
      res.json(result);
    } catch (err) {
      if (err?.response?.status === 404) {
        return res.status(404).json({
          error: `Account not found on ${network.label}. Fund with Friendbot first.`,
          detail: err?.message,
        });
      }
      res.status(502).json({
        error: "Could not load balance history",
        detail: err?.message,
      });
    }
  });

  app.get("/api/accounts", async (req, res) => {
    const parsed = validateRouteRequest("accounts", req, res);
    if (!parsed) return;
    const rawAddresses = parsed.query.addresses;
    if (typeof rawAddresses !== "string" || rawAddresses.length === 0) {
      return res.status(400).json({ error: "Missing addresses query parameter" });
    }

    const requestedAddresses = rawAddresses.split(",");
    if (requestedAddresses.length > ACCOUNT_BATCH_MAX) {
      return res.status(400).json({
        error: `At most ${ACCOUNT_BATCH_MAX} addresses may be requested`,
      });
    }
    const addresses = [...new Set(requestedAddresses.map((address) => address.trim()))];

    const network = applyNetworkOverrides(parsed.network);

    const results = await Promise.all(addresses.map(async (address) => {
      if (!StellarSdk.StrKey.isValidEd25519PublicKey(address)) {
        return {
          address,
          account: null,
          error: {
            code: "invalid_address",
            message: "Invalid Stellar public key",
          },
        };
      }

      const key = cacheKey(network.network, address, "account");
      const owner = accountKey(network.network, address);
      const version = cacheVersion.get(owner) || 0;
      const hit = cached(key);
      if (hit) return { address, account: hit, error: null };

      try {
        const account = await serverFor(network.network).loadAccount(address);
        const mapped = {
          id: account.id,
          sequence: account.sequenceNumber(),
          subentryCount: account.subentry_count,
          lastModifiedLedger: account.last_modified_ledger ?? null,
          thresholds: account.thresholds,
          balances: mapBalances(account.balances),
          signers: account.signers || [],
          dataEntries: Object.entries(account.data_attr || {})
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([name, value]) => ({ name, value })),
          explorerUrl: `${network.explorerBase}/account/${address}`,
        };
        return {
          address,
          account: save(key, mapped, owner, version),
          error: null,
        };
      } catch (err) {
        const status = err?.response?.status;
        return {
          address,
          account: null,
          error: status === 404
            ? {
              code: "account_not_found",
              message: `Account not found on ${network.label}. Fund with Friendbot first.`,
            }
            : {
              code: "horizon_error",
              message: "Horizon request failed",
            },
        };
      }
    }));

    res.json({ results });
  });

  app.get("/api/payments/:address", async (req, res) => {
    const parsed = validateRouteRequest("payments", req, res);
    if (!parsed) return;
    const { address } = parsed.params;
    const { limit, cursor } = parsed.query;
    const network = applyNetworkOverrides(parsed.network);
    const key = cacheKey(network.network, address, `payments:${limit}:${cursor ?? ""}`);
    const owner = accountKey(network.network, address);
    const version = cacheVersion.get(owner) || 0;
    const hit = cached(key);
    if (hit) return res.json(hit);

    try {
      let request = serverFor(network.network)
        .payments()
        .forAccount(address)
        .limit(limit)
        .order("desc");

      // Embeds each payment's transaction record when supported
      if (typeof request.join === "function") {
        request = request.join("transactions");
      }

      // Paging backwards from the caller's cursor; omit it for the first page.
      if (cursor) request = request.cursor(cursor);

      const payments = await request.call();

      const records = payments.records
        .filter((p) => p.type === "payment")
        .map((p) => ({
          id: p.id,
          from: p.from,
          to: p.to,
          amount: p.amount,
          asset_type: p.asset_type,
          asset_code: p.asset_code || "XLM",
          transaction_hash: p.transaction_hash,
          created_at: p.created_at,
          ...mapTransactionFee(p.transaction),
          ...mapTransactionSources(p.transaction),
          ...(typeof p.transaction?.memo_type === "string"
            ? {
                memo_type: p.transaction.memo_type,
                memo: p.transaction.memo ?? null,
                memo_bytes: p.transaction.memo_bytes ?? null,
              }
            : {}),
          explorerUrl: `${network.explorerBase || EXPLORER_BASE}/tx/${p.transaction_hash}`,
        }));

      // A full page of raw records means there may be older ones; the cursor
      // is the last raw record (pre-filter) so nothing is skipped between pages.
      const lastRaw = payments.records[payments.records.length - 1];
      const nextCursor =
        payments.records.length < limit ? null : (lastRaw?.paging_token ?? null);

      res.json(save(key, { records, nextCursor }, owner, version));
    } catch (err) {
      if (err?.response?.status === 400) {
        return res.status(400).json({ error: "Invalid cursor" });
      }
      res.status(502).json({
        error: "Could not load payments",
        detail: err?.message,
      });
    }
  });

  app.get("/api/registry/events", async (req, res) => {
    const parsed = validateRouteRequest("registryEvents", req, res);
    if (!parsed) return;
    if (!store) {
      return res.status(503).json({ error: "Registry store is not available" });
    }
    try {
      const page = await listRegistryEvents(store, {
        cursor: parsed.query.cursor,
        limit: parsed.query.limit,
        kind: parsed.query.kind,
        address: parsed.query.address,
      });
      res.json(page);
    } catch (err) {
      console.error("registry events:", err?.message);
      res.status(500).json({ error: "Could not load registry events" });
    }
  });

  app.get("/api/stream/account/:address", (req, res) => {
    const parsed = validateRouteRequest("streamAccount", req, res);
    if (!parsed) return;
    const network = applyNetworkOverrides(parsed.network);
    gateway.handle(req, res, network);
  });

  return app;
}
