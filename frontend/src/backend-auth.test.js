import { beforeEach, describe, expect, it, vi } from "vitest";
import * as StellarSdk from "@stellar/stellar-sdk";
import { signInToBackend, signOutFromBackend } from "./backendAuth";
import {
  clearBackendSession,
  getBackendSession,
  getBackendToken,
  setBackendSession,
} from "./backendSessionStore";
import { getActiveNetwork } from "./network";

const PASSPHRASE = StellarSdk.Networks.TESTNET;
const SERVER = StellarSdk.Keypair.random();
const CLIENT = StellarSdk.Keypair.random();
const HOME_DOMAIN = "kitewell.test";

function base64json(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function fakeToken(account, nowSec) {
  const header = base64json({ alg: "HS256", typ: "JWT" });
  const payload = base64json({
    sub: account,
    network: "TESTNET",
    iat: nowSec,
    exp: nowSec + 900,
    jti: "token-id-1",
  });
  return `${header}.${payload}.signature`;
}

function challengeXdr(nowMs) {
  const tx = new StellarSdk.TransactionBuilder(
    new StellarSdk.Account(SERVER.publicKey(), "-1"),
    { fee: StellarSdk.BASE_FEE, networkPassphrase: PASSPHRASE },
  )
    .addOperation(
      StellarSdk.Operation.manageData({
        source: CLIENT.publicKey(),
        name: `${HOME_DOMAIN} auth`,
        value: "nonce-1",
      }),
    )
    .addOperation(
      StellarSdk.Operation.manageData({
        source: SERVER.publicKey(),
        name: "web_auth_domain",
        value: HOME_DOMAIN,
      }),
    )
    .setTimebounds(0, Math.floor(nowMs / 1000) + 300)
    .build();
  tx.sign(SERVER);
  return tx.toXDR();
}

beforeEach(() => {
  clearBackendSession();
});

describe("signInToBackend", () => {
  it("completes the SEP-10 flow and keeps the token in memory only", async () => {
    const nowMs = Date.now();
    const challenge = challengeXdr(nowMs);
    const token = fakeToken(CLIENT.publicKey(), Math.floor(nowMs / 1000));
    const calls = [];
    const fetchFn = vi.fn(async (url, options = {}) => {
      calls.push([url, options]);
      if (url.includes("/api/auth?")) {
        return new Response(
          JSON.stringify({
            challenge,
            serverAccount: SERVER.publicKey(),
            network: "TESTNET",
            homeDomain: HOME_DOMAIN,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/auth") && options.method === "POST") {
        return new Response(
          JSON.stringify({
            token,
            subject: CLIENT.publicKey(),
            network: "TESTNET",
            expiresAtMs: nowMs + 900_000,
            tokenId: "token-id-1",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected call ${url}`);
    });
    const sign = vi.fn(async (unsignedXdr) => {
      const tx = StellarSdk.TransactionBuilder.fromXDR(unsignedXdr, PASSPHRASE);
      tx.sign(CLIENT);
      return tx.toXDR();
    });

    const result = await signInToBackend({
      account: CLIENT.publicKey(),
      networkId: "TESTNET",
      networkPassphrase: PASSPHRASE,
      sign,
      apiBase: "http://backend.test",
      fetchFn,
      nowMs,
    });

    expect(result.session.subject).toBe(CLIENT.publicKey());
    expect(result.session.tokenId).toBe("token-id-1");
    expect(result.session).not.toHaveProperty("token");
    expect(calls[0][0]).toContain("http://backend.test/api/auth?");
    expect(calls[0][0]).toContain(`account=${CLIENT.publicKey()}`);
    expect(calls[0][0]).toContain("network=TESTNET");
    expect(sign).toHaveBeenCalledTimes(1);
    expect(calls[1][1].body).toContain('"network":"TESTNET"');
    expect(getBackendToken()).toBe(token);
    expect(getBackendSession().subject).toBe(CLIENT.publicKey());
    expect(getActiveNetwork().passphrase).toBeTruthy();
  });

  it("refuses a challenge signed for another account or server", async () => {
    const nowMs = Date.now();
    const challenge = challengeXdr(nowMs);
    const fetchFn = vi.fn(async () => new Response(
      JSON.stringify({ challenge, serverAccount: SERVER.publicKey(), network: "TESTNET" }),
      { status: 200 },
    ));
    const sign = vi.fn();
    await expect(
      signInToBackend({
        account: StellarSdk.Keypair.random().publicKey(),
        networkPassphrase: PASSPHRASE,
        sign,
        apiBase: "http://backend.test",
        fetchFn,
        nowMs,
      }),
    ).rejects.toThrow(/not addressed to this account/);
    expect(sign).not.toHaveBeenCalled();
    expect(getBackendToken()).toBe(null);
  });

  it("reports a backend error without storing a token", async () => {
    const fetchFn = vi.fn(async () => new Response(
      JSON.stringify({ error: { code: "AUTH_NOT_CONFIGURED", message: "Authentication is not configured." } }),
      { status: 503 },
    ));
    await expect(
      signInToBackend({
        account: CLIENT.publicKey(),
        networkPassphrase: PASSPHRASE,
        sign: vi.fn(),
        apiBase: "http://backend.test",
        fetchFn,
      }),
    ).rejects.toThrow("Authentication is not configured.");
    expect(getBackendToken()).toBe(null);
  });
});

describe("signOutFromBackend", () => {
  it("revokes with the bearer token and clears the session", async () => {
    setBackendSession({
      token: "token-abc",
      subject: CLIENT.publicKey(),
      expiresAtMs: Date.now() + 1000,
    });
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ revoked: true }), { status: 200 }));
    const result = await signOutFromBackend({ apiBase: "http://backend.test", fetchFn });
    expect(result.revoked).toBe(true);
    expect(fetchFn).toHaveBeenCalledWith(
      "http://backend.test/api/auth/revoke",
      expect.objectContaining({ method: "POST", headers: { Authorization: "Bearer token-abc" } }),
    );
    expect(getBackendToken()).toBe(null);
    expect(getBackendSession()).toBe(null);
  });

  it("clears local state even when revocation fails", async () => {
    setBackendSession({ token: "token-abc", subject: CLIENT.publicKey() });
    const fetchFn = vi.fn(async () => { throw new Error("offline"); });
    const result = await signOutFromBackend({ apiBase: "http://backend.test", fetchFn });
    expect(result.revoked).toBe(false);
    expect(getBackendToken()).toBe(null);
  });
});
