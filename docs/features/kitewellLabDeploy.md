# Kitewell Lab deploy

`frontend/src/freighter.js` exposes a deploy flow for the existing
`contracts/kitewell` registry when the backend has no contract id for the network.

## Helpers

- `installKitewellContract(publicKey, wasmBytes, options?)` — validates the Wasm
  magic bytes, then submits two Freighter-signed Soroban transactions in order:
  `uploadContractWasm` and `createCustomContract` (deployer = connected account).
  The create operation passes `constructorArgs: [admin]`. `options.admin`
  defaults to the connected account and may be a different address; the named
  admin must authorise the constructor. The new contract id is read from the
  create transaction's host-function result, or derived from deployer and salt
  when that result cannot be read. Returns `{ contractId, hash, ledger, uploadHash,
  confirmed, salt, admin }`. A failed upload or create throws, so no id is
  produced. `options.salt` can pin the 32-byte deploy salt; otherwise a random
  one is used per attempt.
- `initializeKitewellContract(publicKey, contractId)` — legacy `init(admin)` for
  a contract deployed before the constructor. New Lab deployments never call it.
- `deployKitewellContract(publicKey, wasmBytes, options?)` — validates inputs
  and calls install (upload + create with constructor). Returns
  `{ contractId, installHash, installLedger, uploadHash, confirmed, admin }`. There is no
  separate init step, and a failed deploy does not attach a contract id.

The install phase is injectable for tests:
`deployKitewellContract(publicKey, wasmBytes, { install })`.

## UI behavior

The Lab panel shows **Deploy from Wasm** only while the backend reports no
configured id. After a successful deploy:

- the id is displayed and copied to the clipboard when available;
- `frontend/src/contractIdStore.js` stores it with the network passphrase, the
  create transaction hash and its ledger. It survives a reload, is never used
  for another passphrase, and can be removed in the panel;
- it becomes the active id for the whole Lab, before any backend id;
- the panel shows the `KITEWELL_CONTRACT_ID_<NETWORK>=<id>` line to set on the backend and
  explicitly does not write backend environment variables;
- a second deploy first asks for confirmation and keeps earlier ids listed.

When the backend *does* configure a contract id that has no admin (a
pre-constructor deployment that was never initialised), the Lab shows a warning
that anyone can claim it. It does not offer a silent `init`.

Out of scope: pause, unregister, TTL, and deploying any contract other than
`contracts/kitewell`.
