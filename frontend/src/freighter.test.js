import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * CI-friendly tests for the Soroban helpers in ./freighter.
 *
 * Nothing here touches the network or a real wallet:
 * - `StellarSdk.rpc.Server` is mocked so simulate/prepare/send/poll are fake.
 * - The wallet is an adapter stub (walletTestUtils) whose `signTransaction` is mocked.
 * - The real SDK is used for tx building, XDR round-trips, and scVal decoding.
 */

const { sorobanServerMock, signTransactionMock, horizonLoadAccountMock, horizonSubmitMock, getNetworkDetailsMock } = vi.hoisted(() => ({
  sorobanServerMock: {
    simulateTransaction: vi.fn(),
    prepareTransaction: vi.fn(),
    sendTransaction: vi.fn(),
    getTransaction: vi.fn(),
    getAccount: vi.fn(),
  },
  signTransactionMock: vi.fn(),
  horizonLoadAccountMock: vi.fn(),
  horizonSubmitMock: vi.fn(),
  getNetworkDetailsMock: vi.fn().mockResolvedValue({
    network: "TESTNET",
    networkPassphrase: "Test SDF Network ; September 2015",
  }),
}));
const { captureNetworkContext } = await import("./networkContext");
const NETWORK_CONTEXT = captureNetworkContext();

const freighterApi = {
  isConnected: vi.fn(),
  setAllowed: vi.fn(),
  getAddress: vi.fn(),
  getNetworkDetails: getNetworkDetailsMock,
  getNetwork: vi.fn(async () => {
    const { getActiveNetwork } = await import("./network");
    const active = getActiveNetwork();
    return { network: active.id, networkPassphrase: active.passphrase };
  }),
  signTransaction: signTransactionMock,
};
const { installWalletStub } = await import("./walletTestUtils");
installWalletStub(freighterApi);

vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    Horizon: {
      ...actual.Horizon,
      Server: vi.fn(function () {
        return {
          loadAccount: horizonLoadAccountMock,
          submitTransaction: horizonSubmitMock,
        };
      }),
    },
    rpc: {
      ...actual.rpc,
      Server: vi.fn(function () {
        return sorobanServerMock;
      }),
    },
  };
});

const StellarSdk = await import("@stellar/stellar-sdk");
const {
  readKitewellState,
  registerBuilderWithFreighter,
  setPausedWithFreighter,
  unregisterBuilderWithFreighter,
  normalizeHashMemo,
  isTxBadSeqFailure,
  buildSacTransferTransaction,
  inspectInnerEnvelope,
  readByte32CommitRevealStatus,
  invokeByte32CommitReveal,
} = await import("./freighter");

const CONTRACT_ID =
  "CCWLNS5HECRJ2GM3Q6JZZDV334ZXYO6EKZLFPLQRXO6SUDAKMS4U3E3X";
// A real keypair, so the wallet stub can sign for it.
const USER = StellarSdk.Keypair.random().publicKey();

/** Soroban RPC getAccount payload the tx builder can consume. */
function rpcAccountFixture(address) {
  return new StellarSdk.Account(address, "7");
}

/** Minimal successful sim response for a read (lab_name / builder_count / get_builder). */
function simOk(retval) {
  return { error: null, result: { retval } };
}

