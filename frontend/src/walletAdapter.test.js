import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The wallet adapter boundary: both adapters implement one interface, the
 * change subscription only fires on real changes, every signature is checked,
 * and wallet failures become typed errors. Only this file mocks the Freighter
 * package, and only to test the Freighter adapter itself.
 */

const freighterMock = vi.hoisted(() => ({
  isConnected: vi.fn(),
  setAllowed: vi.fn(),
  getAddress: vi.fn(),
  getNetwork: vi.fn(),
  signTransaction: vi.fn(),
  signAuthEntry: vi.fn(),
  WatchWalletChanges: vi.fn(),
}));
vi.mock("@stellar/freighter-api", () => freighterMock);

const StellarSdk = await import("@stellar/stellar-sdk");
const { Buffer } = await import("buffer");
const { createFreighterAdapter } = await import("./freighterAdapter");
const { createMemoryWalletAdapter } = await import("./memoryWalletAdapter");
const { FREIGHTER_CANCELLED_CODE, submitFailureResult } = await import("./submitFailure");
const { DEFAULT_NETWORK_ID, setActiveNetwork } = await import("./network");
const {
  WALLET_ERROR,
  WalletError,
  assertWalletNetwork,
  enableDevelopmentWallet,
  getWalletAdapter,
  normalizeWalletError,
  setWalletAdapter,
  signAuthEntryWithWallet,
  signTransactionWithWallet,
  verifySignedEnvelope,
  watchWallet,
} = await import("./walletAdapter");

const TESTNET = StellarSdk.Networks.TESTNET;
const FUTURENET = StellarSdk.Networks.FUTURENET;
const INTERFACE = ["isAvailable", "connect", "getAddress", "getNetwork", "signTransaction", "signAuthEntry", "subscribe"];

function unsignedXdr(source) {
  return new StellarSdk.TransactionBuilder(new StellarSdk.Account(source, "1"), {
    fee: "100",
    networkPassphrase: TESTNET,
  })
    .addOperation(StellarSdk.Operation.bumpSequence({ bumpTo: "5" }))
    .setTimeout(0)
    .build()
    .toXDR();
}

beforeEach(() => {
  vi.clearAllMocks();
  setActiveNetwork(DEFAULT_NETWORK_ID);
});

afterEach(() => setWalletAdapter(null));

describe("interface conformance", () => {
  it.each([
    ["freighter", () => createFreighterAdapter()],
    ["memory", () => createMemoryWalletAdapter()],
  ])("%s implements every method", (id, make) => {
    const adapter = make();
    expect(adapter.id).toBe(id);
    for (const method of INTERFACE) expect(typeof adapter[method]).toBe("function");
  });

  it("defaults to the Freighter adapter", () => {
    expect(getWalletAdapter().id).toBe("freighter");
  });

  it("the Freighter adapter maps the package's results", async () => {
    const kp = StellarSdk.Keypair.random();
    freighterMock.isConnected.mockResolvedValue({ isConnected: true });
    freighterMock.setAllowed.mockResolvedValue({ isAllowed: true });
    freighterMock.getAddress.mockResolvedValue({ address: kp.publicKey() });
    freighterMock.getNetwork.mockResolvedValue({ network: "TESTNET", networkPassphrase: TESTNET });
    freighterMock.signAuthEntry.mockResolvedValue({ signedAuthEntry: "c2ln", signerAddress: kp.publicKey() });
    const adapter = createFreighterAdapter();

    await expect(adapter.isAvailable()).resolves.toBe(true);
    await expect(adapter.connect()).resolves.toBe(kp.publicKey());
    await expect(adapter.getNetwork()).resolves.toEqual({ network: "TESTNET", networkPassphrase: TESTNET });
    await expect(adapter.signAuthEntry("AAAA", { networkPassphrase: TESTNET, address: kp.publicKey() })).resolves.toBe(
      "c2ln"
    );
  });

  it("the Freighter adapter watches with WatchWalletChanges and stops on unsubscribe", () => {
    const stop = vi.fn();
    let callback;
    freighterMock.WatchWalletChanges.mockImplementation(function () {
      this.watch = (cb) => {
        callback = cb;
        return {};
      };
      this.stop = stop;
    });
    const seen = [];
    const unsubscribe = createFreighterAdapter().subscribe((state) => seen.push(state));
    callback({ address: "GA", network: "TESTNET", networkPassphrase: TESTNET });
    unsubscribe();
    expect(seen).toEqual([{ address: "GA", network: "TESTNET", networkPassphrase: TESTNET }]);
    expect(stop).toHaveBeenCalled();
  });
});

