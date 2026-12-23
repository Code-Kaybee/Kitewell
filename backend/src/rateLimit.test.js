import test from "node:test";
import assert from "node:assert/strict";

import * as StellarSdk from "@stellar/stellar-sdk";

import { createApp } from "./app.js";
import { addressKey, parseTrustProxy } from "./clientKey.js";
import {
  DEFAULT_BUDGETS,
  createMemoryStore,
  createRateLimiter,
  rateLimitOptionsFromEnv,
  routeGroup,
} from "./rateLimit.js";

/** Controllable epoch-millisecond clock so no test ever sleeps. */
function createClock(start = 1_700_000_000_000) {
  let current = start;
  return {
    now: () => current,
    advance(ms) {
      current += ms;
      return current;
    },
  };
}

/** Minimal Express res double that records status, headers and JSON body. */
function fakeResponse() {
  const res = {
    statusCode: 200,
    headers: {},
    body: undefined,
    setHeader(name, value) {
      res.headers[name.toLowerCase()] = String(value);
    },
    status(code) {
      res.statusCode = code;
      return res;
    },
    json(payload) {
      res.body = payload;
      return res;
    },
  };
  return res;
}

/** Run one upstream read through the middleware and report what it did. */
function call(middleware, request) {
  const req = typeof request === "string" ? { ip: request } : request;
  const res = fakeResponse();
  let nexted = false;
  middleware({ method: "GET", originalUrl: "/api/account/G", ...req }, res, () => {
    nexted = true;
  });
  return { res, nexted, remaining: res.headers["ratelimit-remaining"] };
}

const A = "203.0.113.7";
const B = "198.51.100.2";

test("a full bucket allows its budget, then answers 429 until the next token", () => {
  const clock = createClock();
  const limiter = createRateLimiter({ budgets: { upstream: 3 }, now: clock.now });

  const allowed = [1, 2, 3].map(() => call(limiter, A));
  assert.deepEqual(allowed.map(({ nexted }) => nexted), [true, true, true]);
  assert.deepEqual(allowed.map(({ remaining }) => remaining), ["2", "1", "0"]);
  assert.deepEqual(allowed.map(({ res }) => res.headers["ratelimit-reset"]), ["20", "40", "60"]);
  assert.equal(allowed[0].res.headers["ratelimit-limit"], "3");
  assert.equal(allowed[2].res.headers["retry-after"], undefined);

  const blocked = call(limiter, A);
  assert.equal(blocked.nexted, false);
  assert.equal(blocked.res.statusCode, 429);
  assert.equal(blocked.remaining, "0");
  assert.equal(blocked.res.headers["ratelimit-reset"], "60");
  assert.equal(blocked.res.headers["retry-after"], "20");
  assert.deepEqual(blocked.res.body, { error: "Too many requests", retryAfterMs: 20_000 });

  clock.advance(19_999);
  assert.equal(call(limiter, A).nexted, false);
  clock.advance(1);
  assert.equal(call(limiter, A).nexted, true, "waiting exactly Retry-After is enough");
});

test("no window boundary lets a client burst past its budget", () => {
  const clock = createClock(0);
  const limiter = createRateLimiter({ budgets: { upstream: 10 }, now: clock.now });
  const burst = () => Array.from({ length: 30 }, () => call(limiter, A)).filter(({ nexted }) => nexted).length;

  clock.advance(59_999);
  assert.equal(burst(), 10);
  clock.advance(2); // a fixed window would allow ten more here
  assert.equal(burst(), 0);
  clock.advance(30_000);
  assert.equal(burst(), 5, "half a window refills half the budget");
  clock.advance(3_600_000);
  assert.equal(burst(), 10, "an idle bucket never holds more than its budget");
});

test("a clock that moves backwards neither refills nor locks a client out", () => {
  const clock = createClock();
  const limiter = createRateLimiter({ budgets: { upstream: 2 }, now: clock.now });
  call(limiter, A);
  call(limiter, A);
  clock.advance(-3_600_000);
  const blocked = call(limiter, A);
  assert.equal(blocked.nexted, false);
  assert.equal(blocked.res.headers["retry-after"], "30");
  clock.advance(30_000);
  assert.equal(call(limiter, A).nexted, true);
});

test("clients and route groups have separate budgets", () => {
  const limiter = createRateLimiter({ budgets: { cheap: 2, upstream: 1, streams: 1, writes: 1 }, now: () => 0 });
  const read = { ip: A };
  assert.equal(call(limiter, read).nexted, true);
  assert.equal(call(limiter, read).nexted, false);
  assert.equal(call(limiter, { ip: B }).nexted, true);
  assert.equal(call(limiter, { ip: A, originalUrl: "/api/stream/account/G" }).nexted, true);
  assert.equal(call(limiter, { ip: A, method: "POST" }).nexted, true);
  const cheap = call(limiter, { ip: A, originalUrl: "/api/other" });
  assert.equal(cheap.res.headers["ratelimit-limit"], "2");
});

