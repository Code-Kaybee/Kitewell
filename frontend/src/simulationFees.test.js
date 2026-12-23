import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Fee-split tests use a fixture simulation, and the register-simulation test
 * mocks the Soroban RPC server plus Freighter so nothing touches the network.
 */

const { sorobanServerMock, signTransactionMock } = vi.hoisted(() => ({
  sorobanServerMock: {
    simulateTransaction: vi.fn(),
    getAccount: vi.fn(),
    prepareTransaction: vi.fn(),
    sendTransaction: vi.fn(),
    getTransaction: vi.fn(),
  },
  signTransactionMock: vi.fn(),
}));

const freighterApi = {
  isConnected: vi.fn(),
  setAllowed: vi.fn(),
  getAddress: vi.fn(),
  getNetwork: vi.fn().mockResolvedValue({}),
  getNetworkDetails: vi.fn().mockResolvedValue({
    network: "TESTNET",
    networkPassphrase: "Test SDF Network ; September 2015",
  }),
  signTransaction: signTransactionMock,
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
  formatSimulationFee,
  isSimulationReady,
  parseSimulationAuthorizationAddresses,
  parseSimulationFees,
} = await import(
  "./simulationFees"
);
const {
  registerBuilderWithFreighter,
  simulateRegisterBuilder,
} = await import("./freighter");

const CONTRACT_ID =
  "CCWLNS5HECRJ2GM3Q6JZZDV334ZXYO6EKZLFPLQRXO6SUDAKMS4U3E3X";
const USER = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const OTHER_USER =
  "GDQNY3PBOJOKYZSRMK2S7LHHGWZIUISD4QORETLMXEWXBI7KFZZMKTL3";

/** One address-credential authorization entry, as simulation returns it. */
function addressAuthEntry(address) {
  return new StellarSdk.xdr.SorobanAuthorizationEntry({
    credentials: StellarSdk.xdr.SorobanCredentials.sorobanCredentialsAddress(
      new StellarSdk.xdr.SorobanAddressCredentials({
        address: StellarSdk.Address.fromString(address).toScAddress(),
        nonce: new StellarSdk.xdr.Int64(0),
        signatureExpirationLedger: 0,
        signature: StellarSdk.xdr.ScVal.scvVoid(),
      })
    ),
    rootInvocation: new StellarSdk.xdr.SorobanAuthorizedInvocation({
      function:
        StellarSdk.xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new StellarSdk.xdr.InvokeContractArgs({
            contractAddress: StellarSdk.Address.fromString(
              CONTRACT_ID
            ).toScAddress(),
            functionName: "register",
            args: [],
          })
        ),
      subInvocations: [],
    }),
  });
}