beforeEach(() => {
  vi.clearAllMocks();
  getNetworkDetailsMock.mockResolvedValue({
    network: "TESTNET",
    networkPassphrase: StellarSdk.Networks.TESTNET,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("readKitewellState", () => {
  it("reads the configured registry from the backend first", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({
        contractId: CONTRACT_ID, labName: "Backend Lab", builderCount: 1,
        paused: true, admin: USER, pendingAdmin: null,
      }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ name: "alice" }) });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const state = await readKitewellState(CONTRACT_ID, USER);
      expect(state).toEqual({ labName: "Backend Lab", builderCount: 1,
        builder: "alice", paused: true, admin: USER, pendingAdmin: null, archived: false });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(sorobanServerMock.simulateTransaction).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("falls back to direct RPC when the backend fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    sorobanServerMock.simulateTransaction.mockImplementation(async (tx) => {
      const method = tx.operations[0].func.value().functionName();
      if (method === "lab_name") return simOk(StellarSdk.nativeToScVal("Direct Lab", { type: "string" }));
      if (method === "builder_count") return simOk(StellarSdk.nativeToScVal(0, { type: "u32" }));
      return simOk(StellarSdk.xdr.ScVal.scvVec([]));
    });
    try {
      expect((await readKitewellState(CONTRACT_ID, USER)).labName).toBe("Direct Lab");
      expect(sorobanServerMock.simulateTransaction).toHaveBeenCalledTimes(4);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("decodes lab_name, builder_count, and get_builder(Some)", async () => {
    sorobanServerMock.simulateTransaction.mockImplementation(async (tx) => {
      const method = tx.operations[0].func.value().functionName();
      if (method === "lab_name") return simOk(StellarSdk.nativeToScVal("Kitewell", { type: "string" }));
      if (method === "builder_count") return simOk(StellarSdk.nativeToScVal(2, { type: "u32" }));      if (method === "get_builder")
        return simOk(
          StellarSdk.xdr.ScVal.scvVec([
            StellarSdk.nativeToScVal("alice", { type: "string" }),
          ])
        );
      if (method === "paused")
        return simOk(StellarSdk.nativeToScVal(false, { type: "bool" }));
      if (method === "get_admin")
        return simOk(
          StellarSdk.xdr.ScVal.scvVec([
            StellarSdk.nativeToScVal(USER, { type: "address" }),
          ])
        );
      throw new Error(`unexpected method ${method}`);
    });

    const state = await readKitewellState(CONTRACT_ID, USER);

    expect(state).toEqual({
      labName: "Kitewell",
      builderCount: 2,
      builder: "alice",
      paused: false,
      admin: USER,
      archived: false,
    });

    // Four parallel reads, each a single invokeHostFunction op.
    expect(sorobanServerMock.simulateTransaction).toHaveBeenCalledTimes(4);
    const ops = sorobanServerMock.simulateTransaction.mock.calls.map(
      ([tx]) => tx.operations[0]
    );
    expect(ops.map((op) => op.func.value().functionName())).toEqual([
      "lab_name",
      "builder_count",
      "get_builder",
      "get_admin",
    ]);
  });

  it("returns null for get_builder(None) and 0 count on a fresh registry", async () => {
    sorobanServerMock.simulateTransaction.mockImplementation(async (tx) => {
      const method = tx.operations[0].func.value().functionName();
      if (method === "lab_name") return simOk(StellarSdk.nativeToScVal("Kitewell", { type: "string" }));
      if (method === "builder_count") return simOk(StellarSdk.nativeToScVal(0, { type: "u32" }));
      if (method === "paused") return simOk(StellarSdk.nativeToScVal(false, { type: "bool" }));
      return simOk(StellarSdk.xdr.ScVal.scvVec([]));
    });

    const state = await readKitewellState(CONTRACT_ID, null);

    expect(state).toEqual({ labName: "Kitewell", builderCount: 0, builder: null, paused: false, admin: null, archived: false });
  });

  it("falls back to the zero address when no viewer is passed", async () => {
    sorobanServerMock.simulateTransaction.mockImplementation(async (tx) => {
      const method = tx.operations[0].func.value().functionName();
      if (method === "get_builder") {
        const caller = tx.operations[0].func.value().args()[0];
        return simOk(caller);
      }
      if (method === "paused") return simOk(StellarSdk.nativeToScVal(false, { type: "bool" }));
      if (method === "get_admin") return simOk(StellarSdk.xdr.ScVal.scvVec([]));
      return simOk(StellarSdk.nativeToScVal("Kitewell", { type: "string" }));
    });

    const state = await readKitewellState(CONTRACT_ID, null);

    expect(state.builder).toBe(
      "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF"
    );
  });

  it("throws a method-tagged error when a simulation fails", async () => {
    sorobanServerMock.simulateTransaction.mockResolvedValue({
      error: "Storage access exceeded",
    });

    await expect(readKitewellState(CONTRACT_ID, USER)).rejects.toMatchObject({
      message: "The contract call failed while reading or writing ledger storage.",
      decoded: { category: "storage" },
    });
  });

  it("rejects non-contract ids before any RPC call", async () => {
    await expect(readKitewellState("GAAAAWTF", USER)).rejects.toThrow(
      "valid Soroban contract"
    );
    expect(sorobanServerMock.simulateTransaction).not.toHaveBeenCalled();
  });
});

describe("hash memo helpers", () => {
  it("accepts a 32-byte hex fixture and strips spaces", () => {
    const hex = "ab".repeat(32);
    expect(normalizeHashMemo(`${hex.slice(0, 20)} ${hex.slice(20)}`)).toBe(hex);
  });

  it("rejects 31-byte, 33-byte, empty, and non-hex values", () => {
    expect(() => normalizeHashMemo("ab".repeat(31))).toThrow(/64 hexadecimal/);
    expect(() => normalizeHashMemo("ab".repeat(33))).toThrow(/64 hexadecimal/);
    expect(() => normalizeHashMemo(" ")).toThrow(/required/);
    expect(() => normalizeHashMemo("z".repeat(64))).toThrow(/64 hexadecimal/);
  });
});

describe("stale sequence errors", () => {
  it("offers reload only for tx_bad_seq failures", () => {
    expect(isTxBadSeqFailure({ response: { data: { extras: { result_codes: { transaction: "tx_bad_seq" } } } } })).toBe(true);
    expect(isTxBadSeqFailure({ response: { data: { extras: { result_codes: { transaction: "tx_failed" } } } } })).toBe(false);
  });
});

describe("SAC asset transfers", () => {
  it("builds invokeHostFunction instead of a payment operation", () => {
    const issuer = StellarSdk.Keypair.random().publicKey();
    const source = StellarSdk.Keypair.random().publicKey();
    const destination = StellarSdk.Keypair.random().publicKey();
    const tx = buildSacTransferTransaction(source, destination, "1.25", {
      isNative: false,
      code: "FOO",
      issuer,
    }, "7");

    expect(tx.operations).toHaveLength(1);
    expect(tx.operations[0].type).toBe("invokeHostFunction");
  });

  it("rejects the source as destination", () => {
    const source = StellarSdk.Keypair.random().publicKey();
    expect(() => buildSacTransferTransaction(source, source, "1", {
      isNative: false,
      code: "FOO",
      issuer: StellarSdk.Keypair.random().publicKey(),
    }, "7")).toThrow(/different/);
  });
});

describe("byte32 commit-reveal contract calls", () => {
  it("checks the connected wallet's slot before committing", async () => {
    const id = StellarSdk.nativeToScVal(new Uint8Array([1, 2]), { type: "bytes" });
    sorobanServerMock.simulateTransaction.mockResolvedValue(
      simOk(StellarSdk.nativeToScVal(false, { type: "bool" }))
    );

    await expect(readByte32CommitRevealStatus(CONTRACT_ID, USER, id, NETWORK_CONTEXT))
      .resolves.toEqual({ exists: false, record: null });
    expect(sorobanServerMock.simulateTransaction).toHaveBeenCalledOnce();
    expect(sorobanServerMock.simulateTransaction.mock.calls[0][0].operations[0].func.value().functionName())
      .toBe("has_commitment");
  });

  it("submits a prepared commit through Freighter and allows only commit/reveal", async () => {
    sorobanServerMock.getAccount.mockResolvedValue(rpcAccountFixture(USER));
    sorobanServerMock.prepareTransaction.mockImplementation(async (transaction) => transaction);
    signTransactionMock.mockImplementation(async (xdr) => ({ signedTxXdr: xdr, error: null }));
    sorobanServerMock.sendTransaction.mockResolvedValue({ status: "PENDING", hash: "commit-hash" });
    sorobanServerMock.getTransaction.mockResolvedValue({
      status: "SUCCESS",
      returnValue: StellarSdk.xdr.ScVal.scvVoid(),
    });

    const id = StellarSdk.nativeToScVal(new Uint8Array([1, 2]), { type: "bytes" });
    const hash = StellarSdk.nativeToScVal(new Uint8Array(32), { type: "bytes" });
    await expect(invokeByte32CommitReveal(USER, CONTRACT_ID, "commit", [
      StellarSdk.nativeToScVal(USER, { type: "address" }), id, hash,
    ], NETWORK_CONTEXT)).resolves.toMatchObject({ hash: "commit-hash" });

    const signed = StellarSdk.TransactionBuilder.fromXDR(
      signTransactionMock.mock.calls[0][0],
      StellarSdk.Networks.TESTNET
    );
    expect(signed.operations[0].func.value().functionName().toString()).toBe("commit");
    await expect(invokeByte32CommitReveal(USER, CONTRACT_ID, "arbitrary", [], NETWORK_CONTEXT))
      .rejects.toThrow(/Invalid byte32 commit-reveal call/);
    expect(sorobanServerMock.getAccount).toHaveBeenCalledOnce();
  });

  it("maps contract error codes into reveal guidance", async () => {
    sorobanServerMock.getAccount.mockResolvedValue(rpcAccountFixture(USER));
    sorobanServerMock.prepareTransaction.mockRejectedValue(new Error("Error(Contract, #4)"));
    const args = [
      StellarSdk.nativeToScVal(USER, { type: "address" }),
      StellarSdk.nativeToScVal(new Uint8Array([1]), { type: "bytes" }),
      StellarSdk.nativeToScVal(new Uint8Array([2]), { type: "bytes" }),
      StellarSdk.nativeToScVal(new Uint8Array([3]), { type: "bytes" }),
    ];

    await expect(invokeByte32CommitReveal(USER, CONTRACT_ID, "reveal", args, NETWORK_CONTEXT))
      .rejects.toThrow(/HashMismatch/);
  });
});

describe("fee-bump envelopes", () => {
  it("inspects inner transaction metadata and preserves inner XDR for wrapping", () => {
    const source = StellarSdk.Keypair.random().publicKey();
    const inner = new StellarSdk.TransactionBuilder(new StellarSdk.Account(source, "7"), {
      fee: "200",
      networkPassphrase: StellarSdk.Networks.TESTNET,
    })
      .addOperation(StellarSdk.Operation.bumpSequence({ bumpTo: "8" }))
      .addOperation(StellarSdk.Operation.bumpSequence({ bumpTo: "9" }))
      .setTimeout(30)
      .build();

    const inspected = inspectInnerEnvelope(inner.toXDR());
    expect(inspected.operationCount).toBe(2);
    expect(inspected.source).toBe(source);
    expect(inspected.fee).toBe("400");

    const feeBump = StellarSdk.TransactionBuilder.buildFeeBumpTransaction(
      source,
      "200",
      inspected.transaction,
      StellarSdk.Networks.TESTNET
    );
    expect(feeBump.innerTransaction.toXDR()).toBe(inner.toXDR());
  });

  it("refuses already fee-bumped envelopes", () => {
    const source = StellarSdk.Keypair.random().publicKey();
    const inner = new StellarSdk.TransactionBuilder(new StellarSdk.Account(source, "7"), {
      fee: "200",
      networkPassphrase: StellarSdk.Networks.TESTNET,
    }).addOperation(StellarSdk.Operation.bumpSequence({ bumpTo: "8" })).setTimeout(30).build();
    const feeBump = StellarSdk.TransactionBuilder.buildFeeBumpTransaction(source, "200", inner, StellarSdk.Networks.TESTNET);
    expect(() => inspectInnerEnvelope(feeBump.toXDR())).toThrow(/already a fee-bump/i);
  });
});

describe("registerBuilderWithFreighter", () => {
  it("signs via Freighter, submits, polls, and returns hash + returnValue", async () => {
    sorobanServerMock.getAccount.mockResolvedValue(rpcAccountFixture(USER));
    sorobanServerMock.prepareTransaction.mockImplementation(async (tx) => {
      // Mirror prepareTransaction: simulate then assemble.
      const sim = {
        _parsed: true,
        transactionData: new StellarSdk.SorobanDataBuilder().setResourceFee(
          "4321"
        ),
        minResourceFee: "123",
        result: { auth: [], retval: StellarSdk.nativeToScVal(undefined, { type: "void" }) },
      };
      return StellarSdk.rpc.assembleTransaction(tx, sim).build();
    });
    // The wallet signs exactly the prepared transaction it is given.
    signTransactionMock.mockImplementation(async (xdr) => ({ error: null, signedTxXdr: xdr }));
    sorobanServerMock.sendTransaction.mockResolvedValue({
      status: "PENDING",
      hash: "abc123def456",
    });
    sorobanServerMock.getTransaction.mockResolvedValue({
      status: "SUCCESS",
      returnValue: StellarSdk.nativeToScVal(undefined, { type: "void" }),
    });

    const result = await registerBuilderWithFreighter(USER, CONTRACT_ID, "  stellar-alice  ");

    expect(result).toEqual({
      hash: "abc123def456",
      returnValue: null, // void() decodes to null
      confirmed: true,
    });

    // Freighter was asked to sign the prepared tx XDR.
    expect(signTransactionMock).toHaveBeenCalledTimes(1);
    const [xdr, opts] = signTransactionMock.mock.calls[0];
    expect(opts).toEqual({
      networkPassphrase: StellarSdk.Networks.TESTNET,
      address: USER,
    });
    const signedForFreighter = StellarSdk.TransactionBuilder.fromXDR(
      xdr,
      StellarSdk.Networks.TESTNET
    );
    expect(signedForFreighter.fee).toBe("4421"); // assembled: 4321 resource + 100 inclusion

    // The invoke carries caller + trimmed name.
    const invoke = signedForFreighter.operations[0].func.value();
    // After an XDR round-trip the name comes back as an ScBytes Buffer.
    expect(invoke.functionName().toString()).toBe("register");
    expect(StellarSdk.scValToNative(invoke.args()[0])).toBe(USER);
    expect(StellarSdk.scValToNative(invoke.args()[1])).toBe("stellar-alice");

    // Submitted via Soroban RPC and polled to SUCCESS.
    expect(sorobanServerMock.sendTransaction).toHaveBeenCalledTimes(1);
    expect(sorobanServerMock.getTransaction).toHaveBeenCalledWith("abc123def456");
  });

  it("throws a hash-tagged error when submission is rejected (ERROR)", async () => {
    sorobanServerMock.getAccount.mockResolvedValue(rpcAccountFixture(USER));
    sorobanServerMock.prepareTransaction.mockImplementation(async (tx) =>
      StellarSdk.rpc
        .assembleTransaction(tx, {
          _parsed: true,
          transactionData: new StellarSdk.SorobanDataBuilder(),
          minResourceFee: "0",
          result: { auth: [], retval: StellarSdk.nativeToScVal(undefined, { type: "void" }) },
        })
        .build()
    );
    signTransactionMock.mockImplementation(async (xdr) => ({ error: null, signedTxXdr: xdr }));
    sorobanServerMock.sendTransaction.mockResolvedValue({
      status: "ERROR",
      hash: "deadbeef",
    });

    await expect(registerBuilderWithFreighter(USER, CONTRACT_ID, "alice")).rejects.toThrow(
      "Contract invoke rejected by the network. Tx hash: deadbeef"
    );
    expect(sorobanServerMock.getTransaction).not.toHaveBeenCalled();
  });

  it("throws a hash-tagged error when the tx fails on-chain (FAILED)", async () => {
    sorobanServerMock.getAccount.mockResolvedValue(rpcAccountFixture(USER));
    sorobanServerMock.prepareTransaction.mockImplementation(async (tx) =>
      StellarSdk.rpc
        .assembleTransaction(tx, {
          _parsed: true,
          transactionData: new StellarSdk.SorobanDataBuilder(),
          minResourceFee: "0",
          result: { auth: [], retval: StellarSdk.nativeToScVal(undefined, { type: "void" }) },
        })
        .build()
    );
    signTransactionMock.mockImplementation(async (xdr) => ({ error: null, signedTxXdr: xdr }));
    sorobanServerMock.sendTransaction.mockResolvedValue({
      status: "PENDING",
      hash: "feedface",
    });
    sorobanServerMock.getTransaction.mockResolvedValue({ status: "FAILED" });

    await expect(registerBuilderWithFreighter(USER, CONTRACT_ID, "alice")).rejects.toThrow(
      "Contract invoke failed on-chain. Tx hash: feedface"
    );
  });

  it("returns confirmed:false when polling times out", async () => {
    vi.useFakeTimers();
    try {
      sorobanServerMock.getAccount.mockResolvedValue(rpcAccountFixture(USER));
      sorobanServerMock.prepareTransaction.mockImplementation(async (tx) =>
        StellarSdk.rpc
          .assembleTransaction(tx, {
            _parsed: true,
            transactionData: new StellarSdk.SorobanDataBuilder(),
            minResourceFee: "0",
            result: { auth: [], retval: StellarSdk.nativeToScVal(undefined, { type: "void" }) },
          })
          .build()
      );
      signTransactionMock.mockImplementation(async (xdr) => ({ error: null, signedTxXdr: xdr }));
      sorobanServerMock.sendTransaction.mockResolvedValue({
        status: "PENDING",
        hash: "pending123",
      });
      sorobanServerMock.getTransaction.mockResolvedValue({ status: "NOT_FOUND" });

      const promise = registerBuilderWithFreighter(USER, CONTRACT_ID, "alice");
      // 15 polls x 2s — flush the polling loop.
      await vi.advanceTimersByTimeAsync(31_000);
      await expect(promise).resolves.toEqual({
        hash: "pending123",
        returnValue: null,
        confirmed: false,
      });
      expect(sorobanServerMock.getTransaction).toHaveBeenCalledTimes(15);
    } finally {
      vi.useRealTimers();
    }
  });

  it("surfaces Freighter signing rejections", async () => {
    sorobanServerMock.getAccount.mockResolvedValue(rpcAccountFixture(USER));
    sorobanServerMock.prepareTransaction.mockImplementation(async (tx) =>
      StellarSdk.rpc
        .assembleTransaction(tx, {
          _parsed: true,
          transactionData: new StellarSdk.SorobanDataBuilder(),
          minResourceFee: "0",
          result: { auth: [], retval: StellarSdk.nativeToScVal(undefined, { type: "void" }) },
        })
        .build()
    );
    signTransactionMock.mockResolvedValue({
      error: { message: "user declined" },
      signedTxXdr: null,
    });

    await expect(registerBuilderWithFreighter(USER, CONTRACT_ID, "alice")).rejects.toThrow(
      "user declined"
    );
    expect(sorobanServerMock.sendTransaction).not.toHaveBeenCalled();
  });

  it("rejects empty names without touching Freighter", async () => {
    await expect(registerBuilderWithFreighter(USER, CONTRACT_ID, "   ")).rejects.toThrow(
      "Enter a builder name to register."
    );
    expect(signTransactionMock).not.toHaveBeenCalled();
    expect(sorobanServerMock.getAccount).not.toHaveBeenCalled();
  });

  it("rejects names longer than 64 characters", async () => {
    await expect(
      registerBuilderWithFreighter(USER, CONTRACT_ID, "a".repeat(65))
    ).rejects.toThrow("64 characters or fewer");
    expect(sorobanServerMock.getAccount).not.toHaveBeenCalled();
  });

  it("allows a 64-character (multibyte-safe) name", async () => {
    sorobanServerMock.getAccount.mockResolvedValue(rpcAccountFixture(USER));
    sorobanServerMock.prepareTransaction.mockImplementation(async (tx) =>
      StellarSdk.rpc
        .assembleTransaction(tx, {
          _parsed: true,
          transactionData: new StellarSdk.SorobanDataBuilder(),
          minResourceFee: "0",
          result: { auth: [], retval: StellarSdk.nativeToScVal(undefined, { type: "void" }) },
        })
        .build()
    );
    signTransactionMock.mockImplementation(async (xdr) => ({ error: null, signedTxXdr: xdr }));
    sorobanServerMock.sendTransaction.mockResolvedValue({
      status: "PENDING",
      hash: "h",
    });
    sorobanServerMock.getTransaction.mockResolvedValue({ status: "SUCCESS" });

    const result = await registerBuilderWithFreighter(USER, CONTRACT_ID, "é".repeat(64));
    expect(result.confirmed).toBe(true);
  });

  it("rejects invalid public keys", async () => {
    await expect(
      registerBuilderWithFreighter("NOT_A_KEY", CONTRACT_ID, "alice")
    ).rejects.toThrow("Connect a valid Freighter address first.");
  });

  it("rejects invalid contract ids", async () => {
    await expect(
      registerBuilderWithFreighter(USER, "GAAAAWTF", "alice")
    ).rejects.toThrow("valid Soroban contract");
  });
});

describe("pause and unregister through the generated client", () => {
  /** Assemble without changing the call, so sendTransaction receives it. */
  function prepareAsIs() {
    sorobanServerMock.prepareTransaction.mockImplementation(async (tx) =>
      StellarSdk.rpc
        .assembleTransaction(tx, {
          _parsed: true,
          transactionData: new StellarSdk.SorobanDataBuilder(),
          minResourceFee: "0",
          result: { auth: [], retval: StellarSdk.nativeToScVal(undefined, { type: "void" }) },
        })
        .build()
    );
  }

  function signAsIs() {
    signTransactionMock.mockImplementation(async (xdr) => ({
      error: null,
      signedTxXdr: xdr,
    }));
  }

  it("signs set_paused as the admin and reports the confirmation", async () => {
    sorobanServerMock.getAccount.mockResolvedValue(rpcAccountFixture(USER));
    prepareAsIs();
    signAsIs();
    sorobanServerMock.sendTransaction.mockResolvedValue({ status: "PENDING", hash: "pause123" });
    sorobanServerMock.getTransaction.mockResolvedValue({ status: "SUCCESS" });

    const result = await setPausedWithFreighter(USER, CONTRACT_ID, true);

    expect(result).toEqual({ hash: "pause123", returnValue: null, confirmed: true });

    const [xdr, opts] = signTransactionMock.mock.calls[0];
    expect(opts).toEqual({ networkPassphrase: StellarSdk.Networks.TESTNET, address: USER });
    const signed = StellarSdk.TransactionBuilder.fromXDR(xdr, StellarSdk.Networks.TESTNET);
    const invoke = signed.operations[0].func.value();
    expect(invoke.functionName().toString()).toBe("set_paused");
    expect(StellarSdk.scValToNative(invoke.args()[0])).toBe(USER);
    expect(StellarSdk.scValToNative(invoke.args()[1])).toBe(true);
  });

  it("signs unregister for the connected builder", async () => {
    sorobanServerMock.getAccount.mockResolvedValue(rpcAccountFixture(USER));
    prepareAsIs();
    signAsIs();
    sorobanServerMock.sendTransaction.mockResolvedValue({ status: "PENDING", hash: "unreg123" });
    sorobanServerMock.getTransaction.mockResolvedValue({ status: "SUCCESS" });

    const result = await unregisterBuilderWithFreighter(USER, CONTRACT_ID);

    expect(result.confirmed).toBe(true);

    const [xdr] = signTransactionMock.mock.calls[0];
    const signed = StellarSdk.TransactionBuilder.fromXDR(xdr, StellarSdk.Networks.TESTNET);
    const invoke = signed.operations[0].func.value();
    expect(invoke.functionName().toString()).toBe("unregister");
    expect(StellarSdk.scValToNative(invoke.args()[0])).toBe(USER);
  });

  it("turns a NotAdmin contract error into plain language without submitting", async () => {
    sorobanServerMock.getAccount.mockResolvedValue(rpcAccountFixture(USER));
    sorobanServerMock.prepareTransaction.mockRejectedValue(
      new Error("HostError: Error(Contract, #3)")
    );

    await expect(setPausedWithFreighter(USER, CONTRACT_ID, true)).rejects.toThrow(
      "Only the lab admin can do that. The transaction was not submitted."
    );
    expect(signTransactionMock).not.toHaveBeenCalled();
    expect(sorobanServerMock.sendTransaction).not.toHaveBeenCalled();
  });

  it("turns a Paused contract error into plain language while registering", async () => {
    sorobanServerMock.getAccount.mockResolvedValue(rpcAccountFixture(USER));
    sorobanServerMock.prepareTransaction.mockRejectedValue(
      new Error("HostError: Error(Contract, #4)")
    );

    await expect(
      registerBuilderWithFreighter(USER, CONTRACT_ID, "alice")
    ).rejects.toThrow("Registration is paused by the lab admin. Unpause it to register.");
    expect(sorobanServerMock.sendTransaction).not.toHaveBeenCalled();
  });

  it("turns a NotRegistered contract error into plain language", async () => {
    sorobanServerMock.getAccount.mockResolvedValue(rpcAccountFixture(USER));
    sorobanServerMock.prepareTransaction.mockRejectedValue(
      new Error("HostError: Error(Contract, #6)")
    );

    await expect(unregisterBuilderWithFreighter(USER, CONTRACT_ID)).rejects.toThrow(
      "This builder is not registered, so there is nothing to remove."
    );
    expect(sorobanServerMock.sendTransaction).not.toHaveBeenCalled();
  });

  it("refuses to submit when Freighter is on a different network than the contract", async () => {
    freighterApi.getNetwork.mockResolvedValueOnce({
      network: "FUTURENET",
      networkPassphrase: StellarSdk.Networks.FUTURENET,
    });

    await expect(setPausedWithFreighter(USER, CONTRACT_ID, true)).rejects.toThrow(
      /Freighter is on .+ but this contract is on /
    );
    expect(sorobanServerMock.getAccount).not.toHaveBeenCalled();
    expect(signTransactionMock).not.toHaveBeenCalled();
  });
});
