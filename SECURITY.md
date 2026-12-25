# Security Policy

This document outlines the security architecture, signing expectations, and vulnerability reporting procedures for the Kitewell project.

---

## 1. Core Security Architecture & Key Management

Kitewell adheres to a non-custodial, client-side cryptographic architecture designed to prevent key exposure:

- **Freighter-Only Client-Side Signing:** All cryptographic transaction signing and credential authorization must occur strictly client-side via the [Freighter](https://www.freighter.app/) browser extension or compatible SEP-0007 / wallet providers.
- **Fee sponsor exception:** When explicitly enabled, the backend loads one funded sponsor signing seed from deployment configuration. It signs only the outer fee-bump envelope after checking the wallet-signed inner transaction, a wallet-signed session challenge, limits, quotas and live balance. The backend never asks for or signs with a user's seed. Keep the sponsor seed in a deployment secret manager, restrict service access, and rotate it if exposed. Logs and the SQLite decision ledger contain public account ids and transaction hashes, never signing material.
- **Principle of Least Privilege:** Public keys (`G...`) are treated purely as public identifiers for querying on-chain state and account balances.

The sponsor pays transaction fees only. It does not sponsor reserves or create accounts. Its configured network and Horizon root passphrase must match before startup; low balance blocks sponsorship. Quota reservations use SQLite transactions and are reconciled against Horizon after envelope expiry. Do not share one database file over a network filesystem; use one local durable volume for every process serving the sponsor route.
### Wallet adapters

All wallet access goes through one signer adapter boundary (`frontend/src/walletAdapter.js`).

- **What ships:** production builds ship only the **Freighter adapter** (`frontend/src/freighterAdapter.js`), the single module that imports `@stellar/freighter-api`. Keys stay in Freighter.
- **Checked signatures:** every envelope a wallet returns is checked before use. It must be the same transaction (hash) that was sent, carry a valid signature by the expected address, and come from a wallet on the expected network. A switched account, a changed transaction or a wrong network is refused before submission.
- **Development adapter:** `frontend/src/memoryWalletAdapter.js` signs with in-memory keypairs. It exists for automated tests and local development against Testnet only.
  - It throws if constructed in a production build.
  - The app installs it only when a Vite development server runs with `VITE_KITEWELL_DEV_WALLET=memory`. That branch is compiled out of production builds.
  - It uses a random keypair unless `VITE_KITEWELL_DEV_WALLET_SECRET` holds a throwaway Testnet secret.
  - Never put a real or funded secret in that variable, never commit it, and never use the development adapter with real funds. Kitewell does not store secret keys for users.

---

## 2. Network & Environment Isolation

- **Testnet-Only by Default:** The default configuration for all contracts, indexers, and frontend applications is strictly locked to **Stellar Testnet** (`Test SDF Network ; September 2015`).
- **Mainnet Protection:** The network selector offers Testnet and Futurenet only. Testnet is the default. Transactions are signed with the selected network's passphrase. The selector rejects any other network id, including public mainnet. Do not deploy or run production funds against un-audited experimental smart contract endpoints.

## 3. Dependency and Workflow Supply Chain

- CI and deployment workflows pin third-party actions to full commit SHAs. Keep
  the release tag as a comment beside each pin and verify the SHA from the
  action repository before changing it.
- `rust-toolchain.toml` is the single Rust toolchain pin used locally and by
  CI. Update it deliberately with contract dependency changes.
- Dependabot opens grouped weekly updates for npm, Cargo, and GitHub Actions.
  The scheduled dependency-security workflow checks npm production advisories,
  RustSec advisories, and the repository's npm/Cargo license policies.
- Temporary advisory exceptions belong in
  [`security/advisory-allowlist.json`](security/advisory-allowlist.json). Each
  entry must name the ecosystem, advisory, package, expiry date, and reason.
  Expired and unused entries fail CI; remove an entry when its fix lands.
- `scripts/check-pr-artifacts.sh` checks workflow download commands. Any new
  `curl`, `wget`, or `gh release download` command must verify a checksum in
  the same workflow step.

---

## 4. Reporting a Vulnerability

We take the security of our platform and user assets seriously. If you discover a security vulnerability, please report it responsibly:

### How to Report
- Please do **not** open public GitHub issues for security vulnerabilities or exploit demonstrations.
- Email your findings directly to the repository maintainers or security team with a detailed description and steps to reproduce.

### What to Include in Your Report
1. **Description:** Clear summary of the issue, attack scenario, and potential blast radius.
2. **Affected Components:** Specific files, routes, or contract functions impacted.
3. **Proof of Concept (PoC):** Non-destructive reproduction steps or script on Testnet.
4. **Remediation:** Any suggested architectural or code-level mitigations.

### Response Timelines
- **Acknowledgment:** Within 48 hours of initial receipt.
- **Triage & Patching:** High/critical issues are triaged immediately and patched in a hotfix branch prior to public release.

---
*Last Updated: September 2026*