test("routes are grouped by what they cost", () => {
  const group = (originalUrl, method = "GET") => routeGroup({ originalUrl, method });
  assert.equal(group("/api/account/G?network=TESTNET"), "upstream");
  assert.equal(group("/API/Payments/G"), "upstream");
  assert.equal(group("/api/registry/builders"), "upstream");
  assert.equal(group("/api/network"), "upstream");
  assert.equal(group("/api/networks"), "cheap");
  assert.equal(group("/api/stream/account/G"), "streams");
  assert.equal(group("/api/account/G", "DELETE"), "writes");
  assert.equal(group("/api/account/G", "HEAD"), "upstream");
});

test("a budget of zero disables the group's routes", () => {
  const limiter = createRateLimiter({ budgets: { writes: 0 } });
  const { res, nexted } = call(limiter, { ip: A, method: "POST" });
  assert.equal(nexted, false);
  assert.equal(res.statusCode, 403);
  assert.equal(res.headers["ratelimit-limit"], "0");
  assert.equal(res.headers["retry-after"], undefined);
  assert.equal(call(limiter, A).nexted, true);
});

test("addresses are normalised to one key per client", () => {
  assert.equal(addressKey(" 192.0.2.1:443 "), "192.0.2.1");
  assert.equal(addressKey("::ffff:192.0.2.1"), "192.0.2.1");
  assert.equal(addressKey("::ffff:c000:201"), "192.0.2.1");
  assert.equal(addressKey("[2001:db8::1]:443"), addressKey("2001:0DB8:0:0:ffff::9"));
  assert.equal(addressKey("fe80::1%en0"), addressKey("fe80::2"));
  assert.notEqual(addressKey("2001:db8:0:1::1"), addressKey("2001:db8:0:2::1"));
  assert.equal(addressKey("2001:db8:0:1::1", 48), addressKey("2001:db8:0:2::1", 48));
  assert.equal(addressKey("2001:db8:0:1f::", 60), addressKey("2001:db8:0:10::", 60));
  assert.notEqual(addressKey("2001:db8::1", 128), addressKey("2001:db8::2", 128));
  for (const junk of ["", "unknown", "1.2.3", "a, b", undefined]) assert.equal(addressKey(junk), null);
});

test("junk in place of an address falls back to the peer, then to one shared key", () => {
  const limiter = createRateLimiter({ budgets: { upstream: 1 }, now: () => 0 });
  const socket = { remoteAddress: A };
  assert.equal(call(limiter, { ip: "junk-1", socket }).nexted, true);
  assert.equal(call(limiter, { ip: "junk-2", socket }).nexted, false);
  assert.equal(call(limiter, {}).nexted, true);
  assert.equal(call(limiter, { ip: "junk-3" }).nexted, false);
});

test("a flood of new clients cannot reset a limited client's bucket", () => {
  const clock = createClock();
  const store = createMemoryStore({ maxEntries: 20 });
  const limiter = createRateLimiter({ budgets: { upstream: 2 }, store, now: clock.now });
  call(limiter, A);
  call(limiter, A);
  assert.equal(call(limiter, A).nexted, false);

  let admitted = 0;
  for (let i = 0; i < 500; i += 1) if (call(limiter, `10.0.${i >> 8}.${i & 255}`).nexted) admitted += 1;
  assert.equal(store.buckets.size, 20);
  assert.equal(admitted, 19 + 2, "beyond the cap, newcomers share one budget");
  assert.equal(call(limiter, A).nexted, false, "still limited after the flood");

  clock.advance(60_000); // everything has refilled, so the oldest buckets can go
  assert.equal(call(limiter, B).nexted, true);
  assert.equal(store.buckets.has(`upstream|ip:${B}`), true);
  assert.ok(store.buckets.size <= 20);
});

test("a verified subject replaces the address only for the configured groups", () => {
  const limiter = createRateLimiter({
    budgets: { upstream: 1, writes: 1 },
    subjectGroups: ["writes"],
    now: () => 0,
  });
  const as = (subject, ip, method) => call(limiter, { ip, method, auth: { subject } }).nexted;
  assert.equal(as("alice", A, "POST"), true);
  assert.equal(as("alice", B, "POST"), false, "same person, another address");
  assert.equal(as("bob", A, "POST"), true, "same address, another person");
  assert.equal(as("alice", A, "GET"), true);
  assert.equal(as("bob", A, "GET"), false, "reads are still counted by address");
  assert.equal(call(limiter, { ip: A, method: "POST" }).nexted, true, "anonymous callers use the address");
});

