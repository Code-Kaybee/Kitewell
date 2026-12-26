import { createHmac, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import * as StellarSdk from "@stellar/stellar-sdk";
import {
  DEFAULT_NETWORK,
  SUPPORTED_NETWORKS,
  resolveRequestNetwork,
} from "./networkConfig.js";
import { formatErrorResponse } from "./errorResponseShape.js";
import { createMemoryStore } from "./store/memoryStore.js";
import { writeAuditEntryInTransaction } from "./auditLog.js";

export const AUTH_CHALLENGE_PREFIX = "auth:challenge:";
export const AUTH_REVOKED_PREFIX = "auth:revoked:";
export const DEFAULT_AUTH_HOME_DOMAIN = "kitewell.local";
export const DEFAULT_CHALLENGE_TTL_SEC = 300;
export const DEFAULT_TOKEN_TTL_SEC = 900;
export const MIN_TOKEN_SECRET_LENGTH = 32;
export const AUTH_SIGNATURE_SKEW_SEC = 60;

/** Error carrying an HTTP status and unified error code. */
export class AuthError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "AuthError";
    this.status = status;
    this.code = code;
  }
}

function readEnvString(env, name) {
  const raw = env?.[name];
  return typeof raw === "string" ? raw.trim() : "";
}

function readPositiveInt(env, name, fallback) {
  const text = readEnvString(env, name);
  if (!text) return fallback;
  if (!/^\d+$/.test(text) || Number(text) <= 0) {
    throw new Error(`Invalid ${name} "${text}": use a positive whole number.`);
  }
  return Number(text);
}

/**
 * Read and validate the authentication configuration.
 *
 * Authentication is enabled when AUTH_ENABLED is truthy, or when either
 * AUTH_SERVER_SEED or AUTH_TOKEN_SECRET is set without AUTH_ENABLED=false.
 * When enabled, both secrets are required and validated here so a bad
 * deployment stops at startup.
 */
export function resolveAuthConfig(env = process.env) {
  const enabledFlag = readEnvString(env, "AUTH_ENABLED").toLowerCase();
  if (enabledFlag === "0" || enabledFlag === "false") {
    return { enabled: false };
  }
  const seed = readEnvString(env, "AUTH_SERVER_SEED");
  const tokenSecret = readEnvString(env, "AUTH_TOKEN_SECRET");
  const explicitlyEnabled = enabledFlag === "1" || enabledFlag === "true";
  if (!explicitlyEnabled && !seed && !tokenSecret) {
    return { enabled: false };
  }

  const missing = [];
  if (!seed) missing.push("AUTH_SERVER_SEED");
  if (!tokenSecret) missing.push("AUTH_TOKEN_SECRET");
  if (missing.length > 0) {
    throw new Error(
      `Authentication is enabled but missing required environment variables: ${missing.join(", ")}.`,
    );
  }
  if (!StellarSdk.StrKey.isValidEd25519SecretSeed(seed)) {
    throw new Error("Invalid AUTH_SERVER_SEED: use a Stellar secret seed (S…).");
  }
  if (tokenSecret.length < MIN_TOKEN_SECRET_LENGTH) {
    throw new Error(
      `Invalid AUTH_TOKEN_SECRET: use at least ${MIN_TOKEN_SECRET_LENGTH} characters.`,
    );
  }
  const homeDomain =
    readEnvString(env, "AUTH_HOME_DOMAIN") || DEFAULT_AUTH_HOME_DOMAIN;
  const challengeTtlSec = readPositiveInt(
    env,
    "AUTH_CHALLENGE_TTL_SEC",
    DEFAULT_CHALLENGE_TTL_SEC,
  );
  const tokenTtlSec = readPositiveInt(env, "AUTH_TOKEN_TTL_SEC", DEFAULT_TOKEN_TTL_SEC);
  return {
    enabled: true,
    serverSeed: seed,
    tokenSecret,
    homeDomain,
    challengeTtlSec,
    tokenTtlSec,
  };
}

function challengeKey(hash) {
  return `${AUTH_CHALLENGE_PREFIX}${hash}`;
}

function revokedKey(tokenId) {
  return `${AUTH_REVOKED_PREFIX}${tokenId}`;
}

function base64url(buffer) {
  return Buffer.from(buffer).toString("base64url");
}

function signatureBytes(signature) {
  const value =
    typeof signature?.signature === "function"
      ? signature.signature()
      : signature?.signature;
  return value ? Buffer.from(value) : Buffer.alloc(0);
}

