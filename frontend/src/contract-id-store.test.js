import { afterEach, describe, expect, it, vi } from "vitest";
import {
  activeContract,
  localContracts,
  readLocalContracts,
  removeLocalContract,
  saveLocalContract,
} from "./contractIdStore.js";
import { loadLabNetwork } from "./labNetwork.js";
import { NETWORKS } from "./network.js";
import { createPersistentStore } from "./persistentStore.js";

const A = "CCWLNS5HECRJ2GM3Q6JZZDV334ZXYO6EKZLFPLQRXO6SUDAKMS4U3E3X";
const B = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const TEST = NETWORKS.TESTNET.passphrase;
const FUTURE = NETWORKS.FUTURENET.passphrase;
const entry = (passphrase, contractId, extra) => ({
  passphrase, contractId, hash: "ab".repeat(32), ledger: 7, ...extra,
});
// No IndexedDB here, so this is also the "storage unavailable" case.
const newStore = () => createPersistentStore({});

afterEach(() => vi.unstubAllGlobals());

describe("contracts deployed from this browser", () => {
  it("are kept per passphrase with their transaction and ledger", async () => {
    const store = newStore();
    await saveLocalContract(entry(TEST, A), store);
    await saveLocalContract(entry(FUTURE, B, { ledger: undefined }), store);
    expect(await readLocalContracts(TEST, store)).toEqual([entry(TEST, A)]);
    expect(await readLocalContracts(FUTURE, store)).toEqual([entry(FUTURE, B, { ledger: null })]);
    expect(await readLocalContracts("Another network", store)).toEqual([]);
  });

  it("can use the same id on two networks and be removed on one", async () => {
    const store = newStore();
    await saveLocalContract(entry(TEST, A), store);
    await saveLocalContract(entry(FUTURE, A), store);
    removeLocalContract(TEST, A, store);
    expect(localContracts(TEST, store)).toEqual([]);
    expect(localContracts(FUTURE, store)).toHaveLength(1);
    removeLocalContract(FUTURE, A, store);
    expect(store.summary()).toEqual([]);
  });

  it("survive an export and import", async () => {
    const store = newStore();
    await saveLocalContract(entry(TEST, A), store);
    const other = newStore();
    await other.importFile(store.exportFile());
    expect(localContracts(TEST, other)).toEqual([entry(TEST, A)]);
  });

  it.each([
    ["an account id", { contractId: `G${"A".repeat(55)}` }],
    ["no passphrase", { passphrase: "" }],
    ["a short hash", { hash: "ab" }],
    ["a bad ledger", { ledger: -1 }],
  ])("reject %s", async (_name, change) => {
    const store = newStore();
    await expect(saveLocalContract(entry(TEST, A, change), store)).rejects.toThrow("Invalid deployed contract");
    expect(localContracts(TEST, store)).toEqual([]);
  });

  it("reject malformed files without changing what is stored", async () => {
    const store = newStore();
    await saveLocalContract(entry(TEST, A), store);
    const file = (value) => JSON.stringify({
      format: "kitewell-browser", version: 1, rows: [{ collection: "contracts", version: 1, value }],
    });
    expect(() => store.previewImport("{")).toThrow();
    for (const value of [null, "x", [null], [{ contractId: A }]]) {
      expect(() => store.previewImport(file(value))).toThrow("Invalid deployed contract");
    }
    expect(localContracts(TEST, store)).toHaveLength(1);
  });
});

describe("active contract", () => {
  it("is the newest local one, then the backend's", () => {
    expect(activeContract([entry(TEST, A), entry(TEST, B)], A)).toEqual({ id: B, source: "local" });
    expect(activeContract([], A)).toEqual({ id: A, source: "backend" });
    expect(activeContract([], null)).toEqual({ id: null, source: null });
  });
});

describe("network information for the Lab", () => {
  const custom = { ...NETWORKS.TESTNET, id: "CUSTOM" };
  const answer = (passphrase) => vi.fn(async (url) => ({
    ok: true,
    json: async () => (url.includes("/health") ? { ok: true } : { passphrase, contract: { kitewell: A } }),
  }));

  it("is requested for the selected network", async () => {
    const fetchMock = answer(FUTURE);
    vi.stubGlobal("fetch", fetchMock);
    const { network, error } = await loadLabNetwork(NETWORKS.FUTURENET);
    expect(fetchMock.mock.calls.some(([url]) => url.endsWith("/api/network?network=FUTURENET"))).toBe(true);
    expect(network.contract.kitewell).toBe(A);
    expect(error).toBeNull();
  });

  it("never takes a contract from an answer for another network", async () => {
    vi.stubGlobal("fetch", answer(TEST));
    const { network, error } = await loadLabNetwork(NETWORKS.FUTURENET);
    expect(network.contract.kitewell).toBeNull();
    expect(error).toMatch(/different network/);
  });

  it("has no backend contract on a custom network, even with a preset passphrase", async () => {
    const fetchMock = answer(TEST);
    vi.stubGlobal("fetch", fetchMock);
    const { network } = await loadLabNetwork(custom);
    expect(network.contract.kitewell).toBeNull();
    expect(fetchMock.mock.calls.every(([url]) => url.endsWith("/health"))).toBe(true);
  });

  it("still describes the network when the backend is unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const { health, network, error } = await loadLabNetwork(NETWORKS.TESTNET);
    expect(health).toBeNull();
    expect(network.passphrase).toBe(TEST);
    expect(error).toBe("offline");
  });
});
