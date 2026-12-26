# Browser storage

Kitewell opens an IndexedDB database before displaying the wallet. It
imports and validates the six former browser preferences, then removes
their localStorage keys after the IndexedDB transaction commits. If
IndexedDB is blocked, the session uses memory and shows a storage notice.

Use Browser storage in the app to see saved collections, export them as
JSON, preview an import, or clear a collection. Imports and migrations
apply transactionally. Imports that use unsupported versions or contain
sensitive values are rejected. History holds up to 50 successful and 50
failed submissions per network and wallet, with a 30-day retention window.
History stores public transaction hashes and failure codes. Wallet secrets,
auth tokens and transaction envelopes are excluded.

The preference helpers keep their synchronous interface using the
available snapshot. Writes and history updates go through the shared
async store. Browser tabs refresh preferences after another tab commits a
change.

## Address book

The `contacts` collection stores the address book in the browser, keyed
by network (`TESTNET`, `FUTURENET`, or `CUSTOM:<encoded horizonUrl|passphrase>`).
Each contact holds a label, address, kind, base account, optional muxed id,
optional federation resolved account and time, optional default memo and
memo type, optional note, and created/updated times. Contacts never leave
the browser. A network switch shows only the contacts for that network.

The same secret-shaped-text rule as the rest of the store refuses labels,
notes, and memos that look like secrets. Import and export use JSON or CSV
and apply the same row rules; rejected rows are reported with a reason.
Each network holds up to 500 contacts. When an import would pass that cap,
rows that fit are saved and the remaining rows are rejected with a reason.
Contacts on a removed custom network stay under their `CUSTOM:` key, are
hidden from other networks, and appear in the browser storage export so
they can be cleared or restored with the same custom network.
