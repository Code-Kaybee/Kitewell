import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { sorobanServerMock, signTransactionMock, getNetworkDetailsMock } = vi.hoisted(() => ({
  sorobanServerMock: {
    simulateTransaction: vi.fn(),
    prepareTransaction: vi.fn(),
    sendTransaction: vi.fn(),
    getTransaction: vi.fn(),
    getAccount: vi.fn(),
  },
  signTransactionMock: vi.fn(),
  getNetworkDetailsMock: vi.fn().mockResolvedValue({
    network: "TESTNET",
    networkPassphrase: "Test SDF Network ; September 2015",
  }),
}));

const freighterApi = {
  isConnected: vi.fn(),
  setAllowed: vi.fn(),
  getAddress: vi.fn(),
  getNetworkDetails: getNetworkDetailsMock,
  getNetwork: vi.fn(async () => ({
    network: "TESTNET",
    networkPassphrase: "Test SDF Network ; September 2015",
  })),
  signTransaction: signTransactionMock,
  signAuthEntry: vi.fn(),
};

const { installWalletStub } = await import("./walletTestUtils");
installWalletStub(freighterApi);

vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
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
  deployKitewellContract,
  contractIdFromDeployerAndSalt,
} = await import("./freighter");

// A real keypair, so the wallet stub can sign for it.
const USER = StellarSdk.Keypair.random().publicKey();
const ADMIN = StellarSdk.Keypair.random().publicKey();
const WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const SALT = new Uint8Array(32).fill(7);
const CONTRACT_HASH =
  "CST5BHQPSIWSFMYZUE5RZ7AXZBKTUY76HNISQ7GZYD7U7JKGJBMRQR52";

function assemblePrepared(tx) {
  return StellarSdk.rpc
    .assembleTransaction(tx, {
      _parsed: true,
      transactionData: new StellarSdk.SorobanDataBuilder().setResourceFee("4321"),
      minResourceFee: "123",
      result: {
        auth: [],
        retval: StellarSdk.nativeToScVal(undefined, { type: "void" }),
      },
    })
    .build();
}

function createResultXdr(contractHash = CONTRACT_HASH) {
  const ok = StellarSdk.xdr.OperationResult.opInner(
    StellarSdk.xdr.OperationResultTr.invokeHostFunction(
      StellarSdk.xdr.InvokeHostFunctionResult.invokeHostFunctionSuccess(contractHash)
    )
  );
  return new StellarSdk.xdr.TransactionResult({
    feeCharged: StellarSdk.xdr.Int64.fromString("100"),
    result: StellarSdk.xdr.TransactionResultResult.txSuccess([ok]),
    ext: new StellarSdk.xdr.TransactionResultExt(0),
  });
}

function constructorAdminFromTx(tx) {
  const hostFn = tx.operations[0].func;
  const create = hostFn.createContractV2
    ? hostFn.createContractV2()
    : hostFn.value().createContract?.() ?? hostFn.value();
  const args =
    create.constructorArgs?.() ??
    hostFn.value()?.constructorArgs?.() ??
    [];
  if (!args.length) return null;
  return StellarSdk.scValToNative(args[0]);
}

beforeEach(() => {
  vi.clearAllMocks();
  getNetworkDetailsMock.mockResolvedValue({
    network: "TESTNET",
    networkPassphrase: StellarSdk.Networks.TESTNET,
  });
  sorobanServerMock.getAccount.mockImplementation(async (address) => {
    return new StellarSdk.Account(address, "7");
  });
  sorobanServerMock.prepareTransaction.mockImplementation(async (tx) =>
    assemblePrepared(tx)
  );
  signTransactionMock.mockImplementation(async (xdr) => ({
    error: null,
    signedTxXdr: xdr,
  }));
  sorobanServerMock.sendTransaction.mockResolvedValue({
    status: "PENDING",
    hash: "abc123",
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("deployKitewellContract constructor flow", () => {
  it("issues exactly two signed transactions and passes the constructor admin", async () => {
    const prepared = [];
    sorobanServerMock.prepareTransaction.mockImplementation(async (tx) => {
      prepared.push(tx);
      return assemblePrepared(tx);
    });
    let polls = 0;
    sorobanServerMock.getTransaction.mockImplementation(async () => {
      polls += 1;
      if (polls === 1) return { status: "SUCCESS" };
      return { status: "SUCCESS", resultXdr: createResultXdr() };
    });

    const result = await deployKitewellContract(USER, WASM, {
      salt: SALT,
      admin: ADMIN,
    });

    expect(signTransactionMock).toHaveBeenCalledTimes(2);
    expect(prepared).toHaveLength(2);
    expect(constructorAdminFromTx(prepared[1])).toBe(ADMIN);
    expect(result.contractId).toMatch(/^C/);
    expect(result.admin).toBe(ADMIN);
    expect(result.initHash).toBeUndefined();
  });

  it("derives the contract id from deployer and salt when the create result is unreadable", async () => {
    let polls = 0;
    sorobanServerMock.getTransaction.mockImplementation(async () => {
      polls += 1;
      if (polls === 1) return { status: "SUCCESS" };
      return { status: "SUCCESS", resultXdr: null };
    });

    const result = await deployKitewellContract(USER, WASM, { salt: SALT });
    expect(result.contractId).toBe(
      contractIdFromDeployerAndSalt(USER, SALT, StellarSdk.Networks.TESTNET)
    );
  });

  it("fails a redeploy that reuses the same salt and deployer", async () => {
    let polls = 0;
    sorobanServerMock.getTransaction.mockImplementation(async () => {
      polls += 1;
      if (polls === 1) return { status: "SUCCESS" };
      return { status: "FAILED" };
    });

    await expect(
      deployKitewellContract(USER, WASM, { salt: SALT })
    ).rejects.toThrow(/Contract create failed on-chain/);
  });
});
