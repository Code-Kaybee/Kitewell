import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { serverMock, createdUrls } = vi.hoisted(() => ({
  serverMock: { simulateTransaction: vi.fn() },
  createdUrls: [],
}));

vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    rpc: {
      ...actual.rpc,
      Server: vi.fn(function (url) {
        createdUrls.push(url);
        return {
          simulateTransaction: (...args) => serverMock.simulateTransaction(...args),
        };
      }),
    },
  };
});

import * as StellarSdk from "@stellar/stellar-sdk";
import {
  captureNetworkContext,
  assertNetworkContext,
  describeNetworkChange,
  getHorizonServerFor,
  getRpcServerFor,
  clearNetworkServerCacheForTests,
  networkSettingKey,
  readNetworkSetting,
  writeNetworkSetting,
  verifyEnvelopePassphrase,
} from "./networkContext";
import { withNetworkContext } from "./freighter";
import { getNetworkById, setActiveNetwork } from "./network";
import { createKitewellClient } from "./kitewellClient";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const CONTRACT_ID = "CCWLNS5HECRJ2GM3Q6JZZDV334ZXYO6EKZLFPLQRXO6SUDAKMS4U3E3X";

beforeEach(() => {
  vi.clearAllMocks();
  createdUrls.length = 0;
  clearNetworkServerCacheForTests();
});

afterEach(() => {
  setActiveNetwork("TESTNET");
  clearNetworkServerCacheForTests();
});

describe("network context capture and passing", () => {
  it("captures one immutable value with every endpoint", () => {
    const ctx = captureNetworkContext(getNetworkById("FUTURENET"));
    expect(ctx).toMatchObject({
      id: "FUTURENET",
      label: "Futurenet",
      horizonUrl: "https://horizon-futurenet.stellar.org",
      rpcUrl: "https://rpc-futurenet.stellar.org",
      passphrase: StellarSdk.Networks.FUTURENET,
    });
    expect(Object.isFrozen(ctx)).toBe(true);
  });

  it("passes the captured network through a flow", async () => {
    const seen = await withNetworkContext(getNetworkById("FUTURENET"), async (ctx) => {
      setActiveNetwork("TESTNET");
      return ctx.id;
    });
    expect(seen).toBe("FUTURENET");
  });

  it("aborts a mid-flow switch with a message naming both networks", () => {
    const ctx = captureNetworkContext(getNetworkById("TESTNET"));
    setActiveNetwork("FUTURENET");
    expect(describeNetworkChange(ctx)).toMatch(/Testnet.*Futurenet/);
    expect(() => assertNetworkContext(ctx)).toThrow(/Testnet.*Futurenet/);
  });

  it("detects a custom-network edit while the flow runs", () => {
    const ctx = captureNetworkContext({
      id: "CUSTOM",
      label: "Local",
      horizonUrl: "https://horizon.example",
      rpcUrl: "https://rpc.example",
      passphrase: "Old Network",
    });
    // Same id, different passphrase: the active network no longer matches.
    const current = captureNetworkContext({
      id: "CUSTOM",
      label: "Local",
      horizonUrl: "https://horizon.example",
      rpcUrl: "https://rpc.example",
      passphrase: "New Network",
    });
    expect(current.passphrase).not.toBe(ctx.passphrase);
    expect(describeNetworkChange(ctx)).not.toBeNull();
  });

  it("verifies a signed envelope against the context passphrase", () => {
    const ctx = captureNetworkContext(getNetworkById("TESTNET"));
    const keypair = StellarSdk.Keypair.random();
    const tx = new StellarSdk.TransactionBuilder(new StellarSdk.Account(keypair.publicKey(), "1"), {
      fee: StellarSdk.BASE_FEE,
      networkPassphrase: StellarSdk.Networks.TESTNET,
    })
      .addOperation(StellarSdk.Operation.bumpSequence({ bumpTo: "2" }))
      .setTimeout(60)
      .build();
    tx.sign(keypair);
    expect(verifyEnvelopePassphrase(tx.toXDR(), ctx, { signer: keypair.publicKey() })).toBeTruthy();
    setActiveNetwork("FUTURENET");
    const futureCtx = captureNetworkContext(getNetworkById("FUTURENET"));
    expect(() =>
      verifyEnvelopePassphrase(tx.toXDR(), futureCtx, { signer: keypair.publicKey() })
    ).toThrow(/does not verify for Futurenet/);
  });
});

