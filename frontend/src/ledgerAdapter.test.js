import { Account, Address, Asset, Keypair, Networks, Operation, StrKey, TransactionBuilder, hash, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { signAuthEntries } from "./authEntrySigning";
import {
  authEntrySummary,
  createLedgerAdapter,
  derivationPath,
  discoverLedgerAccounts,
  ledgerError,
  transactionSummary,
} from "./ledgerAdapter";
import { setWalletAdapter, signAuthEntryWithWallet, signTransactionWithWallet } from "./walletAdapter";
import { WALLET_ERROR } from "./walletErrors";

const keys = [Keypair.random(), Keypair.random(), Keypair.random()];
const PASSPHRASE = Networks.TESTNET;
const indexOf = (path) => Number(path.match(/148'\/(\d+)'/)[1]);

/** A device and its Stellar app, signing with in-memory keys. */
function fakeLedger({ config = {}, accounts = keys, overrides = {} } = {}) {
  const transports = [];
  class App {
    async getAppConfiguration() { return { version: "5.6.0", hashSigningEnabled: false, maxDataSize: 10_000, ...config }; }
    async getPublicKey(path) { return { rawPublicKey: accounts[indexOf(path)].rawPublicKey() }; }
    async signTransaction(path, payload) { return { signature: accounts[indexOf(path)].sign(hash(payload)) }; }
    async signSorobanAuthorization(path, preimage) { return { signature: accounts[indexOf(path)].sign(hash(preimage)) }; }
  }
  Object.assign(App.prototype, overrides);
  const openTransport = vi.fn(async () => {
    const transport = { close: vi.fn(async () => {}) };
    transports.push(transport);
    return transport;
  });
  return { transports, openTransport, load: async () => ({ openTransport, App }) };
}

const deps = (ledger, extra = {}) => ({ load: ledger.load, hid: {}, ...extra });
const rejectWith = (error) => async () => { throw error; };
const status = (statusCode) => Object.assign(new Error("status"), { statusCode });
const named = (name) => Object.assign(new Error(name), { name });

const payment = (source) =>
  new TransactionBuilder(new Account(source, "1"), { fee: "100", networkPassphrase: PASSPHRASE })
    .addOperation(Operation.payment({ destination: keys[2].publicKey(), asset: Asset.native(), amount: "5" }))
    .setTimeout(0)
    .build()
    .toXDR();

afterEach(() => setWalletAdapter(null));

describe("account discovery", () => {
  it("uses the standard Stellar path and reads in one session", async () => {
    const ledger = fakeLedger();
    const accounts = await discoverLedgerAccounts([0, 2], deps(ledger));

    expect(derivationPath(2)).toBe("44'/148'/2'");
    expect(accounts).toEqual([{ index: 0, address: keys[0].publicKey() }, { index: 2, address: keys[2].publicKey() }]);
    expect(ledger.openTransport).toHaveBeenCalledOnce();
    expect(ledger.transports[0].close).toHaveBeenCalledOnce();
  });

  it("refuses an index that is not a whole number", () => {
    expect(() => derivationPath(-1)).toThrow("whole number");
  });
});

describe("signing", () => {
  it("adds a verified signature to a classic transaction and releases the device", async () => {
    const ledger = fakeLedger();
    const onPrompt = vi.fn();
    const adapter = createLedgerAdapter({ ...deps(ledger), accountIndex: 1, onPrompt });
    const address = await adapter.connect();
    setWalletAdapter({ ...adapter, getNetwork: async () => ({ networkPassphrase: PASSPHRASE }) });

    const signed = await signTransactionWithWallet(payment(address), { address, networkPassphrase: PASSPHRASE });

    expect(signed.signatures).toHaveLength(1);
    expect(onPrompt.mock.calls[0][0].lines.join("\n")).toContain("payment · 5");
    expect(onPrompt).toHaveBeenLastCalledWith(null);
    expect(ledger.transports.every((item) => item.close.mock.calls.length === 1)).toBe(true);
  });

  it("co-signs without dropping the signature already there", async () => {
    const adapter = createLedgerAdapter(deps(fakeLedger()));
    await adapter.connect();
    const envelope = TransactionBuilder.fromXDR(payment(keys[1].publicKey()), PASSPHRASE);
    envelope.sign(keys[1]);

    const out = await adapter.signTransaction(envelope.toXDR(), { address: keys[0].publicKey(), networkPassphrase: PASSPHRASE });
    expect(TransactionBuilder.fromXDR(out, PASSPHRASE).signatures).toHaveLength(2);
  });

  it("signs the outer envelope of a fee bump", async () => {
    const inner = TransactionBuilder.fromXDR(payment(keys[1].publicKey()), PASSPHRASE);
    inner.sign(keys[1]);
    const bump = TransactionBuilder.buildFeeBumpTransaction(keys[0].publicKey(), "200", inner, PASSPHRASE);
    const adapter = createLedgerAdapter(deps(fakeLedger()));
    await adapter.connect();

    const out = await adapter.signTransaction(bump.toXDR(), { address: keys[0].publicKey(), networkPassphrase: PASSPHRASE });
    const parsed = TransactionBuilder.fromXDR(out, PASSPHRASE);
    expect(parsed.signatures).toHaveLength(1);
    expect(parsed.innerTransaction.signatures).toHaveLength(1);
  });

  it("signs a Soroban authorization entry while another account submits", async () => {
    const adapter = createLedgerAdapter(deps(fakeLedger()));
    const address = await adapter.connect();
    setWalletAdapter({ ...adapter, getNetwork: async () => ({ networkPassphrase: PASSPHRASE }) });
    const contract = StrKey.encodeContract(Buffer.alloc(32, 7));
    const entry = new xdr.SorobanAuthorizationEntry({
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress: new Address(contract).toScAddress(),
            functionName: "register",
            args: [nativeToScVal(address, { type: "address" })],
          }),
        ),
        subInvocations: [],
      }),
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
        new xdr.SorobanAddressCredentials({
          address: new Address(address).toScAddress(),
          nonce: xdr.Int64.fromString("42"),
          signatureExpirationLedger: 0,
          signature: xdr.ScVal.scvVoid(),
        }),
      ),
    });

    const result = await signAuthEntries({
      entries: [entry],
      sourceAddress: keys[1].publicKey(),
      connectedAddress: address,
      signer: { signAuthEntry: signAuthEntryWithWallet },
      networkPassphrase: PASSPHRASE,
      latestLedger: 1000,
    });

    expect(result.requirements[0].signed).toBe(true);
    expect(result.pending).toEqual([]);
  });

  it("refuses when a different device is now plugged in", async () => {
    const adapter = createLedgerAdapter(deps(fakeLedger()));
    const address = await adapter.connect();
    const other = createLedgerAdapter(deps(fakeLedger({ accounts: [Keypair.random()] })));

    await expect(other.signTransaction(payment(address), { address, networkPassphrase: PASSPHRASE }))
      .rejects.toMatchObject({ code: WALLET_ERROR.WRONG_ACCOUNT });
  });

  it("rejects a transaction larger than the device accepts, before asking", async () => {
    const onPrompt = vi.fn();
    const signTransaction = vi.fn();
    const adapter = createLedgerAdapter({ ...deps(fakeLedger({ config: { maxDataSize: 10 }, overrides: { signTransaction } })), onPrompt });
    const address = keys[0].publicKey();

    await expect(adapter.signTransaction(payment(address), { address, networkPassphrase: PASSPHRASE })).rejects.toThrow("too large");
    expect(signTransaction).not.toHaveBeenCalled();
    expect(onPrompt).toHaveBeenLastCalledWith(null);
  });
});

