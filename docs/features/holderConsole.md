# Issued-Asset Holder Console

The Issuer tab can load the accounts holding an asset issued by the connected account. Horizon pages are read incrementally with progress reporting and cancellation. The console displays trustline balances, limits, authorization state, liabilities, clawback status, and sponsor where Horizon provides those fields.

Holders can be filtered and sorted, totals can be viewed by authorization state, and the loaded rows can be exported to CSV. Selected rows can be authorized, set to maintain-liabilities-only, or deauthorized in bounded transactions. Clawback accepts a per-holder amount, confirms totals by asset, and rejects amounts that exceed a holder's available balance after selling liabilities. Each submitted batch records per-row success or failure; failed rows can be retried.

Flag changes require the corresponding issuer flags. The UI refreshes issuer settings before a batch, and each holder row links to the holder's account activity in the network explorer.

## Utilities

- `frontend/src/holderConsole.js` contains filtering, sorting, totals, CSV, and clawback amount validation.
- `frontend/src/holderConsole.test.js` covers those pure helpers.
- `frontend/src/stellar.js` implements paged trustline reads.

Run the frontend tests with `npm test -w frontend`.