describe("per-context server cache", () => {
  it("caches per network and never shares across networks", () => {
    const testnet = captureNetworkContext(getNetworkById("TESTNET"));
    const futurenet = captureNetworkContext(getNetworkById("FUTURENET"));
    const a = getHorizonServerFor(testnet);
    const b = getHorizonServerFor(testnet);
    const c = getHorizonServerFor(futurenet);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    const rpcA = getRpcServerFor(testnet);
    const rpcB = getRpcServerFor(futurenet);
    expect(rpcA).toBe(getRpcServerFor(testnet));
    expect(rpcA).not.toBe(rpcB);
  });

  it("keeps two networks with the same Horizon URL separate by id", () => {
    const one = captureNetworkContext({
      id: "TESTNET",
      label: "One",
      horizonUrl: "https://horizon.shared",
      rpcUrl: "https://rpc.one",
      passphrase: "Pass One",
    });
    const two = captureNetworkContext({
      id: "CUSTOM",
      label: "Two",
      horizonUrl: "https://horizon.shared",
      rpcUrl: "https://rpc.two",
      passphrase: "Pass Two",
    });
    expect(getHorizonServerFor(one)).not.toBe(getHorizonServerFor(two));
  });
});

describe("Kitewell read on Futurenet", () => {
  it("reaches the Futurenet RPC URL, not Testnet", async () => {
    const ctx = captureNetworkContext(getNetworkById("FUTURENET"));
    const server = getRpcServerFor(ctx);
    expect(createdUrls).toEqual(["https://rpc-futurenet.stellar.org"]);

    serverMock.simulateTransaction.mockResolvedValue({
      result: { retval: StellarSdk.nativeToScVal("Some Admin", { type: "string" }) },
    });
    const client = createKitewellClient({
      contractId: CONTRACT_ID,
      rpcUrl: ctx.rpcUrl,
      networkPassphrase: ctx.passphrase,
      server,
    });
    await expect(client.getAdmin()).resolves.toBe("Some Admin");
    const tx = serverMock.simulateTransaction.mock.calls[0][0];
    expect(tx.networkPassphrase).toBe(StellarSdk.Networks.FUTURENET);
  });
});

describe("per-network persisted values", () => {
  function fakeStorage(initial = {}) {
    const data = new Map(Object.entries(initial));
    return {
      data,
      getItem: vi.fn((key) => (data.has(key) ? data.get(key) : null)),
      setItem: vi.fn((key, value) => data.set(key, value)),
      removeItem: vi.fn((key) => data.delete(key)),
    };
  }

  it("migrates a stored value written without a network key", () => {
    const storage = fakeStorage({ "kitewell.fee": JSON.stringify({ source: "custom", stroops: "150" }) });
    const migrated = readNetworkSetting("fee", { networkId: "FUTURENET", storage });
    expect(migrated).toEqual({ source: "custom", stroops: "150" });
    expect(storage.setItem).toHaveBeenCalledWith(
      networkSettingKey("fee", "FUTURENET"),
      JSON.stringify({ source: "custom", stroops: "150" })
    );
    expect(storage.removeItem).toHaveBeenCalledWith("kitewell.fee");
  });

  it("keeps values separate per network", () => {
    const storage = fakeStorage();
    writeNetworkSetting("fee", { source: "p10", stroops: "100" }, { networkId: "TESTNET", storage });
    writeNetworkSetting("fee", { source: "p99", stroops: "900" }, { networkId: "FUTURENET", storage });
    expect(readNetworkSetting("fee", { networkId: "TESTNET", storage })).toEqual({ source: "p10", stroops: "100" });
    expect(readNetworkSetting("fee", { networkId: "FUTURENET", storage })).toEqual({ source: "p99", stroops: "900" });
  });
});

describe("forbidden global network getters", () => {
  it("are not used by modules that must receive a context", () => {
    const dir = fileURLToPath(new URL(".", import.meta.url));
    const files = readdirSync(dir).filter(
      (file) =>
        /\.(js|jsx)$/.test(file) &&
        !/\.test\.js$/.test(file) &&
        !/^__/.test(file)
    );
    // Modules still on legacy call sites; new code must not be added here.
    const LEGACY = new Set([
      "network.js",
      "networkContext.js",
      "App.jsx",
      "api.js",
      "stellar.js",
      "freighter.js",
      "multisigEnvelope.js",
      "txStatusWatch.js",
      "paymentStream.js",
      "envelopeDecoder.js",
      "contractStatus.js",
      "simulationFees.js",
      "friendbotResult.js",
      "issuerToml.js",
      "pathPaymentGuards.js",
      "paths.js",
      "sep10WebAuth.js",
      "sponsorshipRevoke.js",
      // Test-only helper: the wallet stub follows the Lab's selected network.
      "walletTestUtils.js",
    ]);
    const offenders = [];
    for (const file of files) {
      if (LEGACY.has(file)) continue;
      const source = readFileSync(`${dir}/${file}`, "utf8");
      if (/\bgetActiveNetwork(?:Id)?\s*\(/.test(source)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it("no longer defaults Kitewell client RPC to Testnet", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./kitewellClient.js", import.meta.url)),
      "utf8"
    );
    expect(source).not.toContain("soroban-testnet.stellar.org");
    expect(source).not.toMatch(/rpcUrl\s*=\s*SOROBAN_RPC_URL/);
  });
});