describe("typed errors", () => {
  it.each([
    [{ code: -4, message: "The user rejected this request." }, WALLET_ERROR.REJECTED],
    ["Freighter is locked", WALLET_ERROR.LOCKED],
    [new Error("Freighter is not installed"), WALLET_ERROR.NOT_INSTALLED],
    [{ message: "Extension disabled" }, WALLET_ERROR.NOT_INSTALLED],
    [{ message: "Something odd happened" }, WALLET_ERROR.UNAVAILABLE],
    ["wrong network, switch to Testnet", WALLET_ERROR.WRONG_NETWORK],
  ])("normalises %j", (raw, code) => {
    const error = normalizeWalletError(raw);
    expect(error).toBeInstanceOf(WalletError);
    expect(error.code).toBe(code);
  });

  it("keeps the cancelled behaviour for a rejected prompt", async () => {
    freighterMock.signTransaction.mockResolvedValue({ error: { code: -4, message: "The user rejected this request." } });
    const error = await createFreighterAdapter()
      .signTransaction("AAAA", { networkPassphrase: TESTNET, address: "G" })
      .catch((err) => err);
    expect(error.code).toBe(FREIGHTER_CANCELLED_CODE);
    expect(submitFailureResult(error)).toBe("cancelled");
  });

  it("an unexplained sign failure is still a cancellation", async () => {
    freighterMock.signTransaction.mockResolvedValue({});
    await expect(
      createFreighterAdapter().signTransaction("AAAA", { networkPassphrase: TESTNET, address: "G" })
    ).rejects.toMatchObject({ code: FREIGHTER_CANCELLED_CODE, message: "Transaction signing was rejected in Freighter." });
  });

  it("reports a missing extension as not installed on connect", async () => {
    freighterMock.isConnected.mockResolvedValue({ isConnected: false });
    await expect(createFreighterAdapter().connect()).rejects.toMatchObject({ code: WALLET_ERROR.NOT_INSTALLED });
  });

  it("reports a locked wallet on connect", async () => {
    freighterMock.isConnected.mockResolvedValue({ isConnected: true });
    freighterMock.setAllowed.mockResolvedValue({ isAllowed: true });
    freighterMock.getAddress.mockResolvedValue({ address: "" });
    await expect(createFreighterAdapter().connect()).rejects.toMatchObject({ code: WALLET_ERROR.LOCKED });
  });

  it("memory wallet: locked, rejected and removed", async () => {
    const wallet = createMemoryWalletAdapter();
    setWalletAdapter(wallet);
    const xdr = unsignedXdr(wallet.control.address);
    wallet.control.lock();
    await expect(signTransactionWithWallet(xdr, { address: wallet.control.address, networkPassphrase: TESTNET })).rejects.toMatchObject({
      code: WALLET_ERROR.LOCKED,
    });
    wallet.control.unlock();
    wallet.control.rejectNext();
    await expect(signTransactionWithWallet(xdr, { address: wallet.control.address, networkPassphrase: TESTNET })).rejects.toMatchObject({
      code: WALLET_ERROR.REJECTED,
    });
    wallet.control.setAvailable(false);
    await expect(signTransactionWithWallet(xdr, { address: wallet.control.address, networkPassphrase: TESTNET })).rejects.toMatchObject({
      code: WALLET_ERROR.NOT_INSTALLED,
    });
  });
});

describe("signature verification", () => {
  it("returns a transaction signed by the expected address with the same hash", async () => {
    const wallet = createMemoryWalletAdapter();
    setWalletAdapter(wallet);
    const xdr = unsignedXdr(wallet.control.address);
    const signed = await signTransactionWithWallet(xdr, { address: wallet.control.address, networkPassphrase: TESTNET });
    expect(signed.signatures).toHaveLength(1);
    expect(signed.hash().toString("hex")).toBe(StellarSdk.TransactionBuilder.fromXDR(xdr, TESTNET).hash().toString("hex"));
  });

  it("catches an account switched while the prompt was open", async () => {
    const [a, b] = [StellarSdk.Keypair.random(), StellarSdk.Keypair.random()];
    const wallet = createMemoryWalletAdapter({ keypairs: [a, b] });
    setWalletAdapter(wallet);
    const original = wallet.signTransaction;
    wallet.signTransaction = async (...args) => {
      wallet.control.selectAccount(1);
      return original(...args);
    };
    await expect(signTransactionWithWallet(unsignedXdr(a.publicKey()), { address: a.publicKey(), networkPassphrase: TESTNET })).rejects.toMatchObject({
      code: WALLET_ERROR.WRONG_ACCOUNT,
    });
  });

  it("refuses a wallet that returns a different transaction", () => {
    const kp = StellarSdk.Keypair.random();
    const other = StellarSdk.TransactionBuilder.fromXDR(unsignedXdr(StellarSdk.Keypair.random().publicKey()), TESTNET);
    other.sign(kp);
    expect(() =>
      verifySignedEnvelope(other.toXDR(), { unsignedXdr: unsignedXdr(kp.publicKey()), address: kp.publicKey(), networkPassphrase: TESTNET })
    ).toThrow(/different transaction/);
  });

  it("refuses an envelope returned unsigned", () => {
    const kp = StellarSdk.Keypair.random();
    const xdr = unsignedXdr(kp.publicKey());
    expect(() => verifySignedEnvelope(xdr, { unsignedXdr: xdr, address: kp.publicKey(), networkPassphrase: TESTNET })).toThrow(
      WalletError
    );
  });

  it("checks an auth-entry signature is by the address over the preimage", async () => {
    const [a, b] = [StellarSdk.Keypair.random(), StellarSdk.Keypair.random()];
    const wallet = createMemoryWalletAdapter({ keypairs: [a, b] });
    setWalletAdapter(wallet);
    const preimage = Buffer.from("preimage bytes").toString("base64");
    const signature = await signAuthEntryWithWallet(preimage, { address: a.publicKey(), networkPassphrase: TESTNET });
    expect(a.verify(StellarSdk.hash(Buffer.from(preimage, "base64")), Buffer.from(signature, "base64"))).toBe(true);

    wallet.control.selectAccount(1);
    await expect(signAuthEntryWithWallet(preimage, { address: a.publicKey(), networkPassphrase: TESTNET })).rejects.toMatchObject({
      code: WALLET_ERROR.WRONG_ACCOUNT,
    });
  });
});

