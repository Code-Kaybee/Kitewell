# Liquidity Pool Quotes

The Liquidity tab can discover a constant-product pool from a pair of selected assets, display a quote from current reserves, and derive conservative slippage bounds. Deposits show the expected asset amounts, pool shares, and ownership percentage; withdrawals show the two expected return amounts. Empty pools use the user's initial asset ratio.

Quote arithmetic uses integer stroops and mirrors Stellar's proportional-deposit rounding. The handler reloads reserves before submission and asks for confirmation when they differ from the displayed quote. If the pool-share trustline is missing, it can be created in the same transaction as the deposit after balance and reserve checks. Withdrawal checks cover share balance and resulting trustline limits.

## Utilities

- `frontend/src/poolQuote.js` exports pool-ID derivation, deposit/withdrawal quote helpers, and slippage-bound helpers.
- `frontend/src/poolQuote.test.js` covers deterministic pool IDs, protocol rounding, tolerance bounds, and empty-pool quotes.
- `frontend/src/App.jsx` validates balances, trustline limits, and native reserve requirements before signing.

Run the frontend tests with `npm test -w frontend`.
