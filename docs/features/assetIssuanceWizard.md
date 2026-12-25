# Guided Asset Issuance

The Issuer tab provides a resumable checklist for issuing a Stellar credit asset. It reads issuer flags, the distributor trustline and balance, the issuer's home domain, and account settings from Horizon before presenting transaction steps.

## Workflow

1. Choose an issuer, distributor, asset code, and target supply.
2. Set issuer authorization flags using the issuer account.
3. Create the distributor trustline using the distributor account.
4. Authorize that trustline when authorization is required.
5. Mint the difference between the current distributor balance and the target supply.
6. Optionally set and verify the issuer's home domain and published `stellar.toml`.
7. Optionally lock the issuer master key after the requested steps are complete and the issuer has no subentries.

The controls identify which account must be connected in Freighter. Transaction hashes are retained in the wizard summary and link to the network explorer. A generated TOML fragment includes the code, issuer, display decimals, optional name and description, and fixed or maximum supply metadata. The fragment must be published by the user; Kitewell does not host or publish it.

The same issuer and distributor can be entered, but a separate distributor is recommended to hold and distribute the issued supply. Irreversible flag changes and issuer locking require explicit confirmations.

## Utilities

- `frontend/src/issuanceWizard.js` exports `deriveIssuanceSteps`, `buildStellarTomlFragment`, and `verifyStellarTomlAsset`.
- `frontend/src/issuanceWizard.test.js` covers step derivation, TOML generation, and verification mismatches.

Run the frontend tests with `npm test -w frontend`.
