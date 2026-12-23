import { persistentStore } from "./persistentStore.js";

/**
 * Contracts deployed from the Lab, kept in this browser. Every entry carries
 * the passphrase of the network it was deployed on, so an id can never be used
 * on another network even when two networks share a name or a URL.
 */
const COLLECTION = "contracts";

const forNetwork = (entries, passphrase) =>
  entries.filter((entry) => entry.passphrase === passphrase);

/** Every stored entry, from what is already loaded. */
export function allLocalContracts(store = persistentStore) {
  return store.snapshot(COLLECTION) ?? [];
}

/** Entries for one network, oldest first, from what is already loaded. */
export function localContracts(passphrase, store = persistentStore) {
  return forNetwork(allLocalContracts(store), passphrase);
}

/** Like `localContracts`, but waits for browser storage to open. */
export async function readLocalContracts(passphrase, store = persistentStore) {
  return forNetwork((await store.read(COLLECTION)) ?? [], passphrase);
}

/** Remember a deployed contract with its deploy transaction. */
export function saveLocalContract({ passphrase, contractId, hash, ledger }, store = persistentStore) {
  return store.append(COLLECTION, "", { passphrase, contractId, hash, ledger: ledger ?? null });
}

/** Forget one contract on one network. The contract itself is not touched. */
export function removeLocalContract(passphrase, contractId, store = persistentStore) {
  const rest = allLocalContracts(store).filter(
    (entry) => entry.passphrase !== passphrase || entry.contractId !== contractId,
  );
  store.writeSetting(COLLECTION, rest.length ? rest : undefined);
}

/**
 * The contract the Lab uses: the newest one deployed from this browser, or the
 * backend's when there is none. Removing the local entry returns to the backend's.
 *
 * @returns {{ id: string|null, source: "local"|"backend"|null }}
 */
export function activeContract(local, backendId) {
  const newest = local.at(-1);
  if (newest) return { id: newest.contractId, source: "local" };
  return backendId ? { id: backendId, source: "backend" } : { id: null, source: null };
}