/** The source account signs implicitly, so it adds no address entry. */
function sourceAccountAuthEntry() {
  return new StellarSdk.xdr.SorobanAuthorizationEntry({
    credentials:
      StellarSdk.xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: addressAuthEntry(USER).rootInvocation(),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("parseSimulationFees", () => {
  it("shows the inclusion fee and the resource fee separately", () => {
    const fees = parseSimulationFees({ minResourceFee: "4321" }, "100");

    expect(fees).toEqual({
      error: null,
      inclusionFee: "100",
      resourceFee: "4321",
      totalFee: "4421",
    });
  });

  it("prefers a fee reported by the simulation", () => {
    const fees = parseSimulationFees(
      { minResourceFee: "500", inclusionFee: "150" },
      "100"
    );

    expect(fees.inclusionFee).toBe("150");
    expect(fees.totalFee).toBe("650");
  });

  it("marks a missing fee unavailable instead of zero", () => {
    const fees = parseSimulationFees({ minResourceFee: "500" });

    expect(fees.resourceFee).toBe("500");
    expect(fees.inclusionFee).toBeNull();
    expect(fees.totalFee).toBeNull();
    expect(formatSimulationFee(fees.inclusionFee)).toBe("unavailable");
  });

  it("shows neither fee when the simulation failed", () => {
    const fees = parseSimulationFees(
      { error: "host invocation failed" },
      "100"
    );

    expect(fees).toEqual({
      error: "host invocation failed",
      inclusionFee: null,
      resourceFee: null,
      totalFee: null,
    });
    expect(formatSimulationFee(fees.resourceFee)).toBe("unavailable");
  });

  it("only enables signing after a successful simulation for current inputs", () => {
    const formKey = JSON.stringify(["wallet", "network", "contract", "name"]);

    expect(
      isSimulationReady(
        { error: "Contract error" },
        formKey,
        formKey
      )
    ).toBe(false);
    expect(isSimulationReady(null, formKey, formKey)).toBe(false);
    expect(isSimulationReady({ error: null }, formKey, formKey)).toBe(true);
    expect(isSimulationReady({ error: null }, "old-inputs", formKey)).toBe(
      false
    );
  });
});

describe("parseSimulationAuthorizationAddresses", () => {
  it("lists both addresses a simulation added", () => {
    const addresses = parseSimulationAuthorizationAddresses([
      addressAuthEntry(USER),
      addressAuthEntry(OTHER_USER),
    ]);

    expect(addresses).toEqual([USER, OTHER_USER]);
  });

  it("reports no extra signer for source-account and empty entries", () => {
    expect(
      parseSimulationAuthorizationAddresses([sourceAccountAuthEntry()])
    ).toEqual([]);
    expect(parseSimulationAuthorizationAddresses([])).toEqual([]);
    expect(parseSimulationAuthorizationAddresses(undefined)).toEqual([]);
  });
});

describe("simulateRegisterBuilder", () => {
  it("returns both fees from a fixture simulation and does not sign", async () => {
    sorobanServerMock.getAccount.mockResolvedValue(
      new StellarSdk.Account(USER, "7")
    );
    sorobanServerMock.simulateTransaction.mockResolvedValue({
      error: null,
      minResourceFee: "4321",
      result: {
        auth: [],
        retval: StellarSdk.nativeToScVal("registered", { type: "string" }),
      },
    });

    const fees = await simulateRegisterBuilder(USER, CONTRACT_ID, "alice");

    expect(fees).toEqual({
      error: null,
      decoded: null,
      diagnostics: [],
      inclusionFee: "100",
      resourceFee: "4321",
      totalFee: "4421",
      returnValue: "registered",
      authAddresses: [],
    });
    expect(sorobanServerMock.simulateTransaction).toHaveBeenCalledTimes(1);
    // Simulation is read-only: no Freighter prompt, no submission.
    expect(signTransactionMock).not.toHaveBeenCalled();
    expect(sorobanServerMock.sendTransaction).not.toHaveBeenCalled();
  });

  it("maps a Blocked register simulation before Freighter opens", async () => {
    sorobanServerMock.getAccount.mockResolvedValue(
      new StellarSdk.Account(USER, "7")
    );
    sorobanServerMock.simulateTransaction.mockResolvedValue({
      error: "HostError: Error(Contract, #10)",
    });

    await expect(
      simulateRegisterBuilder(USER, CONTRACT_ID, "alice")
    ).resolves.toMatchObject({
      error:
        "This address was removed by a moderator and cannot register until the block is lifted.",
      returnValue: null,
    });
    expect(signTransactionMock).not.toHaveBeenCalled();
  });

  it("returns a contract simulation error for an empty name", async () => {
    sorobanServerMock.getAccount.mockResolvedValue(
      new StellarSdk.Account(USER, "7")
    );
    sorobanServerMock.simulateTransaction.mockResolvedValue({
      error: "Contract error: name cannot be empty",
    });

    await expect(
      simulateRegisterBuilder(USER, CONTRACT_ID, " ")
    ).resolves.toMatchObject({
      error: "Contract error: name cannot be empty",
      returnValue: null,
    });
    expect(sorobanServerMock.simulateTransaction).toHaveBeenCalledTimes(1);
    expect(signTransactionMock).not.toHaveBeenCalled();
  });

  it("does not mark a response without a result as signable", async () => {
    sorobanServerMock.getAccount.mockResolvedValue(
      new StellarSdk.Account(USER, "7")
    );
    sorobanServerMock.simulateTransaction.mockResolvedValue({});

    await expect(
      simulateRegisterBuilder(USER, CONTRACT_ID, "alice")
    ).resolves.toMatchObject({
      error: "Simulation returned no result.",
      returnValue: null,
    });
  });

  it("reports the authorization entries so the panel can list them", async () => {
    sorobanServerMock.getAccount.mockResolvedValue(
      new StellarSdk.Account(USER, "7")
    );
    sorobanServerMock.simulateTransaction.mockResolvedValue({
      error: null,
      minResourceFee: "4321",
      result: {
        auth: [addressAuthEntry(USER), addressAuthEntry(OTHER_USER)],
        retval: StellarSdk.nativeToScVal("registered", { type: "string" }),
      },
    });

    const fees = await simulateRegisterBuilder(USER, CONTRACT_ID, "alice");

    expect(fees.authAddresses).toEqual([USER, OTHER_USER]);
    expect(signTransactionMock).not.toHaveBeenCalled();
    expect(sorobanServerMock.sendTransaction).not.toHaveBeenCalled();
  });

  it("keeps submit disabled after an error and enables it after a success", async () => {
    sorobanServerMock.getAccount.mockResolvedValue(
      new StellarSdk.Account(USER, "7")
    );
    const formKey = JSON.stringify([USER, "testnet", CONTRACT_ID, "alice"]);

    sorobanServerMock.simulateTransaction.mockResolvedValueOnce({
      error: "Contract error: name cannot be empty",
    });
    const failed = await simulateRegisterBuilder(USER, CONTRACT_ID, "alice");
    expect(isSimulationReady(failed, formKey, formKey)).toBe(false);

    sorobanServerMock.simulateTransaction.mockResolvedValueOnce({
      error: null,
      minResourceFee: "4321",
      result: {
        auth: [],
        retval: StellarSdk.nativeToScVal("registered", { type: "string" }),
      },
    });
    const succeeded = await simulateRegisterBuilder(USER, CONTRACT_ID, "alice");
    expect(isSimulationReady(succeeded, formKey, formKey)).toBe(true);

    // Editing the name changes the form key, so the old success no longer counts.
    expect(
      isSimulationReady(
        succeeded,
        formKey,
        JSON.stringify([USER, "testnet", CONTRACT_ID, "alice2"])
      )
    ).toBe(false);
  });

  it("does not ask Freighter to sign when transaction preparation fails", async () => {
    sorobanServerMock.getAccount.mockResolvedValue(
      new StellarSdk.Account(USER, "7")
    );
    sorobanServerMock.prepareTransaction.mockRejectedValue(
      new Error("Contract simulation failed")
    );

    await expect(
      registerBuilderWithFreighter(USER, CONTRACT_ID, "alice")
    ).rejects.toThrow("Contract simulation failed");
    expect(signTransactionMock).not.toHaveBeenCalled();
  });
});
