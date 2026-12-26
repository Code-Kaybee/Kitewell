import { Account, Asset, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import { createAlbedoAdapter } from "./albedoAdapter";
import { WALLET_ERROR } from "./walletErrors";
import { createLobstrAdapter } from "./lobstrAdapter";
import { createWalletConnectAdapter } from "./walletConnectAdapter";
import { createXbullAdapter } from "./xbullAdapter";

const keypair = Keypair.random();
const address = keypair.publicKey();

const unsigned = (networkPassphrase = Networks.TESTNET) =>
  new TransactionBuilder(new Account(address, "1"), { fee: "100", networkPassphrase })
    .addOperation(Operation.payment({ destination: Keypair.random().publicKey(), asset: Asset.native(), amount: "1" }))
    .setTimeout(0)
    .build()
    .toXDR();

const signFor = (xdr, networkPassphrase = Networks.TESTNET) => {
  const transaction = TransactionBuilder.fromXDR(xdr, networkPassphrase);
  transaction.sign(keypair);
  return transaction.toXDR();
};

const options = { address, networkPassphrase: Networks.TESTNET };
const openedWindow = () => ({ open: () => ({}) });
const blockedWindow = () => ({ open: () => null });

describe("Albedo adapter", () => {
  const fake = (overrides = {}) => ({
    publicKey: async () => ({ pubkey: address }),
    tx: vi.fn(async ({ xdr }) => ({ signed_envelope_xdr: signFor(xdr) })),
    ...overrides,
  });

  it("connects and signs without submitting, naming the network", async () => {
    const albedo = fake();
    const adapter = createAlbedoAdapter({ load: async () => albedo, window: openedWindow() });
    expect(await adapter.connect()).toBe(address);

    await adapter.signTransaction(unsigned(), options);
    expect(albedo.tx).toHaveBeenCalledWith(expect.objectContaining({ network: "testnet", submit: false, pubkey: address }));
  });

  it("says the window was blocked, even if the SDK never settles", async () => {
    const win = blockedWindow();
    const albedo = fake({ publicKey: () => { win.open("https://albedo.link"); return new Promise(() => {}); } });
    const adapter = createAlbedoAdapter({ load: async () => albedo, window: win });
    await expect(adapter.connect()).rejects.toMatchObject({ code: "WALLET_POPUP_BLOCKED" });
  });

  it("gives up when the user closes the window and the SDK never settles", async () => {
    vi.useFakeTimers();
    try {
      const popup = { closed: false };
      const win = { open: () => popup };
      const albedo = fake({ publicKey: () => { win.open("https://albedo.link"); return new Promise(() => {}); } });
      const adapter = createAlbedoAdapter({ load: async () => albedo, window: win });
      const outcome = expect(adapter.connect()).rejects.toMatchObject({ code: WALLET_ERROR.REJECTED });
      await vi.advanceTimersByTimeAsync(10);
      popup.closed = true;
      await vi.advanceTimersByTimeAsync(3000);
      await outcome;
    } finally {
      vi.useRealTimers();
    }
  });

  it("maps the user's refusal to a rejection", async () => {
    const refusal = { message: "Action request was rejected by the user.", code: -4 };
    const adapter = createAlbedoAdapter({ load: async () => fake({ publicKey: async () => { throw refusal; } }), window: openedWindow() });
    await expect(adapter.connect()).rejects.toMatchObject({ code: WALLET_ERROR.REJECTED });
  });

  it("will not sign Soroban authorization entries", async () => {
    const adapter = createAlbedoAdapter({ load: async () => fake() });
    await expect(adapter.signAuthEntry("AAAA", options)).rejects.toMatchObject({ code: "WALLET_UNSUPPORTED" });
  });
});

describe("xBull adapter", () => {
  it("signs with the selected passphrase and closes the bridge", async () => {
    const bridge = {
      connect: async () => address,
      sign: vi.fn(async ({ xdr }) => signFor(xdr)),
      closeConnections: vi.fn(),
    };
    const adapter = createXbullAdapter({ load: async () => () => bridge, window: openedWindow() });
    await adapter.connect();
    await adapter.signTransaction(unsigned(), options);

    expect(bridge.sign).toHaveBeenCalledWith(expect.objectContaining({ publicKey: address, network: Networks.TESTNET }));
    expect(bridge.closeConnections).toHaveBeenCalledTimes(2);
  });

  it("treats an unopened bridge window as a blocked pop-up", async () => {
    const bridge = { connect: async () => { throw new Error("xBull Wallet is not open, we can't connect with it"); } };
    const adapter = createXbullAdapter({ load: async () => () => bridge, window: openedWindow() });
    await expect(adapter.connect()).rejects.toMatchObject({ code: "WALLET_POPUP_BLOCKED" });
  });
});

describe("LOBSTR adapter", () => {
  const api = (overrides = {}) => ({
    isConnected: async () => true,
    getPublicKey: async () => address,
    signTransaction: async (xdr) => signFor(xdr),
    ...overrides,
  });

  it("reports a missing extension", async () => {
    const adapter = createLobstrAdapter({ load: async () => api({ isConnected: async () => false }) });
    await expect(adapter.connect()).rejects.toMatchObject({ code: "WALLET_NOT_INSTALLED" });
  });

  it("refuses a signature made for another network", async () => {
    const xdr = unsigned();
    const adapter = createLobstrAdapter({ load: async () => api({ signTransaction: async (value) => signFor(value, Networks.PUBLIC) }) });
    await expect(adapter.signTransaction(xdr, options)).rejects.toMatchObject({ code: "WALLET_WRONG_NETWORK" });
  });

  it("accepts a signature for the selected network", async () => {
    const adapter = createLobstrAdapter({ load: async () => api() });
    await expect(adapter.signTransaction(unsigned(), options)).resolves.toEqual(expect.any(String));
  });
});

describe("WalletConnect adapter", () => {
  const fakeClient = ({ accounts = [`stellar:testnet:${address}`], request } = {}) => {
    const handlers = {};
    const client = {
      connect: vi.fn(async () => ({
        uri: "wc:abc",
        approval: async () => ({ topic: "t1", namespaces: { stellar: { accounts } } }),
      })),
      request: vi.fn(request ?? (async ({ request: call }) => ({ signedXDR: signFor(call.params.xdr) }))),
      disconnect: vi.fn(async () => {}),
      on: (name, handler) => { handlers[name] = handler; },
      off: (name) => { delete handlers[name]; },
    };
    return { client, handlers, load: async () => ({ init: async () => client }) };
  };
  const build = (load, extra = {}) =>
    createWalletConnectAdapter({ projectId: "p", networkPassphrase: Networks.TESTNET, load, ...extra });

  it("asks for one chain, shows the URI and signs on that chain", async () => {
    const onUri = vi.fn();
    const { client, load } = fakeClient();
    const adapter = build(load, { onUri });

    expect(await adapter.connect()).toBe(address);
    expect(onUri).toHaveBeenCalledWith("wc:abc");
    expect(client.connect.mock.calls[0][0].requiredNamespaces.stellar.chains).toEqual(["stellar:testnet"]);

    await adapter.signTransaction(unsigned(), options);
    expect(client.request).toHaveBeenCalledWith(expect.objectContaining({ topic: "t1", chainId: "stellar:testnet" }));
  });

  it("rejects an approval that holds no account on the selected chain", async () => {
    const { load } = fakeClient({ accounts: [`stellar:pubnet:${address}`] });
    await expect(build(load).connect()).rejects.toMatchObject({ code: "WALLET_WRONG_NETWORK" });
  });

  it("ends the session on disconnect", async () => {
    const { client, load } = fakeClient();
    const adapter = build(load);
    await adapter.connect();
    await adapter.disconnect();
    expect(client.disconnect).toHaveBeenCalledWith(expect.objectContaining({ topic: "t1" }));
    await expect(adapter.signTransaction(unsigned(), options)).rejects.toMatchObject({ code: "WALLET_UNAVAILABLE" });
  });

  it("tells listeners when the wallet ends the session", async () => {
    const { handlers, load } = fakeClient();
    const adapter = build(load);
    await adapter.connect();
    const listener = vi.fn();
    adapter.subscribe(listener);
    handlers.session_delete({ topic: "t1" });
    expect(listener.mock.lastCall[0].error.message).toContain("session ended");
  });

  it("explains an unreachable relay", async () => {
    const { load } = fakeClient({ request: async () => { throw new Error("WebSocket connection failed for relay"); } });
    const adapter = build(load);
    await adapter.connect();
    await expect(adapter.signTransaction(unsigned(), options)).rejects.toThrow("relay is unreachable");
  });
});
