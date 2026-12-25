import { Keypair, Networks } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getWalletAdapter, setWalletAdapter } from "./walletAdapter";
import { WALLET_CAPABILITIES, capabilityBlockReason } from "./walletCapabilities";
import {
  WALLETS,
  connectWallet,
  describeAdapter,
  disconnectWallet,
  rememberedWalletId,
  walletOptions,
} from "./walletRegistry";

const memoryStore = () => {
  const values = {};
  return { writeSetting: (key, value) => { values[key] = value; }, snapshot: (key) => values[key] };
};

const fakeAdapter = (id, overrides = {}) => ({
  id,
  connect: vi.fn(async () => Keypair.random().publicKey()),
  disconnect: vi.fn(async () => {}),
  getNetwork: async () => ({ network: null, networkPassphrase: null }),
  subscribe: () => () => {},
  ...overrides,
});

const entry = (id, adapter) => ({ ...WALLETS.find((wallet) => wallet.id === id), load: async () => adapter });

afterEach(() => setWalletAdapter(null));

describe("capability matrix", () => {
  it("has a row for every wallet on offer", () => {
    expect(Object.keys(WALLET_CAPABILITIES)).toEqual(WALLETS.map((wallet) => wallet.id));
  });

  it("explains a missing capability and says nothing about a present one", () => {
    expect(capabilityBlockReason("albedo", "Albedo", "signAuthEntry")).toContain("Albedo cannot sign Soroban authorization entries");
    expect(capabilityBlockReason("freighter", "Freighter", "signAuthEntry")).toBe("");
  });
});

describe("walletOptions", () => {
  it("disables WalletConnect without a project id", () => {
    const row = walletOptions({ networkPassphrase: Networks.TESTNET, projectId: "" }).find((item) => item.id === "walletconnect");
    expect(row.disabledReason).toContain("VITE_WALLETCONNECT_PROJECT_ID");
  });

  it("disables wallets that only know Testnet and Mainnet on another network", () => {
    const disabled = walletOptions({ networkPassphrase: "Some other network", projectId: "p" })
      .filter((item) => item.disabledReason)
      .map((item) => item.id);
    expect(disabled).toEqual(["albedo", "walletconnect"]);
  });
});

describe("describeAdapter", () => {
  it("refuses to report a network until it is confirmed", async () => {
    const adapter = describeAdapter(fakeAdapter("xbull"), { id: "xbull", name: "xBull" });
    await expect(adapter.getNetwork()).rejects.toMatchObject({ code: "WALLET_WRONG_NETWORK" });
    adapter.confirmNetwork(Networks.TESTNET);
    await expect(adapter.getNetwork()).resolves.toMatchObject({ networkPassphrase: Networks.TESTNET });
  });

  it("leaves a wallet that reports its network alone", () => {
    const adapter = fakeAdapter("walletconnect");
    const described = describeAdapter(adapter, { id: "walletconnect", name: "WalletConnect" });
    expect(described.confirmNetwork).toBeUndefined();
  });
});

describe("connectWallet and disconnectWallet", () => {
  it("installs the adapter, remembers the choice and forgets it on disconnect", async () => {
    const store = memoryStore();
    const albedo = fakeAdapter("albedo");
    const { address } = await connectWallet("albedo", { store, wallets: [entry("albedo", albedo)] });

    expect(address).toMatch(/^G/);
    expect(getWalletAdapter().id).toBe("albedo");
    expect(getWalletAdapter().name).toBe("Albedo");
    expect(rememberedWalletId(store)).toBe("albedo");

    await disconnectWallet({ store });
    expect(albedo.disconnect).toHaveBeenCalledOnce();
    expect(rememberedWalletId(store)).toBeNull();
    expect(getWalletAdapter().id).not.toBe("albedo");
  });

  it("keeps the previous wallet when the new one fails to connect", async () => {
    const store = memoryStore();
    await connectWallet("albedo", { store, wallets: [entry("albedo", fakeAdapter("albedo"))] });
    const failing = fakeAdapter("xbull", { connect: async () => { throw new Error("closed"); } });

    await expect(connectWallet("xbull", { store, wallets: [entry("xbull", failing)] })).rejects.toThrow("closed");
    expect(getWalletAdapter().id).toBe("albedo");
    expect(rememberedWalletId(store)).toBe("albedo");
  });

  it("ends the previous wallet's session when switching", async () => {
    const store = memoryStore();
    const first = fakeAdapter("walletconnect");
    await connectWallet("walletconnect", { store, wallets: [entry("walletconnect", first)] });
    await connectWallet("albedo", { store, wallets: [entry("albedo", fakeAdapter("albedo"))] });
    expect(first.disconnect).toHaveBeenCalledOnce();
  });

  it("keeps an installed stub when Freighter is picked", async () => {
    const stub = fakeAdapter("memory");
    setWalletAdapter(stub);
    await connectWallet("freighter", { store: memoryStore() });
    expect(getWalletAdapter()).toBe(stub);
  });
});