test("another store can be supplied, and its failure reaches the error handler", async () => {
  const seen = [];
  const limiter = createRateLimiter({
    now: () => 5,
    store: {
      async consume(request) {
        seen.push(request);
        if (seen.length > 1) throw new Error("store down");
        return { allowed: false, remaining: 0, resetMs: 1500, retryAfterMs: 1001 };
      },
    },
  });
  const req = { method: "GET", originalUrl: "/api/account/G", ip: A };
  const res = fakeResponse();
  await limiter(req, res, assert.fail);
  assert.deepEqual(seen[0], { group: "upstream", client: `ip:${A}`, max: 60, windowMs: 60_000, now: 5 });
  assert.equal(res.statusCode, 429);
  assert.equal(res.headers["retry-after"], "2");

  let failure;
  await limiter(req, fakeResponse(), (error) => { failure = error; });
  assert.match(failure.message, /store down/);
});

test("options come from the environment, and a bad value names its variable", () => {
  assert.deepEqual(rateLimitOptionsFromEnv({}).budgets, { ...DEFAULT_BUDGETS });
  const options = rateLimitOptionsFromEnv({
    RATE_LIMIT_MAX: "7",
    RATE_LIMIT_WRITES_MAX: "0",
    RATE_LIMIT_STREAMS_MAX: " ",
    RATE_LIMIT_SUBJECT_GROUPS: "Writes, upstream",
  });
  assert.deepEqual(options.budgets, { cheap: 7, upstream: 7, streams: 7, writes: 0 });
  assert.deepEqual(options.subjectGroups, ["writes", "upstream"]);
  for (const [name, value] of [
    ["RATE_LIMIT_MAX", "-1"],
    ["RATE_LIMIT_CHEAP_MAX", "many"],
    ["RATE_LIMIT_WINDOW_MS", "0"],
    ["RATE_LIMIT_IPV6_PREFIX", "129"],
    ["RATE_LIMIT_SUBJECT_GROUPS", "admins"],
  ]) {
    assert.throws(() => rateLimitOptionsFromEnv({ [name]: value }), new RegExp(name));
  }
});

test("TRUST_PROXY takes hops or ranges and refuses anything broader", () => {
  assert.equal(parseTrustProxy(undefined), false);
  assert.equal(parseTrustProxy("0"), false);
  assert.equal(parseTrustProxy(" 2 "), 2);
  assert.deepEqual(parseTrustProxy("10.0.0.0/8, ::1"), ["10.0.0.0/8", "::1"]);
  for (const bad of ["true", "-1", "10.0.0.0/33", "0.0.0.0/0", "proxy.example"]) {
    assert.throws(() => parseTrustProxy(bad), /TRUST_PROXY/);
  }
});

/** Two requests through a real app; returns their statuses. */
async function statuses(t, env, forwarded) {
  t.mock.method(console, "log", () => {});
  const horizon = { async loadAccount() { throw Object.assign(new Error("no"), { response: { status: 404 } }); } };
  const app = createApp({ horizon, env: { RATE_LIMIT_MAX: "1", ...env } });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/account/${StellarSdk.Keypair.random().publicKey()}`;
  try {
    const result = [];
    for (const value of forwarded) {
      result.push((await fetch(url, { headers: { "x-forwarded-for": value } })).status === 429);
    }
    return result;
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test("proxy trust decides whether forwarded addresses count", async (t) => {
  const two = [A, B];
  assert.deepEqual(await statuses(t, {}, two), [false, true], "no proxy: the header is ignored");
  assert.deepEqual(await statuses(t, { TRUST_PROXY: "1" }, two), [false, false], "two clients, two buckets");
  assert.deepEqual(await statuses(t, { TRUST_PROXY: "127.0.0.0/8" }, two), [false, false]);
  assert.deepEqual(await statuses(t, { TRUST_PROXY: "10.0.0.0/8" }, two), [false, true], "peer is not a trusted proxy");
  assert.deepEqual(
    await statuses(t, { TRUST_PROXY: "1" }, [`9.9.9.1, ${A}`, `9.9.9.2 ,  ${A}:5000`, "junk", "junk2"]),
    [false, true, false, true],
    "only the trusted hop's entry counts, and junk shares the peer's bucket",
  );
  assert.deepEqual(await statuses(t, { TRUST_PROXY: "2" }, [`${A}, 10.0.0.1`, `${B}, 10.0.0.1`]), [false, false]);
});

test("/health is never limited", async (t) => {
  t.mock.method(console, "log", () => {});
  const server = createApp({ env: { RATE_LIMIT_MAX: "0" } }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/health`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("ratelimit-limit"), null);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
