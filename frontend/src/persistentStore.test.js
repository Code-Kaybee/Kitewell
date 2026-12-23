import { describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { Keypair } from "@stellar/stellar-sdk";
import { createPersistentStore } from "./persistentStore.js";

const now = Date.parse("2026-12-22T00:00:00Z");
const account = Keypair.random();
const scope = "TESTNET:" + account.publicKey();
const entry = (hash) => ({ hash, operationType: "payment", network: "TESTNET", time: new Date(now).toISOString() });
const legacy = (initial) => {
  const values = new Map(Object.entries(initial));
  return { getItem: key => values.get(key), removeItem: key => values.delete(key) };
};

function linkChannels() {
  const channels = [{}, {}];
  channels[0].postMessage = data => queueMicrotask(() => channels[1].onmessage?.({ data }));
  channels[1].postMessage = data => queueMicrotask(() => channels[0].onmessage?.({ data }));
  channels.forEach(channel => { channel.close = () => {}; });
  return channels;
}

describe("versioned browser storage", () => {
  it("migrates all validated legacy keys once and survives a reopen", async () => {
    const indexedDB = new IDBFactory();
    const old = legacy({
      "kitewell.network": "CUSTOM",
      "kitewell.customNetwork": JSON.stringify({ label: "Example", horizonUrl: "https://horizon.example",
        rpcUrl: "https://rpc.example", passphrase: "Example network" }),
      "kitewell.fee": '{"source":"custom","stroops":"123"}',
      "kitewell.orderBookPair": '{"selling":"XLM","buying":""}',
      "kitewell.lastSend": JSON.stringify({ destination: account.publicKey(), assetKey: "native" }),
      "kitewell.hideZeroCreditAssets": "true",
    });
    const a = createPersistentStore({ indexedDB, legacy: () => old, now: () => now });
    await a.open();
    expect(a.summary()).toHaveLength(6);
    expect(old.getItem("kitewell.network")).toBeUndefined();
    a.close();
    const b = createPersistentStore({ indexedDB, legacy: () => old, now: () => now });
    expect(await b.read("network")).toBe("CUSTOM");
    expect(await b.read("fee")).toEqual({ source: "custom", stroops: "123" });
    expect(await b.read("hideZeroAssets")).toBe(true);
    b.close();
  });

  it("merges concurrent log writes, propagates tabs and bounds saved history", async () => {
    const indexedDB = new IDBFactory();
    const [channelA, channelB] = linkChannels();
    const a = createPersistentStore({ indexedDB, channel: channelA, now: () => now });
    const b = createPersistentStore({ indexedDB, channel: channelB, now: () => now });
    await Promise.all([a.open(), b.open()]);
    await Promise.all([
      a.append("submitted", scope, entry("a".repeat(64))),
      b.append("submitted", scope, entry("b".repeat(64))),
    ]);
    await new Promise(resolve => setTimeout(resolve, 15));
    expect(a.snapshot("submitted", scope)).toHaveLength(2);
    expect(b.snapshot("submitted", scope)).toHaveLength(2);
    for (let number = 0; number < 51; number += 1) {
      await a.append("submitted", scope, entry(number.toString(16).padStart(64, "0")));
    }
    expect(a.snapshot("submitted", scope)).toHaveLength(50);
    expect(a.snapshot("submitted", scope).some(row => row.hash === "a".repeat(64))).toBe(false);
    a.close();
    b.close();
  });

  it("previews overwritten keys, round-trips exports and refuses secrets and future versions", async () => {
    const a = createPersistentStore({ indexedDB: new IDBFactory(), now: () => now });
    await a.append("submitted", scope, entry("b".repeat(64)));
    const exported = a.exportFile();
    expect(a.previewImport(exported).overlapping).toEqual(["submitted:" + scope]);
    const b = createPersistentStore({ indexedDB: new IDBFactory(), now: () => now });
    await b.importFile(exported);
    expect(b.exportFile()).toBe(exported);
    const bad = JSON.parse(exported);
    bad.rows[0].value[0].signedXdr = "AAAAAg" + "a".repeat(100);
    await expect(b.importFile(JSON.stringify(bad))).rejects.toThrow("Sensitive");
    bad.version = 5;
    await expect(b.importFile(JSON.stringify(bad))).rejects.toThrow("Unsupported");
    expect(b.exportFile()).toBe(exported);
    await b.clear("submitted");
    expect(b.summary()).toEqual([]);
    a.close();
    b.close();
  });

  it("uses memory when IndexedDB is denied and reports the problem once", async () => {
    const blocked = { open: () => { throw new Error("blocked"); } };
    const store = createPersistentStore({ indexedDB: blocked, now: () => now });
    await store.append("submitted", scope, entry("c".repeat(64)));
    expect(store.message()).toMatch(/unavailable/);
    expect(await store.read("submitted", scope)).toHaveLength(1);
  });

  it("stores validated watch lists separately for each network", async () => {
    const store = createPersistentStore({ indexedDB: new IDBFactory(), now: () => now });
    const watched = [{ address: account.publicKey(), label: "Treasury" }];
    await store.writeWatchlist("TESTNET", watched);
    expect(await store.read("watchlist", "TESTNET")).toEqual(watched);
    expect(await store.read("watchlist", "FUTURENET")).toBeUndefined();
    await expect(store.writeWatchlist("TESTNET", [
      ...watched,
      { address: account.publicKey(), label: "Duplicate" },
    ])).rejects.toThrow("Invalid watched account list");
    store.close();
  });
});