function textValue(value) {
  if (typeof value === "string") return value;
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    return Buffer.from(value).toString("utf8");
  }
  if (value && typeof value === "object" && typeof value.toString === "function") {
    return Buffer.from(value).toString("utf8");
  }
  return value === null || value === undefined ? "" : String(value);
}

function signatureMatches(keypair, hash, signature) {
  try {
    return keypair.verify(hash, signatureBytes(signature));
  } catch {
    return false;
  }
}

function isMissingAccountError(error) {
  return (
    error instanceof StellarSdk.NotFoundError ||
    error?.response?.status === 404 ||
    error?.status === 404
  );
}

function signerWeightFromAccount(account, masterKey) {
  const threshold =
    Number(
      account?.thresholds?.med_threshold ??
        account?.thresholds?.medium_threshold ??
        account?.thresholds?.medThreshold ??
        1,
    ) || 0;
  const rawSigners = Array.isArray(account?.signers) && account.signers.length > 0
    ? account.signers
    : [{ key: masterKey, weight: 1 }];
  const signers = rawSigners
    .filter((signer) => signer && typeof signer.key === "string")
    .map((signer) => ({
      key: signer.key,
      // A weight-0 signer has been disabled on the account and must stay 0.
      weight: Number(signer.weight) || 0,
    }));
  return { signers, threshold };
}

/**
 * Create the SEP-10 authentication service.
 *
 * @param {object} options
 * @param {string} options.serverSeed Stellar secret seed of the server signing key.
 * @param {string} options.tokenSecret HMAC secret for issued tokens.
 * @param {string} [options.homeDomain] Home domain used in the challenge.
 * @param {object} options.store Persistence handle (memory or file store).
 * @param {(network: string) => object} options.horizonFor Horizon loader per network.
 * @param {() => number} [options.now] Clock, injectable for tests.
 */
