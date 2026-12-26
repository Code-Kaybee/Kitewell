import * as StellarSdk from "@stellar/stellar-sdk";

const READ_SOURCE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

/** A read-only Soroban transport. The server is injectable for offline tests. */
export function createSorobanRpcClient({ rpcUrl, passphrase, server } = {}) {
  const rpc = server || new StellarSdk.rpc.Server(rpcUrl);

  async function simulateRead(contractId, method, args = []) {
    const contract = new StellarSdk.Contract(contractId);
    const transaction = new StellarSdk.TransactionBuilder(
      new StellarSdk.Account(READ_SOURCE, "0"),
      { fee: StellarSdk.BASE_FEE, networkPassphrase: passphrase },
    )
      .addOperation(contract.call(method, ...args.map((arg) => {
        if (typeof arg === "number") return StellarSdk.nativeToScVal(arg, { type: "u32" });
        if (StellarSdk.StrKey.isValidEd25519PublicKey(arg) || StellarSdk.StrKey.isValidContract(arg)) {
          return StellarSdk.nativeToScVal(arg, { type: "address" });
        }
        throw new Error("Invalid contract read argument");
      })))
      .setTimeout(30)
      .build();
    const result = await rpc.simulateTransaction(transaction);
    if (result.error) throw Object.assign(new Error(result.error), { simulation: true });
    const value = result.result?.retval;
    const native = value ? StellarSdk.scValToNative(value) : null;
    return { value: Array.isArray(native) && method !== "list_builders"
      ? native[0] ?? null : native, ledger: result.latestLedger ?? null };
  }

  return {
    simulateRead,
    getLedgerEntries: (...keys) => rpc.getLedgerEntries(...keys),
    getLatestLedger: () => rpc.getLatestLedger(),
    getEvents: (request) => rpc.getEvents(request),
    sendTransaction: (transaction) => rpc.sendTransaction(transaction),
    getTransaction: (hash) => rpc.getTransaction(hash),
  };
}

export function contractInstanceKey(contractId) {
  return StellarSdk.xdr.LedgerKey.contractData(
    new StellarSdk.xdr.LedgerKeyContractData({
      contract: StellarSdk.Address.fromString(contractId).toScAddress(),
      key: StellarSdk.xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: StellarSdk.xdr.ContractDataDurability.persistent(),
    }),
  );
}

/** Hex hash of the Wasm an instance entry runs, or `null` when it cannot be read. */
function instanceWasmHash(entry) {
  try {
    const executable = entry.val.contractData().val().instance().executable();
    return Buffer.from(executable.wasmHash()).toString("hex");
  } catch {
    return null;
  }
}

/** The instance's status and installed Wasm hash, from one ledger read. */
export async function readContractInstance(client, contractId) {
  const response = await client.getLedgerEntries(contractInstanceKey(contractId));
  const [entry] = response.entries ?? [];
  if (entry) return { status: "configured", wasmHash: instanceWasmHash(entry) };
  return { status: await missingInstanceStatus(client, contractId), wasmHash: null };
}

/** Only the instance key determines contract status; builder entries may expire separately. */
async function missingInstanceStatus(client, contractId) {
  try {
    await client.simulateRead(contractId, "lab_name");
    return "configured";
  } catch (error) {
    if (!error.simulation) throw error;
    if (/archived|restore/i.test(error.message)) return "archived";
    return "not_found";
  }
}
