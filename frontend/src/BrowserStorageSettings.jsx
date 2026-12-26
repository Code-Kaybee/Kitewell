import { useEffect, useState } from "react";
import { persistentStore } from "./persistentStore";

const titles = {
  network: "Active network", customNetwork: "Custom network", fee: "Transaction fee",
  orderBook: "Order book pair", sendForm: "Last recipient and asset",
  hideZeroAssets: "Balance visibility", wallet: "Last used wallet", submitted: "Successful submissions", failed: "Failed submissions",
  accountSnapshot: "Offline account snapshot",
  contracts: "Contracts deployed from the Lab",
  watchlist: "Watched accounts",
  contacts: "Address book",
};

export default function BrowserStorageSettings() {
  const [rows, setRows] = useState(() => persistentStore.summary());
  const [warning, setWarning] = useState(() => persistentStore.message());
  const [pending, setPending] = useState(null);
  const [notice, setNotice] = useState("");
  const [confirmClear, setConfirmClear] = useState(null);

  useEffect(() => persistentStore.subscribe(() => {
    setRows(persistentStore.summary());
    setWarning(persistentStore.message());
  }), []);

  function download() {
    const blob = new Blob([persistentStore.exportFile()], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "kitewell-browser-storage.json";
    link.click();
    URL.revokeObjectURL(url);
  }

  async function prepareImport(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      if (file.size > 1_000_000) throw new Error("Browser storage file is too large.");
      const text = await file.text();
      const preview = persistentStore.previewImport(text);
      setPending({ text, ...preview });
      setNotice("");
    } catch (error) {
      setPending(null);
      setNotice(error.message);
    }
  }

  return (
    <section className="section" aria-labelledby="browser-storage-title">
      <h1 id="browser-storage-title">Browser storage</h1>
      {warning && <p role="status">{warning}</p>}
      <ul>
        {rows.map(row => <li key={row.id}>
          {titles[row.collection]}{row.key ? ` · ${row.key}` : ""} · {row.bytes} bytes
        </li>)}
      </ul>
      {rows.length === 0 && <p>No saved settings or transaction history.</p>}
      <div className="section__row">
        <button className="btn btn--secondary" onClick={download}>Export JSON</button>
        <label>Import JSON <input type="file" accept="application/json,.json" onChange={prepareImport} /></label>
      </div>
      {pending && <div>
        <p>{pending.rows.length} collections in this file.</p>
        {pending.overlapping.length > 0 && <ul aria-label="Collections to overwrite">
          {pending.rows.filter(row => pending.overlapping.includes(row.id))
            .map(row => <li key={row.id}>{titles[row.collection]}{row.key ? ` · ${row.key}` : ""}</li>)}
        </ul>}
        <button className="btn btn--primary" onClick={async () => {
          try {
            await persistentStore.importFile(pending.text);
            setPending(null);
            setNotice("Browser storage imported.");
          } catch (error) { setNotice(error.message); }
        }}>Confirm import</button>
        <button className="btn btn--secondary" onClick={() => setPending(null)}>Cancel</button>
      </div>}
      {rows.length > 0 && <div className="section__row">
        <label>Clear saved data
          <select value={confirmClear ?? ""} onChange={event => setConfirmClear(event.target.value || null)}>
            <option value="">Choose a collection</option>
            {Array.from(new Set(rows.map(row => row.collection))).map(collection =>
              <option key={collection} value={collection}>{titles[collection]}</option>)}
            <option value="all">All browser data</option>
          </select>
        </label>
        <button className="btn btn--secondary" disabled={!confirmClear} onClick={async () => {
          try {
            await persistentStore.clear(confirmClear === "all" ? undefined : confirmClear);
            setConfirmClear(null);
            setNotice("Selected browser data cleared.");
          } catch (error) { setNotice(error.message); }
        }}>Clear selected data</button>
      </div>}
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}
