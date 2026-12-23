import { persistentStore } from "./persistentStore.js";

/** `NETWORK:ADDRESS`, the same key shape the submission history uses. */
export const snapshotKey = (networkId, address) => `${networkId}:${address}`;

/** The public part of the balances the account panel shows. */
export function snapshotFromBalances(balances, now = Date.now()) {
  return {
    savedAt: new Date(now).toISOString(),
    balances: (balances ?? [])
      .filter((row) => row && typeof row.balance === "string")
      .map((row) => ({ code: row.code, issuer: row.issuer ?? null, balance: row.balance })),
  };
}

/** Remember the balances just loaded. A failed write only loses the offline copy. */
export function rememberBalances(networkId, address, balances, store = persistentStore, now = Date.now()) {
  if (!address || !networkId) return Promise.resolve();
  return store.saveSnapshot(snapshotKey(networkId, address), snapshotFromBalances(balances, now)).catch(() => {});
}

/**
 * The snapshot to show offline: the connected account's own, or else the most
 * recent one saved for this network. Never one from another network or, when an
 * account is connected, from another address.
 */
export function findSnapshot(networkId, address, store = persistentStore) {
  const prefix = `${networkId}:`;
  const keys = store.keys("accountSnapshot").filter((key) => key.startsWith(prefix));
  const candidates = address ? keys.filter((key) => key === snapshotKey(networkId, address)) : keys;
  const rows = candidates
    .map((key) => ({ key, value: store.snapshot("accountSnapshot", key) }))
    .filter((row) => row.value);
  rows.sort((a, b) => Date.parse(b.value.savedAt) - Date.parse(a.value.savedAt));
  const best = rows[0];
  return best ? { address: best.key.slice(prefix.length), networkId, ...best.value } : null;
}

/** "just now", "5 minutes ago", "3 hours ago", "2 days ago". */
export function formatAge(savedAt, now = Date.now()) {
  const seconds = Math.max(0, Math.round((now - Date.parse(savedAt)) / 1000));
  if (seconds < 60) return "just now";
  const unit = (count, name) => `${count} ${name}${count === 1 ? "" : "s"} ago`;
  if (seconds < 3600) return unit(Math.floor(seconds / 60), "minute");
  if (seconds < 86400) return unit(Math.floor(seconds / 3600), "hour");
  return unit(Math.floor(seconds / 86400), "day");
}