describe("error messages", () => {
  it.each([
    ["locked device", status(0x5515), WALLET_ERROR.LOCKED, "locked"],
    ["app not open", status(0x6e01), WALLET_ERROR.UNAVAILABLE, "Open the Stellar app"],
    ["user rejection", named("StellarUserRefusedError"), WALLET_ERROR.REJECTED, "rejected on the Ledger"],
    ["hash signing off", named("StellarHashSigningNotEnabledError"), WALLET_ERROR.UNAVAILABLE, "hash signing"],
    ["too large", named("StellarDataTooLargeError"), WALLET_ERROR.UNAVAILABLE, "too large"],
    ["unreadable data", named("StellarDataParsingFailedError"), WALLET_ERROR.UNAVAILABLE, "could not read"],
    ["unplugged", named("DisconnectedDeviceDuringOperation"), WALLET_ERROR.UNAVAILABLE, "unplugged"],
    ["nothing chosen", named("TransportOpenUserCancelled"), WALLET_ERROR.REJECTED, "No Ledger was chosen"],
    ["in use elsewhere", named("InvalidStateError"), WALLET_ERROR.UNAVAILABLE, "busy"],
  ])("explains a %s", (_label, error, code, text) => {
    expect(ledgerError(error)).toMatchObject({ code, message: expect.stringContaining(text) });
  });

  it("explains a browser without WebHID", async () => {
    await expect(discoverLedgerAccounts([0], { ...deps(fakeLedger()), hid: null })).rejects.toThrow("no WebHID");
  });

  it("explains an app that is too old", async () => {
    const ledger = fakeLedger({ config: { version: "5.1.9" } });
    await expect(discoverLedgerAccounts([0], deps(ledger))).rejects.toThrow("Update it to 5.2.0");
    expect(ledger.transports[0].close).toHaveBeenCalledOnce();
  });
});