describe("network guard", () => {
  it("names both networks, and a custom network by its wallet label", async () => {
    const wallet = createMemoryWalletAdapter({ network: "FUTURENET", networkPassphrase: FUTURENET });
    setWalletAdapter(wallet);
    await expect(assertWalletNetwork(TESTNET)).rejects.toMatchObject({
      code: WALLET_ERROR.WRONG_NETWORK,
      message: expect.stringMatching(/Freighter is on Futurenet but the lab is on Testnet/),
    });
    wallet.control.setNetwork("My Local", "Local Network ; 2026");
    await expect(assertWalletNetwork(TESTNET)).rejects.toThrow(/Freighter is on My Local/);
    wallet.control.setNetwork("TESTNET", TESTNET);
    await expect(assertWalletNetwork(TESTNET)).resolves.toBeTruthy();
  });

  it("checks the network before the wallet is asked to sign", async () => {
    const wallet = createMemoryWalletAdapter({ network: "FUTURENET", networkPassphrase: FUTURENET });
    setWalletAdapter(wallet);
    await expect(signTransactionWithWallet(unsignedXdr(wallet.control.address), { address: wallet.control.address, networkPassphrase: TESTNET })).rejects.toMatchObject({
      code: WALLET_ERROR.WRONG_NETWORK,
    });
    expect(wallet.calls).toEqual([]);
  });
});

describe("change subscription", () => {
  it("fires once per real change, including lock, network and removal", () => {
    const [a, b] = [StellarSdk.Keypair.random(), StellarSdk.Keypair.random()];
    const wallet = createMemoryWalletAdapter({ keypairs: [a, b] });
    setWalletAdapter(wallet);
    const seen = [];
    const stop = watchWallet((state) => seen.push(state));

    wallet.control.ping();
    wallet.control.ping();
    wallet.control.selectAccount(1);
    wallet.control.selectAccount(1);
    wallet.control.setNetwork("FUTURENET", FUTURENET);
    wallet.control.lock();
    wallet.control.setAvailable(false);
    stop();
    wallet.control.selectAccount(0);

    expect(seen.map((s) => [s.address, s.networkPassphrase, s.error?.code ?? null])).toEqual([
      [a.publicKey(), TESTNET, null],
      [b.publicKey(), TESTNET, null],
      [b.publicKey(), FUTURENET, null],
      [null, FUTURENET, null],
      [null, null, WALLET_ERROR.NOT_INSTALLED],
    ]);
  });

  it("re-attaches when the active adapter is replaced", () => {
    const first = createMemoryWalletAdapter();
    const second = createMemoryWalletAdapter();
    setWalletAdapter(first);
    const seen = [];
    const stop = watchWallet((state) => seen.push(state.address));
    setWalletAdapter(second);
    stop();
    expect(seen).toEqual([first.control.address, second.control.address]);
  });
});

describe("development adapter", () => {
  it("is not installed without the explicit flag", async () => {
    await expect(enableDevelopmentWallet()).resolves.toBe(false);
    expect(getWalletAdapter().id).toBe("freighter");
  });

  it("is installed in development with the flag", async () => {
    vi.stubEnv("VITE_KITEWELL_DEV_WALLET", "memory");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(enableDevelopmentWallet()).resolves.toBe(true);
      expect(getWalletAdapter().id).toBe("memory");
    } finally {
      vi.unstubAllEnvs();
      warn.mockRestore();
    }
  });

  it("refuses to exist in a production build", () => {
    vi.stubEnv("PROD", true);
    try {
      expect(() => createMemoryWalletAdapter()).toThrow(/tests and development only/);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