export function createAuthService({
  serverSeed,
  tokenSecret,
  homeDomain = DEFAULT_AUTH_HOME_DOMAIN,
  store = createMemoryStore(),
  horizonFor,
  now = () => Date.now(),
  challengeTtlSec = DEFAULT_CHALLENGE_TTL_SEC,
  tokenTtlSec = DEFAULT_TOKEN_TTL_SEC,
} = {}) {
  if (!StellarSdk.StrKey.isValidEd25519SecretSeed(serverSeed || "")) {
    throw new Error("A valid server signing seed is required.");
  }
  if (typeof tokenSecret !== "string" || tokenSecret.length < MIN_TOKEN_SECRET_LENGTH) {
    throw new Error("A token secret of at least 32 characters is required.");
  }
  if (typeof homeDomain !== "string" || !homeDomain.trim()) {
    throw new Error("A home domain is required.");
  }
  const serverKeypair = StellarSdk.Keypair.fromSecret(serverSeed);
  const serverPublicKey = serverKeypair.publicKey();

  function pruneExpiredChallengesInTx(tx) {
    const nowMs = now();
    const rows = tx.range({ prefix: AUTH_CHALLENGE_PREFIX });
    for (const row of rows) {
      if (!row.value || row.value.expiresAt <= nowMs) tx.delete(row.key);
    }
  }

  async function issueChallenge({ account, network = DEFAULT_NETWORK, requestId = null } = {}) {
    if (!StellarSdk.StrKey.isValidEd25519PublicKey(account)) {
      throw new AuthError(400, "INVALID_ACCOUNT", "A valid Stellar public key (G…) is required.");
    }
    // The server signs every challenge, so its own key could otherwise
    // redeem a challenge for itself without any client signature.
    if (account === serverPublicKey) {
      throw new AuthError(400, "INVALID_ACCOUNT", "The server signing account cannot authenticate.");
    }
    let config;
    try {
      config = resolveRequestNetwork(network);
    } catch (error) {
      throw new AuthError(400, "UNSUPPORTED_NETWORK", error.message);
    }
    const nowSec = Math.floor(now() / 1000);
    // Tolerate small client clock skew on the lower bound.
    const minTime = Math.max(0, nowSec - AUTH_SIGNATURE_SKEW_SEC);
    const maxTime = nowSec + challengeTtlSec;
    const nonce = randomBytes(24).toString("hex");

    let transaction;
    try {
      // TransactionBuilder increments the account sequence; starting at -1
      // produces the zero sequence SEP-10 requires.
      transaction = new StellarSdk.TransactionBuilder(
        new StellarSdk.Account(serverPublicKey, "-1"),
        {
          fee: StellarSdk.BASE_FEE,
          networkPassphrase: config.passphrase,
        },
      )
        .addOperation(
          StellarSdk.Operation.manageData({
            source: account,
            name: `${homeDomain} auth`,
            value: nonce,
          }),
        )
        .addOperation(
          StellarSdk.Operation.manageData({
            source: serverPublicKey,
            name: "web_auth_domain",
            value: homeDomain,
          }),
        )
        .setTimebounds(minTime, maxTime)
        .build();
    } catch (error) {
      throw new Error(`Could not build auth challenge: ${error.message}`);
    }
    transaction.sign(serverKeypair);
    const hash = transaction.hash().toString("hex");
    const record = {
      hash,
      account,
      network: config.network,
      serverAccount: serverPublicKey,
      homeDomain,
      nonce,
      minTime,
      maxTime,
      expiresAt: Math.min(maxTime, nowSec + challengeTtlSec) * 1000,
    };
    await store.transaction(async (tx) => {
      pruneExpiredChallengesInTx(tx);
      tx.put(challengeKey(hash), record);
      writeAuditEntryInTransaction(tx, {
        requestId,
        subject: account,
        network: config.network,
        action: "auth.challenge",
        params: { account, network: config.network, homeDomain },
        outcome: "challenge_issued",
      }, { now });
    });
    return {
      challenge: transaction.toXDR(),
      network: config.network,
      passphrase: config.passphrase,
      serverAccount: serverPublicKey,
      homeDomain,
      expiresAt: new Date(record.expiresAt).toISOString(),
    };
  }

  function findChallengeRecord(transactionXdr, requestedNetwork) {
    const candidates = [];
    if (requestedNetwork) {
      candidates.push(resolveRequestNetwork(requestedNetwork));
    } else {
      for (const id of SUPPORTED_NETWORKS) candidates.push(resolveRequestNetwork(id));
    }
    for (const config of candidates) {
      let transaction;
      try {
        transaction = StellarSdk.TransactionBuilder.fromXDR(transactionXdr, config.passphrase);
      } catch {
        continue;
      }
      if (transaction instanceof StellarSdk.FeeBumpTransaction) {
        throw new AuthError(400, "INVALID_CHALLENGE", "The challenge must be a base transaction.");
      }
      const hash = transaction.hash().toString("hex");
      const record = store.get(challengeKey(hash));
      if (record) return { transaction, record, config, hash };
      // Keep track of a parsed transaction so later checks can report a
      // clearer rejection instead of "wrong network".
    }
    return null;
  }

  async function signedWeightFor(record, transaction) {
    let account = null;
    try {
      account = await horizonFor(record.network).loadAccount(record.account);
    } catch (error) {
      if (!isMissingAccountError(error)) {
        throw new AuthError(
          502,
          "ACCOUNT_LOOKUP_FAILED",
          "Could not load the account signers from Horizon.",
        );
      }
    }
    const { signers, threshold } = signerWeightFromAccount(account, record.account);
    const hash = transaction.hash();
    let signedWeight = 0;
    let matched = 0;
    for (const signer of signers) {
      if (!(signer.weight > 0)) continue;
      // The server signature is on every challenge; it never counts as a client signer.
      if (signer.key === serverPublicKey) continue;
      let keypair;
      try {
        keypair = StellarSdk.Keypair.fromPublicKey(signer.key);
      } catch {
        continue;
      }
      if (transaction.signatures.some((signature) => signatureMatches(keypair, hash, signature))) {
        signedWeight += signer.weight;
        matched += 1;
      }
    }
    return { signedWeight, threshold, matched };
  }

  function tokenSignature(signingInput) {
    return createHmac("sha256", tokenSecret).update(signingInput).digest("base64url");
  }

  function issueToken(record, nowMs) {
    const iat = Math.floor(nowMs / 1000);
    const exp = iat + tokenTtlSec;
    const header = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
    const payload = base64url(
      JSON.stringify({
        sub: record.account,
        network: record.network,
        iat,
        exp,
        jti: randomBytes(16).toString("hex"),
      }),
    );
    const signingInput = `${header}.${payload}`;
    const token = `${signingInput}.${tokenSignature(signingInput)}`;
    const payloadValue = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return {
      token,
      subject: payloadValue.sub,
      network: payloadValue.network,
      issuedAt: new Date(iat * 1000).toISOString(),
      expiresAt: new Date(exp * 1000).toISOString(),
      issuedAtMs: iat * 1000,
      expiresAtMs: exp * 1000,
      tokenId: payloadValue.jti,
    };
  }

  async function verifyChallenge({ transaction: transactionXdr, network, requestId = null } = {}) {
    if (typeof transactionXdr !== "string" || !transactionXdr.trim()) {
      throw new AuthError(400, "MISSING_TRANSACTION", "Provide the signed challenge transaction.");
    }
    let requestedNetwork;
    if (network !== undefined && network !== null && network !== "") {
      try {
        requestedNetwork = resolveRequestNetwork(network).network;
      } catch (error) {
        throw new AuthError(400, "UNSUPPORTED_NETWORK", error.message);
      }
    }
    const found = findChallengeRecord(transactionXdr.trim(), requestedNetwork);
    if (!found) {
      throw new AuthError(
        401,
        "AUTH_CHALLENGE_UNKNOWN",
        "The challenge is unknown, expired or already used.",
      );
    }
    const { transaction, record, config, hash } = found;
    if (requestedNetwork && record.network !== requestedNetwork) {
      throw new AuthError(400, "NETWORK_MISMATCH", "The challenge belongs to another network.");
    }
    const nowMs = now();
    const nowSec = Math.floor(nowMs / 1000);
    if (record.expiresAt <= nowMs || Number(transaction.timeBounds?.maxTime ?? 0) < nowSec) {
      await store.delete(challengeKey(hash));
      throw new AuthError(401, "AUTH_CHALLENGE_EXPIRED", "The challenge has expired.");
    }
    if (Number(transaction.timeBounds?.minTime ?? 0) > nowSec + AUTH_SIGNATURE_SKEW_SEC) {
      throw new AuthError(401, "AUTH_CHALLENGE_NOT_YET_VALID", "The challenge is not valid yet.");
    }
    if (transaction.source !== serverPublicKey || String(transaction.sequence) !== "0") {
      throw new AuthError(400, "INVALID_CHALLENGE", "The challenge structure is invalid.");
    }
    const [firstOperation] = transaction.operations;
    if (
      !firstOperation ||
      firstOperation.type !== "manageData" ||
      firstOperation.source !== record.account ||
      firstOperation.name !== `${homeDomain} auth` ||
      (firstOperation.value !== undefined &&
        firstOperation.value !== null &&
        textValue(firstOperation.value) !== record.nonce)
    ) {
      throw new AuthError(400, "INVALID_CHALLENGE", "The challenge structure is invalid.");
    }
    const webAuthOperation = transaction.operations.find(
      (operation) =>
        operation.type === "manageData" && operation.name === "web_auth_domain",
    );
    if (webAuthOperation && textValue(webAuthOperation.value) !== record.homeDomain) {
      throw new AuthError(400, "INVALID_CHALLENGE", "The challenge home domain does not match.");
    }
    const hashBytes = transaction.hash();
    const serverSigned = transaction.signatures.some((signature) =>
      signatureMatches(serverKeypair, hashBytes, signature),
    );
    if (!serverSigned) {
      throw new AuthError(400, "AUTH_SERVER_SIGNATURE_MISSING", "The server signature is missing.");
    }

    const { signedWeight, threshold, matched } = await signedWeightFor(record, transaction);
    if (matched === 0 || signedWeight < threshold) {
      throw new AuthError(
        401,
        "AUTH_THRESHOLD_NOT_MET",
        `Signature weight ${signedWeight} is below the account's medium threshold ${threshold}.`,
      );
    }

    // Consume the challenge atomically so a replay cannot redeem it again.
    await store.transaction(async (tx) => {
      const existing = tx.get(challengeKey(hash));
      if (!existing) {
        throw new AuthError(
          401,
          "AUTH_CHALLENGE_USED",
          "The challenge is unknown, expired or already used.",
        );
      }
      tx.delete(challengeKey(hash));
      writeAuditEntryInTransaction(tx, {
        requestId,
        subject: record.account,
        network: record.network,
        action: "auth.verify",
        params: { account: record.account, challengeHash: hash },
        outcome: "token_issued",
      }, { now });
    });

    const issued = issueToken(record, nowMs);
    return { ...issued, serverAccount: serverPublicKey, homeDomain: record.homeDomain };
  }

  function verifyToken(authorization) {
    const match = /^Bearer\s+([^\s]+)$/i.exec(String(authorization ?? ""));
    if (!match) {
      throw new AuthError(401, "UNAUTHORIZED", "A bearer token is required.");
    }
    const parts = match[1].split(".");
    if (parts.length !== 3) {
      throw new AuthError(401, "INVALID_TOKEN", "The bearer token is malformed.");
    }
    const [headerPart, payloadPart, signaturePart] = parts;
    let header;
    let payload;
    try {
      header = JSON.parse(Buffer.from(headerPart, "base64url").toString("utf8"));
      payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8"));
    } catch {
      throw new AuthError(401, "INVALID_TOKEN", "The bearer token is malformed.");
    }
    if (header?.alg !== "HS256" || header?.typ !== "JWT") {
      throw new AuthError(401, "INVALID_TOKEN", "The bearer token uses an unsupported algorithm.");
    }
    const expected = Buffer.from(tokenSignature(`${headerPart}.${payloadPart}`), "utf8");
    const provided = Buffer.from(signaturePart, "utf8");
    if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
      throw new AuthError(401, "INVALID_TOKEN", "The bearer token signature is invalid.");
    }
    if (
      typeof payload?.sub !== "string" ||
      !payload.sub ||
      typeof payload?.network !== "string" ||
      !Number.isFinite(payload?.exp) ||
      !Number.isFinite(payload?.iat) ||
      typeof payload?.jti !== "string" ||
      !payload.jti
    ) {
      throw new AuthError(401, "INVALID_TOKEN", "The bearer token is missing claims.");
    }
    if (!SUPPORTED_NETWORKS.includes(payload.network)) {
      throw new AuthError(401, "INVALID_TOKEN", "The bearer token names an unsupported network.");
    }
    const nowMs = now();
    if (payload.exp * 1000 <= nowMs) {
      throw new AuthError(401, "TOKEN_EXPIRED", "The bearer token has expired.");
    }
    const revoked = store.get(revokedKey(payload.jti));
    if (revoked) {
      if (revoked.expiresAt > nowMs) {
        throw new AuthError(401, "TOKEN_REVOKED", "The bearer token has been revoked.");
      }
      void store.delete(revokedKey(payload.jti));
    }
    return {
      subject: payload.sub,
      network: payload.network,
      issuedAtMs: payload.iat * 1000,
      expiresAtMs: payload.exp * 1000,
      tokenId: payload.jti,
    };
  }

  async function revokeToken({ tokenId, expiresAtMs, subject = null, network = null, requestId = null }) {
    if (typeof tokenId !== "string" || !tokenId) {
      throw new AuthError(400, "INVALID_TOKEN_ID", "A token id is required.");
    }
    const expiresAt = Number(expiresAtMs);
    if (!Number.isFinite(expiresAt) || expiresAt <= 0) {
      throw new AuthError(400, "INVALID_TOKEN_ID", "A valid token expiry is required.");
    }
    await store.transaction(async (tx) => {
      const nowMs = now();
      const rows = tx.range({ prefix: AUTH_REVOKED_PREFIX });
      for (const row of rows) {
        if (!row.value || row.value.expiresAt <= nowMs) tx.delete(row.key);
      }
      tx.put(revokedKey(tokenId), { expiresAt });
      writeAuditEntryInTransaction(tx, {
        requestId,
        subject: subject ?? "anonymous",
        network,
        action: "auth.revoke",
        params: { tokenId },
        outcome: "token_revoked",
      }, { now });
    });
    return { tokenId, revoked: true, expiresAt: new Date(expiresAt).toISOString() };
  }

  /** Attach req.auth and req.subject when a valid bearer token is present. */
  function optionalMiddleware() {
    return function optionalAuth(req, _res, next) {
      const authorization = req.get?.("authorization") ?? req.headers?.authorization;
      if (authorization) {
        try {
          req.auth = verifyToken(authorization);
          req.subject = req.auth.subject;
        } catch {
          // Routes that require auth report the reason themselves.
        }
      }
      next();
    };
  }

  /** Require a valid bearer token; 401 with the unified error shape otherwise. */
  function requireMiddleware() {
    return function requireAuth(req, res, next) {
      const authorization = req.get?.("authorization") ?? req.headers?.authorization;
      try {
        req.auth = req.auth ?? verifyToken(authorization);
        req.subject = req.auth.subject;
        next();
      } catch (error) {
        if (error instanceof AuthError) {
          return res.status(error.status).json(formatErrorResponse(error.code, error.message));
        }
        return res
          .status(500)
          .json(formatErrorResponse("AUTH_ERROR", "Could not verify the bearer token."));
      }
    };
  }

  return {
    serverAccount: serverPublicKey,
    homeDomain,
    issueChallenge,
    verifyChallenge,
    verifyToken,
    revokeToken,
    optionalMiddleware,
    requireMiddleware,
  };
}

/** Hash helper exposed for tests that need to log a challenge digest. */
export function digestXdr(xdr) {
  return createHash("sha256").update(String(xdr ?? "")).digest("hex");
}