describe("releasing the device", () => {
  it("times out, closes the transport and works on the next attempt", async () => {
    let calls = 0;
    const ledger = fakeLedger({
      overrides: {
        getPublicKey: async (path) => (calls++ === 0 ? new Promise(() => {}) : { rawPublicKey: keys[indexOf(path)].rawPublicKey() }),
      },
    });
    const timeouts = { open: 50, read: 20, sign: 20 };

    await expect(discoverLedgerAccounts([0], deps(ledger, { timeouts }))).rejects.toThrow("did not answer");
    expect(ledger.transports[0].close).toHaveBeenCalledOnce();
    await expect(discoverLedgerAccounts([0], deps(ledger, { timeouts }))).resolves.toHaveLength(1);
  });

  it("releases the device after a rejection", async () => {
    const ledger = fakeLedger({ overrides: { signTransaction: rejectWith(named("StellarUserRefusedError")) } });
    const adapter = createLedgerAdapter(deps(ledger));
    const address = keys[0].publicKey();

    await expect(adapter.signTransaction(payment(address), { address, networkPassphrase: PASSPHRASE }))
      .rejects.toMatchObject({ code: WALLET_ERROR.REJECTED });
    expect(ledger.transports[0].close).toHaveBeenCalledOnce();
  });
});

describe("on-screen summary", () => {
  it("lists the operations of a transaction", () => {
    expect(transactionSummary(payment(keys[0].publicKey()), PASSPHRASE).join("\n")).toMatch(/1\. payment · 5.*XLM.*to G/);
  });

  it("names the contract call of an authorization preimage", () => {
    const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
      new xdr.HashIdPreimageSorobanAuthorization({
        networkId: hash(Buffer.from(PASSPHRASE)),
        nonce: xdr.Int64.fromString("1"),
        signatureExpirationLedger: 123,
        invocation: new xdr.SorobanAuthorizedInvocation({
          function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
            new xdr.InvokeContractArgs({
              contractAddress: new Address(StrKey.encodeContract(Buffer.alloc(32, 7))).toScAddress(),
              functionName: "register",
              args: [],
            }),
          ),
          subInvocations: [],
        }),
      }),
    );
    const lines = authEntrySummary(preimage.toXDR("base64"));
    expect(lines[0]).toContain("Authorize register on C");
    expect(lines[1]).toContain("123");
  });
});
