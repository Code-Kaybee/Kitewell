import { useCallback, useEffect, useMemo, useState } from "react";
import * as StellarSdk from "@stellar/stellar-sdk";
import { fetchAccountsViaApi, fetchAccountsViaHorizon } from "./api";
import { capabilities } from "./capabilities";
import { persistentStore } from "./persistentStore";

const REFRESH_INTERVAL_MS = 30_000;

function toUnits(amount) {
  const match = /^(\d+)(?:\.(\d{0,7}))?$/.exec(String(amount ?? ""));
  if (!match) return 0n;
  return BigInt(match[1]) * 10_000_000n + BigInt((match[2] || "").padEnd(7, "0"));
}

function fromUnits(units) {
  const whole = units / 10_000_000n;
  const fractional = (units % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return fractional ? `${whole}.${fractional}` : String(whole);
}

export default function AccountPortfolio({ networkId, network }) {
  const [accounts, setAccounts] = useState([]);
  const [label, setLabel] = useState("");
  const [address, setAddress] = useState("");
  const [labelEdits, setLabelEdits] = useState({});
  const [results, setResults] = useState([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const storageNetwork = networkId === "CUSTOM"
    ? `CUSTOM:${encodeURIComponent(`${network?.horizonUrl || ""}|${network?.passphrase || ""}`)}`
    : networkId;

  useEffect(() => {
    let active = true;
    const readList = () => {
      persistentStore.read("watchlist", storageNetwork).then((list) => {
        if (active) {
          setAccounts(list || []);
          setLabelEdits(Object.fromEntries((list || []).map((entry) => [entry.address, entry.label])));
        }
      }).catch((readError) => {
        if (active) setError(readError.message || "Could not read the saved watch list.");
      });
    };
    readList();
    const unsubscribe = persistentStore.subscribe(readList);
    return () => { active = false; unsubscribe(); };
  }, [storageNetwork]);

  const persist = useCallback(async (next) => {
    await persistentStore.writeWatchlist(storageNetwork, next);
    setAccounts(next);
  }, [storageNetwork]);

  const refresh = useCallback(async (signal) => {
    if (!accounts.length || document.visibilityState !== "visible") return;
    setLoading(true);
    setError("");
    try {
      const addresses = accounts.map((item) => item.address);
      let next;
      if (capabilities.can("account", { networkId })) {
        try {
          next = await fetchAccountsViaApi(addresses, networkId, { signal });
        } catch (readError) {
          if (readError?.name === "AbortError") throw readError;
          capabilities.recordFailure(readError);
          next = await fetchAccountsViaHorizon(addresses, network?.horizonUrl, { signal });
        }
      } else {
        next = await fetchAccountsViaHorizon(addresses, network?.horizonUrl, { signal });
      }
      setResults(next);
    } catch (refreshError) {
      if (refreshError.name !== "AbortError") {
        setError(refreshError.message || "Could not refresh watched accounts.");
      }
    } finally {
      setLoading(false);
    }
  }, [accounts, networkId, network?.horizonUrl]);

  useEffect(() => {
    const controller = new AbortController();
    const poll = () => {
      if (document.visibilityState === "visible") void refresh(controller.signal);
    };
    const interval = window.setInterval(poll, REFRESH_INTERVAL_MS);
    document.addEventListener("visibilitychange", poll);
    return () => {
      controller.abort();
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [refresh]);

  const accountByAddress = useMemo(
    () => new Map(results.map((result) => [result.address, result])),
    [results]
  );
  const totals = useMemo(() => {
    const values = new Map();
    for (const result of results) {
      for (const balance of result.account?.balances || []) {
        const key = balance.key || `${balance.code}:${balance.issuer || ""}`;
        const current = values.get(key) || { ...balance, total: 0n };
        current.total += toUnits(balance.balance);
        values.set(key, current);
      }
    }
    return [...values.values()].map(({ total, ...balance }) => ({
      ...balance,
      total: fromUnits(total),
    }));
  }, [results]);

  async function addAccount(event) {
    event.preventDefault();
    const nextAddress = address.trim();
    if (!StellarSdk.StrKey.isValidEd25519PublicKey(nextAddress)) {
      setError("Enter a valid Stellar public address (G…).");
      return;
    }
    if (accounts.some((entry) => entry.address === nextAddress)) {
      setError("That address is already on this network's watch list.");
      return;
    }
    try {
      await persist([...accounts, { address: nextAddress, label: label.trim() }]);
      setAddress("");
      setLabel("");
      setError("");
    } catch (saveError) {
      setError(saveError.message || "Could not save this watch list.");
    }
  }

  async function move(index, offset) {
    const target = index + offset;
    if (target < 0 || target >= accounts.length) return;
    const next = [...accounts];
    [next[index], next[target]] = [next[target], next[index]];
    try {
      await persist(next);
    } catch (saveError) {
      setError(saveError.message || "Could not reorder the watch list.");
    }
  }

  async function saveLabel(target) {
    try {
      await persist(accounts.map((entry) => entry.address === target
        ? { ...entry, label: labelEdits[target] ?? entry.label }
        : entry));
    } catch (saveError) {
      setError(saveError.message || "Could not update the account label.");
    }
  }

  async function remove(target) {
    try {
      await persist(accounts.filter((entry) => entry.address !== target));
      setResults((current) => current.filter((entry) => entry.address !== target));
    } catch (saveError) {
      setError(saveError.message || "Could not update the watch list.");
    }
  }

  return (
    <section className="section" aria-labelledby="portfolio-title">
      <h1 id="portfolio-title">Watch-only portfolio</h1>
      <p className="muted">Saved public addresses are local to this network. No signing keys are stored.</p>
      <form className="form" onSubmit={addAccount}>
        <label className="label" htmlFor="watch-address">Public address</label>
        <input id="watch-address" className="input" value={address} onChange={(event) => setAddress(event.target.value)} required />
        <label className="label" htmlFor="watch-label">Label</label>
        <input id="watch-label" className="input" value={label} maxLength={80} onChange={(event) => setLabel(event.target.value)} />
        <button className="btn btn--primary" type="submit" disabled={accounts.length >= 20}>Add account</button>
      </form>
      <div className="section__row">
        <div className="subhead">Watched accounts ({accounts.length}/20)</div>
        <button className="btn btn--secondary" type="button" onClick={() => void refresh()} disabled={loading || !accounts.length}>
          {loading ? "Refreshing…" : "Refresh"}
        </button>
      </div>
      {error && <p className="info-box info-box--warning" role="alert">{error}</p>}
      {accounts.length === 0 ? <p className="muted">No accounts are being watched yet.</p> : (
        <ul className="balance-list">
          {accounts.map((entry, index) => {
            const result = accountByAddress.get(entry.address);
            const account = result?.account;
            const resultError = typeof result?.error === "string"
              ? result.error
              : result?.error?.message;
            const accountMissing = result?.error?.code === "account_not_found" ||
              /not found|merged/i.test(resultError || "");
            return (
              <li className="balance-row" key={entry.address}>
                <div>
                  <label className="label" htmlFor={`watch-label-${index}`}>Label
                    <input id={`watch-label-${index}`} className="input" maxLength={80} value={labelEdits[entry.address] ?? entry.label} onChange={(event) => setLabelEdits((current) => ({ ...current, [entry.address]: event.target.value }))} />
                  </label>
                  <code>{entry.address}</code>
                  {resultError ? <span className="muted">{accountMissing ? "Account does not exist or was merged." : resultError}</span> : account && (
                    <span className="muted">
                      {account.balances?.find((balance) => balance.isNative)?.balance ?? "0"} XLM · {account.balances?.length || 0} assets · {account.subentryCount ?? 0} subentries · {account.signers?.length || 0} signers · ledger {account.lastModifiedLedger ?? "—"}
                    </span>
                  )}
                </div>
                <div className="section__row">
                  <button className="btn btn--secondary btn--sm" type="button" onClick={() => void saveLabel(entry.address)}>Save label</button>
                  <button className="btn btn--secondary btn--sm" type="button" onClick={() => void move(index, -1)} disabled={index === 0}>Move up</button>
                  <button className="btn btn--secondary btn--sm" type="button" onClick={() => void move(index, 1)} disabled={index === accounts.length - 1}>Move down</button>
                  <button className="btn btn--secondary btn--sm" type="button" onClick={() => void remove(entry.address)}>Remove</button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {totals.length > 0 && <>
        <div className="subhead">Combined balances</div>
        <ul className="balance-list">
          {totals.map((balance) => (
            <li className="balance-row" key={balance.key}>
              <span>{balance.isNative ? "XLM" : `${balance.code}:${balance.issuer}`}</span>
              <strong>{balance.total}</strong>
            </li>
          ))}
        </ul>
      </>}
    </section>
  );
}
