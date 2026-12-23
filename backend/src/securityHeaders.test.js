import test from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";

import { createApp } from "./app.js";

const ADDRESS = StellarSdk.Keypair.random().publicKey();

/** Request `path` from an app whose Horizon has no such account. */
async function headersOf(t, path, init) {
  t.mock.method(console, "log", () => {});
  const horizon = {
    async loadAccount() {
      throw Object.assign(new Error("missing"), { response: { status: 404 } });
    },
  };
  const app = createApp({ horizon, env: {} });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const abort = new AbortController();
  try {
    const { headers } = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      ...init,
      signal: abort.signal,
    });
    return headers;
  } finally {
    abort.abort();
    app.locals.closeStreams();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

for (const path of ["/health", "/api/network", `/api/account/${ADDRESS}`, "/no-such-route"]) {
  test(`${path.replace(ADDRESS, ":address")} carries the security headers`, async (t) => {
    const headers = await headersOf(t, path);
    assert.equal(headers.get("x-content-type-options"), "nosniff");
    assert.equal(headers.get("referrer-policy"), "no-referrer");
    assert.equal(headers.get("cross-origin-resource-policy"), "same-origin");
    // Express's own 404 page sets a stricter-or-equal policy of its own.
    assert.match(headers.get("content-security-policy"), /^default-src 'none'/);
  });
}

test("account answers are not stored, other answers are left alone", async (t) => {
  assert.equal((await headersOf(t, `/api/account/${ADDRESS}`)).get("cache-control"), "no-store");
  assert.equal((await headersOf(t, "/api/payments/invalid")).get("cache-control"), "no-store");
  assert.equal((await headersOf(t, "/api/network")).get("cache-control"), null);
});

test("a cross-origin page can still read the API", async (t) => {
  const headers = await headersOf(t, "/health", { headers: { origin: "https://site.example" } });
  assert.equal(headers.get("access-control-allow-origin"), "https://site.example");
});
