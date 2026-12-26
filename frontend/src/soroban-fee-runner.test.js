import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Issue #761 runner tests: the shared Soroban runner honors the fee setting,
 * applies margins, re-simulates on staleness or form changes, enforces the
 * ceiling, retries one resource failure with a fresh sequence and higher
 * margin, and reads the charged fee plus refund.
 */

const { sorobanServerMock, signTransactionMock } = vi.hoisted(() => ({
  sorobanServerMock: {
    simulateTransaction: vi.fn(),
    prepareTransaction: vi.fn(),
    sendTransaction: vi.fn(),
    getTransaction: vi.fn(),
    getAccount: vi.fn(),
    getLatestLedger: vi.fn(),
    getNetwork: vi.fn(),
    getLedgerEntries: vi.fn(),
  },
  signTransactionMock: vi.fn(),
}));

const PASSPHRASE = "Test SDF Network ; September 2015";
const freighterApi = {
  isConnected: vi.fn(),
  setAllowed: vi.fn(),
  getAddress: vi.fn(),
  getNetwork: vi.fn().mockResolvedValue({
    network: "TESTNET",
    networkPassphrase: PASSPHRASE,
  }),
  getNetworkDetails: vi.fn().mockResolvedValue({
    network: "TESTNET",
    networkPassphrase: PASSPHRASE,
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
          loadAccount: vi.fn(),
          submitTransaction: vi.fn(),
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
const { persistentStore } = await import("./persistentStore.js");
const { saveFeeSetting } = await import("./feeSetting");
const { setActiveNetwork } = await import("./network");
const {
  buildContractTx,
  extendContractTtlWithFreighter,
  runSorobanTransaction,
  simulateSorobanContract,
} = await import("./freighter");
const { createKitewellClient } = await import("./kitewellClient");

const CONTRACT_ID =
  "CCWLNS5HECRJ2GM3Q6JZZDV334ZXYO6EKZLFPLQRXO6SUDAKMS4U3E3X";
const USER = StellarSdk.Keypair.random().publicKey();
const CONTRACT = new StellarSdk.Contract(CONTRACT_ID);

function memoryStorage() {
  const data = new Map();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
  };
}

function registerTx(accountSequence = "7") {
  const account = new StellarSdk.Account(USER, accountSequence);
  return buildContractTx(
    CONTRACT,
    "register",
    [
      StellarSdk.nativeToScVal(USER, { type: "address" }),
      StellarSdk.nativeToScVal("alice", { type: "string" }),
    ],
    account
  );
}

function simFixture({
  minResourceFee = "500",
  instructions = 1000,
  readBytes = 500,
  writeBytes = 300,
  ledger = 100,
  error = null,
  restorePreamble = null,
  extra = {},
} = {}) {
  if (error) return { error };
  const builder = new StellarSdk.SorobanDataBuilder()
    .setResources(instructions, readBytes, writeBytes)
    .setResourceFee(minResourceFee);
  return {
    _parsed: true,
    transactionData: builder,
    minResourceFee,
    latestLedger: ledger,
    restorePreamble,
    result: {
      auth: [],
      retval: StellarSdk.xdr.ScVal.scvVoid(),
    },
    ...extra,
  };
}

function signAsIs() {
  signTransactionMock.mockImplementation(async (xdr) => ({
    signedTxXdr: xdr,
    error: null,
  }));
}

function signedTx(index = 0) {
  return StellarSdk.TransactionBuilder.fromXDR(
    signTransactionMock.mock.calls[index][0],
    PASSPHRASE
  );
}

beforeEach(async () => {
  vi.clearAllMocks();
  for (const fn of [...Object.values(sorobanServerMock), signTransactionMock]) {
    fn.mockReset();
  }
  vi.stubGlobal("localStorage", memoryStorage());
  setActiveNetwork("TESTNET");
  await persistentStore.clear("fee");
  saveFeeSetting({
    source: "custom",
    stroops: "100",
    instructionMargin: 10,
    resourceMargin: 10,
  });
  sorobanServerMock.getAccount.mockResolvedValue(
    new StellarSdk.Account(USER, "8")
  );
  sorobanServerMock.getNetwork.mockResolvedValue({});
  sorobanServerMock.getLatestLedger.mockResolvedValue({ sequence: 100 });
  sorobanServerMock.simulateTransaction.mockResolvedValue(simFixture());
  sorobanServerMock.sendTransaction.mockResolvedValue({
    status: "PENDING",
    hash: "hash-1",
  });
  sorobanServerMock.getTransaction.mockResolvedValue({
    status: "SUCCESS",
    returnValue: StellarSdk.xdr.ScVal.scvVoid(),
  });
  signAsIs();
});

describe("Soroban inclusion fee and TTL simulation", () => {
  it("builds contract calls with the user fee and optional override", () => {
    expect(registerTx().fee).toBe("100");
    saveFeeSetting({ source: "custom", stroops: "250" });
    expect(registerTx().fee).toBe("250");
    saveFeeSetting({ source: "custom", stroops: "250", contractFee: "400" });
    expect(registerTx().fee).toBe("400");
    expect(
      buildContractTx(
        CONTRACT,
        "register",
        [
          StellarSdk.nativeToScVal(USER, { type: "address" }),
          StellarSdk.nativeToScVal("alice", { type: "string" }),
        ],
        new StellarSdk.Account(USER, "7"),
        60,
        { feeOverride: "600" }
      ).fee
    ).toBe("600");
  });

  it("replaces the fixed TTL resource fee with animated simulated values", async () => {
    saveFeeSetting({
      source: "custom",
      stroops: "250",
      instructionMargin: 10,
      resourceMargin: 10,
    });
    sorobanServerMock.getAccount.mockResolvedValue(
      new StellarSdk.Account(USER, "7")
    );
    const ttlSimulation = simFixture({
      minResourceFee: "500",
      instructions: 100,
      readBytes: 20,
      writeBytes: 10,
      ledger: 4000,
    });
    ttlSimulation.transactionData = new StellarSdk.SorobanDataBuilder()
      .setFootprint([CONTRACT.getFootprint()], [])
      .setResources(100, 20, 10)
      .setResourceFee("500")
      .build();
    sorobanServerMock.simulateTransaction.mockResolvedValue(ttlSimulation);
    sorobanServerMock.getTransaction.mockResolvedValue({
      status: "SUCCESS",
      feeCharged: "800",
      refund: "25",
    });

    const result = await extendContractTtlWithFreighter(USER, CONTRACT_ID, 9000, {
      currentDeadline: 6000,
      latestLedger: 4000,
    });

    expect(result).toMatchObject({
      hash: "hash-1",
      confirmed: true,
      liveUntilLedgerSeq: 9000,
      chargedFee: "800",
      refund: "25",
    });
    const signed = signedTx(0);
    // 250 inclusion + 550 margined resource fee, not the old literal 100.
    expect(signed.fee).toBe("800");
    const data = signed.toEnvelope().v1().tx().ext().value();
    expect(data.resourceFee().toString()).toBe("550");
  });
});

describe("shared Soroban runner", () => {
  it("applies margins, enforces them on assembly, and returns charged fee plus refund", async () => {
    sorobanServerMock.simulateTransaction.mockResolvedValue(
      simFixture({
        minResourceFee: "1000",
        instructions: 1000,
        readBytes: 500,
        writeBytes: 300,
      })
    );
    sorobanServerMock.getTransaction.mockResolvedValue({
      status: "SUCCESS",
      returnValue: StellarSdk.xdr.ScVal.scvVoid(),
      feeCharged: "1200",
      refund: "100",
    });

    const result = await runSorobanTransaction(registerTx(), USER, "register");

    expect(result).toMatchObject({
      hash: "hash-1",
      chargedFee: "1200",
      refund: "100",
      fee: { chargedFee: "1200", refund: "100" },
    });
    const signed = signedTx(0);
    expect(signed.fee).toBe("1200"); // 1000 * 1.1 resource + 100 inclusion
    expect(
      signed.toEnvelope().v1().tx().ext().value().resources().instructions()
    ).toBe(1100);
  });

  it("re-simulates a stale ledger and asks before a material fee change", async () => {
    const initial = await simulateSorobanContract(registerTx(), { formKey: "k1" });
    expect(initial.margined.totalFee).toBe("650");

    sorobanServerMock.simulateTransaction.mockResolvedValue(
      simFixture({ minResourceFee: "5000", ledger: 120 })
    );
    sorobanServerMock.getLatestLedger.mockResolvedValue({ sequence: 120 });

    await expect(
      runSorobanTransaction(registerTx(), USER, "register", {
        simulation: initial,
        formKey: "k1",
        latestLedger: 120,
      })
    ).rejects.toMatchObject({ code: "FEE_CHANGED" });
    expect(sorobanServerMock.simulateTransaction).toHaveBeenCalledTimes(2);
    expect(signTransactionMock).not.toHaveBeenCalled();

    const confirmed = await runSorobanTransaction(registerTx(), USER, "register", {
      simulation: initial,
      formKey: "k1",
      latestLedger: 120,
      confirmMaterialChange: true,
    });
    expect(confirmed.hash).toBe("hash-1");
    expect(signedTx(0).fee).toBe("5600");
  });

  it("blocks signing when the assembled total fee exceeds the ceiling", async () => {
    saveFeeSetting({
      source: "custom",
      stroops: "100",
      instructionMargin: 10,
      resourceMargin: 10,
      maxFee: "1100",
    });
    sorobanServerMock.simulateTransaction.mockResolvedValue(
      simFixture({ minResourceFee: "1000" })
    );

    await expect(
      runSorobanTransaction(registerTx(), USER, "register")
    ).rejects.toMatchObject({ code: "FEE_CEILING" });
    expect(signTransactionMock).not.toHaveBeenCalled();
    expect(sorobanServerMock.sendTransaction).not.toHaveBeenCalled();
  });

  it("retries one resource failure with a higher margin and a fresh account sequence", async () => {
    sorobanServerMock.simulateTransaction
      .mockResolvedValueOnce({ error: "HostError: Error(Budget, Exceeded)" })
      .mockResolvedValue(
        simFixture({ minResourceFee: "1000", instructions: 1000 })
      );
    sorobanServerMock.getAccount.mockResolvedValue(
      new StellarSdk.Account(USER, "8")
    );

    const result = await runSorobanTransaction(registerTx("7"), USER, "register");

    expect(result.retried).toBe(true);
    expect(sorobanServerMock.simulateTransaction).toHaveBeenCalledTimes(2);
    expect(sorobanServerMock.getAccount).toHaveBeenCalledTimes(1);
    expect(signTransactionMock).toHaveBeenCalledTimes(1);
    const signed = signedTx(0);
    expect(signed.sequence).toBe("9");
    expect(signed.fee).toBe("1700"); // 1000 * 1.6 resource + 100 inclusion
  });

  it("never re-submits a consumed sequence after an on-chain resource failure", async () => {
    sorobanServerMock.sendTransaction
      .mockResolvedValueOnce({ status: "PENDING", hash: "hash-1" })
      .mockResolvedValueOnce({ status: "PENDING", hash: "hash-2" });
    sorobanServerMock.getTransaction
      .mockResolvedValueOnce({
        status: "FAILED",
        error: "insufficient resources",
      })
      .mockResolvedValueOnce({
        status: "SUCCESS",
        feeCharged: "1700",
        refund: "0",
      });
    sorobanServerMock.getAccount.mockResolvedValue(
      new StellarSdk.Account(USER, "8")
    );

    const result = await runSorobanTransaction(registerTx("7"), USER, "register");

    expect(result).toMatchObject({ hash: "hash-2", retried: true });
    expect(signTransactionMock).toHaveBeenCalledTimes(2);
    expect(signedTx(0).sequence).toBe("8");
    expect(signedTx(1).sequence).toBe("9");
    expect(sorobanServerMock.sendTransaction).toHaveBeenCalledTimes(2);
  });

  it("refuses to re-submit when the rebuild returns an already consumed sequence", async () => {
    sorobanServerMock.getTransaction.mockResolvedValueOnce({
      status: "FAILED",
      error: "insufficient resources",
    });
    // The account reload still reports the old sequence, so the rebuilt
    // transaction would reuse the consumed sequence and must not be sent.
    sorobanServerMock.getAccount.mockResolvedValue(
      new StellarSdk.Account(USER, "7")
    );

    await expect(
      runSorobanTransaction(registerTx("7"), USER, "register")
    ).rejects.toMatchObject({ code: "SEQUENCE_REUSED" });
    expect(signTransactionMock).toHaveBeenCalledTimes(1);
    expect(sorobanServerMock.sendTransaction).toHaveBeenCalledTimes(1);
  });
});

describe("generated Kitewell client fee wiring", () => {
  it("honors the contract fee override, margins and charged fee readout", async () => {
    saveFeeSetting({
      source: "custom",
      stroops: "100",
      contractFee: "300",
      instructionMargin: 10,
      resourceMargin: 10,
    });
    sorobanServerMock.simulateTransaction.mockResolvedValue(
      simFixture({ minResourceFee: "1000", instructions: 1000 })
    );
    sorobanServerMock.getTransaction.mockResolvedValue({
      status: "SUCCESS",
      returnValue: StellarSdk.xdr.ScVal.scvVoid(),
      feeCharged: "1400",
      refund: "50",
    });
    const client = createKitewellClient({
      contractId: CONTRACT_ID,
      server: sorobanServerMock,
      networkPassphrase: PASSPHRASE,
    });
    let signed = null;
    const result = await client.register(USER, "alice", async (xdr) => {
      signed = StellarSdk.TransactionBuilder.fromXDR(xdr, PASSPHRASE);
      return signed;
    });

    expect(result).toMatchObject({
      hash: "hash-1",
      confirmed: true,
      chargedFee: "1400",
      refund: "50",
    });
    expect(signed.fee).toBe("1400"); // 300 inclusion + 1000 * 1.1 resource
  });

  it("retries once with a fresh account sequence from getAccount", async () => {
    sorobanServerMock.simulateTransaction.mockResolvedValue(
      simFixture({ minResourceFee: "1000", instructions: 1000 })
    );
    sorobanServerMock.getAccount
      .mockResolvedValueOnce(new StellarSdk.Account(USER, "8"))
      .mockResolvedValueOnce(new StellarSdk.Account(USER, "9"));
    sorobanServerMock.sendTransaction
      .mockResolvedValueOnce({ status: "PENDING", hash: "hash-1" })
      .mockResolvedValueOnce({ status: "PENDING", hash: "hash-2" });
    sorobanServerMock.getTransaction
      .mockResolvedValueOnce({
        status: "FAILED",
        error: "HostError: Error(Budget, Exceeded)",
      })
      .mockResolvedValueOnce({
        status: "SUCCESS",
        feeCharged: "1700",
        refund: "0",
      });
    const client = createKitewellClient({
      contractId: CONTRACT_ID,
      server: sorobanServerMock,
      networkPassphrase: PASSPHRASE,
    });
    const sequences = [];
    const result = await client.register(USER, "alice", async (xdr) => {
      const tx = StellarSdk.TransactionBuilder.fromXDR(xdr, PASSPHRASE);
      sequences.push(tx.sequence);
      return tx;
    });

    expect(result).toMatchObject({
      hash: "hash-2",
      retried: true,
      confirmed: true,
      chargedFee: "1700",
    });
    expect(sequences).toEqual(["9", "10"]);
    expect(sorobanServerMock.getAccount).toHaveBeenCalledTimes(2);
  });
});
