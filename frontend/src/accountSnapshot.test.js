import { describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { Keypair } from "@stellar/stellar-sdk";
import { findSnapshot, formatAge, rememberBalances, snapshotFromBalances, snapshotKey } from "./accountSnapshot.js";
import { createPersistentStore } from "./persistentStore.js";

const now = Date.parse("2026-12-22T12:00:00Z");
const issuer = Keypair.random().publicKey();
const balances = [
  { key: "native", code: "XLM", issuer: null, balance: "9999.9999900", isNative: true, sellingLiabilities: "0" },
  { key: `USDC:${issuer}`, code: "USDC", issuer, balance: "12.5000000", limit: "1000" },
];

async function openStore(clock = () => now) {
  const store = createPersistentStore({ indexedDB: new IDBFactory(), now: clock });
  await store.open();
  return store;
}

describe("account snapshot", () => {
  it("keeps only the public part of the balances", () => {
    expect(snapshotFromBalances(balances, now)).toEqual({
      savedAt: "2026-12-22T12:00:00.000Z",
      balances: [
        { code: "XLM", issuer: null, balance: "9999.9999900" },
        { code: "USDC", issuer, balance: "12.5000000" },
      ],
    });
  });

  it("is found again after the store is reopened", async () => {
    const indexedDB = new IDBFactory();
    const address = Keypair.random().publicKey();
    const first = createPersistentStore({ indexedDB, now: () => now });
    await first.open();
    await rememberBalances("TESTNET", address, balances, first, now);
    first.close();
    const second = createPersistentStore({ indexedDB, now: () => now });
    await second.open();
    expect(findSnapshot("TESTNET", address, second)).toMatchObject({
      address, networkId: "TESTNET", savedAt: "2026-12-22T12:00:00.000Z",
      balances: [{ code: "XLM" }, { code: "USDC", issuer }],
    });
  });

  it("never shows another network's or another address's data", async () => {
    const store = await openStore();
    const mine = Keypair.random().publicKey();
    const other = Keypair.random().publicKey();
    await rememberBalances("TESTNET", mine, balances, store, now);
    await rememberBalances("FUTURENET", other, balances, store, now);
    expect(findSnapshot("TESTNET", other, store)).toBeNull(); // connected to another address
    expect(findSnapshot("FUTURENET", mine, store)).toBeNull(); // same address, other network
    expect(findSnapshot("CUSTOM", null, store)).toBeNull();
    expect(findSnapshot("TESTNET", mine, store).address).toBe(mine);
    expect(findSnapshot("FUTURENET", null, store).address).toBe(other); // no wallet: latest for this network
  });

  it("without a connected account shows the most recent one for the network", async () => {
    let clock = now;
    const store = await openStore(() => clock);
    const older = Keypair.random().publicKey();
    const newer = Keypair.random().publicKey();
    await rememberBalances("TESTNET", older, balances, store, now);
    clock += 60_000;
    await store.saveSnapshot(snapshotKey("TESTNET", newer), snapshotFromBalances(balances, clock));
    expect(findSnapshot("TESTNET", null, store).address).toBe(newer);
  });

  it("keeps only the five most recent accounts", async () => {
    let clock = now;
    const store = await openStore(() => clock + 10 * 60_000);
    const addresses = Array.from({ length: 7 }, () => Keypair.random().publicKey());
    for (const address of addresses) {
      await store.saveSnapshot(snapshotKey("TESTNET", address), snapshotFromBalances(balances, clock));
      clock += 60_000;
    }
    const kept = store.keys("accountSnapshot");
    expect(kept).toHaveLength(5);
    expect(kept).not.toContain(snapshotKey("TESTNET", addresses[0]));
    expect(kept).toContain(snapshotKey("TESTNET", addresses[6]));
  });

  it("refuses malformed or oversized data and keys without an address", async () => {
    const store = await openStore();
    const address = Keypair.random().publicKey();
    const key = snapshotKey("TESTNET", address);
    await expect(store.saveSnapshot(key, { savedAt: "nope", balances: [] })).rejects.toThrow();
    await expect(store.saveSnapshot(key, { savedAt: new Date(now).toISOString(), balances: [{ code: "XLM", balance: "1e9" }] })).rejects.toThrow();
    await expect(store.saveSnapshot(key, {
      savedAt: new Date(now).toISOString(), balances: [{ code: "XLM", balance: "1", issuer: "not-an-address" }],
    })).rejects.toThrow();
    await expect(store.saveSnapshot(key, {
      savedAt: new Date(now).toISOString(), balances: Array.from({ length: 101 }, () => ({ code: "XLM", balance: "1" })),
    })).rejects.toThrow();
    await expect(store.saveSnapshot("TESTNET", snapshotFromBalances(balances, now))).rejects.toThrow();
    expect(store.keys("accountSnapshot")).toEqual([]);
  });

  it("lets a failed write cost only the offline copy", async () => {
    const store = await openStore();
    await expect(rememberBalances("TESTNET", "not-an-address", balances, store, now)).resolves.toBeUndefined();
    expect(store.keys("accountSnapshot")).toEqual([]);
  });

  it("is part of the browser storage export and can be cleared on its own", async () => {
    const store = await openStore();
    const address = Keypair.random().publicKey();
    await rememberBalances("TESTNET", address, balances, store, now);
    expect(store.exportFile()).toContain(address);
    expect(store.previewImport(store.exportFile()).rows).toHaveLength(1);
    await store.clear("accountSnapshot");
    expect(store.keys("accountSnapshot")).toEqual([]);
  });
});

describe("age label", () => {
  it("reads plainly", () => {
    const at = (secondsAgo) => formatAge(new Date(now - secondsAgo * 1000).toISOString(), now);
    expect(at(5)).toBe("just now");
    expect(at(60)).toBe("1 minute ago");
    expect(at(5 * 60)).toBe("5 minutes ago");
    expect(at(3600)).toBe("1 hour ago");
    expect(at(3 * 3600)).toBe("3 hours ago");
    expect(at(2 * 86400)).toBe("2 days ago");
    expect(formatAge(new Date(now + 5000).toISOString(), now)).toBe("just now"); // clock skew
  });
});
