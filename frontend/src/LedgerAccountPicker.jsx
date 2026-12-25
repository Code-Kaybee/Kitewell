import { useState } from "react";

const FIRST = [0, 1, 2, 3, 4];

const nativeBalance = (balances) => balances?.find((item) => item.isNative)?.balance ?? null;

/** List the device's first accounts with their balances and let one be chosen. */
export default function LedgerAccountPicker({ discover, loadBalances, onChoose, onCancel, busy = false }) {
  const [accounts, setAccounts] = useState([]);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState(null);
  const [custom, setCustom] = useState("");
  const customIndex = /^\d{1,10}$/.test(custom.trim()) ? Number(custom.trim()) : null;

  const read = async () => {
    setReading(true);
    setError(null);
    try {
      const found = await discover(FIRST);
      setAccounts(found.map((account) => ({ ...account, balance: "Loading balance…" })));
      // The device is done; an account can be chosen while balances load.
      setReading(false);
      const balances = await Promise.all(found.map(({ address }) =>
        loadBalances(address).then(
          (list) => `${nativeBalance(list) ?? "0"} XLM`,
          (cause) => (cause?.response?.status === 404 ? "Not funded" : "Balance unavailable"),
        )));
      setAccounts(found.map((account, index) => ({ ...account, balance: balances[index] })));
    } catch (cause) {
      setAccounts([]);
      setError(cause.message);
    } finally {
      setReading(false);
    }
  };

  return (
    <div className="info-box" role="group" aria-label="Choose a Ledger account">
      <span className="eyebrow">Ledger</span>
      <p className="muted">Plug in the Ledger, unlock it and open the Stellar app.</p>
      <div className="section__row">
        <button className="btn btn--primary btn--sm" type="button" onClick={read} disabled={reading || busy}>
          {reading ? "Reading…" : "Read accounts"}
        </button>
        <button className="btn btn--secondary btn--sm" type="button" onClick={onCancel}>Cancel</button>
      </div>
      {error && <p className="muted" role="alert">{error}</p>}
      {accounts.length > 0 && (
        <ul style={{ listStyle: "none", padding: 0 }}>
          {accounts.map(({ index, address, balance }) => (
            <li key={index} className="section__row">
              <code style={{ wordBreak: "break-all" }}>{address}</code>
              <span className="muted">44&apos;/148&apos;/{index}&apos; · {balance}</span>
              <button className="btn btn--secondary btn--sm" type="button" disabled={busy} onClick={() => onChoose(index)}>
                Use account {index}
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="section__row">
        <label>
          Other account index
          <input inputMode="numeric" value={custom} onChange={(event) => setCustom(event.target.value)} />
        </label>
        <button className="btn btn--secondary btn--sm" type="button" disabled={customIndex === null || busy || reading} onClick={() => onChoose(customIndex)}>
          Use this index
        </button>
      </div>
    </div>
  );
}
