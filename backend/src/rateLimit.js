import { DEFAULT_IPV6_PREFIX, clientKey } from "./clientKey.js";

/**
 * Token-bucket rate limiting per client and route group, dependency-free.
 *
 * A bucket holds up to `max` tokens and refills at `max` per `windowMs`, so no
 * moment exists at which more than `max` requests can be made at once. Each
 * group has its own budget and its own buckets.
 */

export const DEFAULT_WINDOW_MS = 60_000;

/** Requests per window for each route group. */
export const DEFAULT_BUDGETS = Object.freeze({
  /** Answered from this process alone. */
  cheap: 120,
  /** Calls Horizon or Soroban RPC. */
  upstream: 60,
  /** Opens a long-lived event stream. */
  streams: 20,
  /** Anything that is not a read. */
  writes: 20,
});

export const ROUTE_GROUPS = Object.freeze(Object.keys(DEFAULT_BUDGETS));

/** Buckets kept in memory before new clients start sharing one. */
export const DEFAULT_MAX_ENTRIES = 10_000;

/** How many of the oldest buckets one request may check for removal. */
const EVICTION_SCAN = 8;

/**
 * In-memory store. Any object with the same `consume` method can replace it;
 * it may return a promise, and must take the token atomically.
 *
 * At `maxEntries` only buckets that have refilled completely are dropped,
 * since a full bucket is the same as no bucket. If none has, new clients share
 * one overflow bucket per group. A flood of new addresses therefore cannot
 * push out, and so reset, the bucket of a client that is being limited.
 */
export function createMemoryStore({ maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
  const buckets = new Map(); // key -> { tokens, updatedAt, max, windowMs }, least recently used first
  const overflow = new Map(); // group -> bucket

  function refill(bucket, now) {
    // A clock that moved back adds nothing and restarts the count from there.
    const elapsed = Math.max(0, now - bucket.updatedAt);
    bucket.tokens = Math.min(bucket.max, bucket.tokens + (elapsed * bucket.max) / bucket.windowMs);
    bucket.updatedAt = now;
  }

  function evictRefilled(now) {
    let scanned = 0;
    for (const [key, bucket] of buckets) {
      if (buckets.size < maxEntries || scanned >= EVICTION_SCAN) return;
      scanned += 1;
      const tokens = bucket.tokens + (Math.max(0, now - bucket.updatedAt) * bucket.max) / bucket.windowMs;
      if (tokens >= bucket.max) buckets.delete(key);
    }
  }

  function bucketFor(group, client, max, windowMs, now) {
    const key = `${group}|${client}`;
    const known = buckets.get(key);
    if (known) {
      buckets.delete(key); // re-inserted below, as the most recently used
      buckets.set(key, known);
      return known;
    }
    if (buckets.size >= maxEntries) evictRefilled(now);
    const created = { tokens: max, updatedAt: now, max, windowMs };
    if (buckets.size < maxEntries) {
      buckets.set(key, created);
      return created;
    }
    if (!overflow.has(group)) overflow.set(group, created);
    return overflow.get(group);
  }

  return {
    buckets,
    overflow,
    /**
     * Take one token if there is one.
     * @returns {{ allowed: boolean, remaining: number, resetMs: number, retryAfterMs: number }}
     *   `resetMs` is the time until the bucket is full, `retryAfterMs` the time
     *   until the next token (0 when allowed).
     */
    consume({ group, client, max, windowMs, now }) {
      const bucket = bucketFor(group, client, max, windowMs, now);
      refill(bucket, now);
      // Tolerate rounding, so a client that waits exactly Retry-After gets in.
      const allowed = bucket.tokens >= 1 - 1e-9;
      if (allowed) bucket.tokens = Math.max(0, bucket.tokens - 1);
      const msPerToken = windowMs / max;
      return {
        allowed,
        remaining: Math.floor(bucket.tokens + 1e-9),
        resetMs: Math.ceil((max - bucket.tokens) * msPerToken),
        retryAfterMs: allowed ? 0 : Math.ceil((1 - bucket.tokens) * msPerToken),
      };
    },
  };
}

/** The group a request on `/api` belongs to. */
export function routeGroup(req) {
  if (!["GET", "HEAD", "OPTIONS"].includes(req.method ?? "GET")) return "writes";
  const path = (req.originalUrl ?? req.url ?? "").split("?")[0].toLowerCase();
  if (path.startsWith("/api/stream/")) return "streams";
  if (/^\/api\/(account|accounts|payments|registry|network|sponsor)(\/|$)/.test(path)) return "upstream";
  return "cheap";
}

/**
 * Create the rate-limiting middleware.
 *
 * @param {object} [options]
 * @param {number} [options.windowMs] Time for an empty bucket to refill.
 * @param {Partial<Record<string, number>>} [options.budgets] Requests per
 *   window for each group; `0` disables the group's routes.
 * @param {(req) => string} [options.groupOf] Picks a request's group.
 * @param {number} [options.ipv6Prefix] Bits that identify an IPv6 client.
 * @param {string[]} [options.subjectGroups] Groups that count a signed-in
 *   caller by who they are instead of by address.
 * @param {(req) => string|undefined} [options.subjectOf] Returns the caller's
 *   verified identity. It must never read an unverified header.
 * @param {{ consume: Function }} [options.store] Where buckets are kept.
 * @param {() => number} [options.now] Clock returning epoch milliseconds.
 * @returns {import("express").RequestHandler}
 */
export function createRateLimiter({
  windowMs = DEFAULT_WINDOW_MS,
  budgets = {},
  groupOf = routeGroup,
  ipv6Prefix = DEFAULT_IPV6_PREFIX,
  subjectGroups = [],
  subjectOf = (req) => req.auth?.subject,
  store = createMemoryStore(),
  now = Date.now,
} = {}) {
  const limits = { ...DEFAULT_BUDGETS, ...budgets };

  function keyOf(req, group) {
    const subject = subjectGroups.includes(group) ? subjectOf(req) : undefined;
    return typeof subject === "string" && subject !== ""
      ? `subject:${subject}`
      : `ip:${clientKey(req, ipv6Prefix)}`;
  }

  return function rateLimit(req, res, next) {
    const group = groupOf(req);
    const max = limits[group];
    res.setHeader("RateLimit-Limit", String(max));

    if (max === 0) {
      res.setHeader("RateLimit-Remaining", "0");
      return res.status(403).json({ error: "This route is disabled" });
    }

    const respond = (result) => {
      res.setHeader("RateLimit-Remaining", String(result.remaining));
      res.setHeader("RateLimit-Reset", String(Math.ceil(result.resetMs / 1000)));
      if (result.allowed) return next();
      res.setHeader("Retry-After", String(Math.ceil(result.retryAfterMs / 1000)));
      return res.status(429).json({
        error: "Too many requests",
        retryAfterMs: result.retryAfterMs,
      });
    };

    const result = store.consume({ group, client: keyOf(req, group), max, windowMs, now: now() });
    if (typeof result?.then === "function") return result.then(respond).catch(next);
    return respond(result);
  };
}

function wholeNumber(env, name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const text = typeof env[name] === "string" ? env[name].trim() : "";
  if (text === "") return fallback;
  const value = Number(text);
  if (!/^\d+$/.test(text) || value < min || value > max) {
    throw new Error(`Invalid ${name} "${text}": use a whole number of at least ${min}${max === Number.MAX_SAFE_INTEGER ? "" : ` and at most ${max}`}.`);
  }
  return value;
}

/**
 * Read the limiter's options from the environment. A set `RATE_LIMIT_MAX`
 * replaces every group's default; `RATE_LIMIT_<GROUP>_MAX` overrides one group.
 *
 * @throws {Error} Naming the variable, when a value is not usable.
 */
export function rateLimitOptionsFromEnv(env = process.env) {
  const shared = wholeNumber(env, "RATE_LIMIT_MAX", undefined);
  const budgets = Object.fromEntries(
    ROUTE_GROUPS.map((group) => [
      group,
      wholeNumber(env, `RATE_LIMIT_${group.toUpperCase()}_MAX`, shared ?? DEFAULT_BUDGETS[group]),
    ]),
  );
  const subjectGroups = (env.RATE_LIMIT_SUBJECT_GROUPS ?? "")
    .split(",").map((group) => group.trim().toLowerCase()).filter(Boolean);
  const unknown = subjectGroups.find((group) => !ROUTE_GROUPS.includes(group));
  if (unknown) {
    throw new Error(`Invalid RATE_LIMIT_SUBJECT_GROUPS "${unknown}": use any of ${ROUTE_GROUPS.join(", ")}.`);
  }
  return {
    windowMs: wholeNumber(env, "RATE_LIMIT_WINDOW_MS", DEFAULT_WINDOW_MS, { min: 1 }),
    budgets,
    ipv6Prefix: wholeNumber(env, "RATE_LIMIT_IPV6_PREFIX", DEFAULT_IPV6_PREFIX, { min: 1, max: 128 }),
    subjectGroups,
    maxEntries: wholeNumber(env, "RATE_LIMIT_MAX_ENTRIES", DEFAULT_MAX_ENTRIES, { min: 1 }),
  };
}
