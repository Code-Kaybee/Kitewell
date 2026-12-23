import { useState } from "react";
import * as StellarSdk from "@stellar/stellar-sdk";
import { getRpcServerFor } from "./networkContext";
import { restoreContractWithFreighter } from "./freighter";
import {
  decodeContractEvent,
  decodeInstanceEntry,
  decodeLedgerEntryData,
  decodeScVal,
  loadContractSpec,
  readKeyValue,
  topicsFromInputs,
} from "./contractInspector";

const EVENT_PAGE_SIZE = 100;
const VALUE_DISPLAY_LIMIT = 2000;

function JsonPreview({ value }) {
  const [copyStatus, setCopyStatus] = useState("");
  const text = JSON.stringify(value, null, 2);
  const truncated = text.length > VALUE_DISPLAY_LIMIT;
  return (
    <div>
      <pre>{truncated ? `${text.slice(0, VALUE_DISPLAY_LIMIT)}…` : text}</pre>
      {truncated && <button className="btn btn--secondary btn--sm" type="button" onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopyStatus("Copied full value.");
        } catch {
          setCopyStatus("Clipboard access is unavailable in this browser.");
        }
      }}>Copy full value</button>}
      {copyStatus && <span className="muted" role="status">{copyStatus}</span>}
    </div>
  );
}

function contractDataKey(contractId, key, durability) {
  return StellarSdk.xdr.LedgerKey.contractData(
    new StellarSdk.xdr.LedgerKeyContractData({
      contract: StellarSdk.Address.fromString(contractId).toScAddress(),
      key,
      durability: durability === "temporary"
        ? StellarSdk.xdr.ContractDataDurability.temporary()
        : StellarSdk.xdr.ContractDataDurability.persistent(),
    })
  );
}

function downloadJson(value, filename) {
  const blob = new Blob([JSON.stringify(value, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

export default function ContractInspector({ initialContractId = "", publicKey, networkContext }) {
  const [contractId, setContractId] = useState(initialContractId);
  const [key, setKey] = useState("");
  const [keyType, setKeyType] = useState("string");
  const [durability, setDurability] = useState("persistent");
  const [entries, setEntries] = useState([]);
  const [instanceEntries, setInstanceEntries] = useState([]);
  const [contractSpec, setContractSpec] = useState(null);
  const [specNotice, setSpecNotice] = useState("");
  const [storageError, setStorageError] = useState("");
  const [storageStatus, setStorageStatus] = useState("");
  const [loadingStorage, setLoadingStorage] = useState(false);
  const [restoreStatus, setRestoreStatus] = useState("");
  const [startLedger, setStartLedger] = useState("");
  const [endLedger, setEndLedger] = useState("");
  const [topicInputs, setTopicInputs] = useState(["", "", "", ""]);
  const [events, setEvents] = useState([]);
  const [eventCursor, setEventCursor] = useState(null);
  const [eventError, setEventError] = useState("");
  const [loadingEvents, setLoadingEvents] = useState(false);

  const validContractId = StellarSdk.StrKey.isValidContract(contractId.trim());

  async function loadStorage() {
    if (!validContractId) {
      setStorageError("Enter a valid Soroban contract id (C…).");
      return;
    }
    setLoadingStorage(true);
    setStorageError("");
    setStorageStatus("");
    setRestoreStatus("");
    try {
      const rpc = getRpcServerFor(networkContext);
      const instanceResponse = await rpc.getLedgerEntries(
        new StellarSdk.Contract(contractId.trim()).getFootprint()
      );
      const instance = instanceResponse.entries?.[0];
      let spec = null;
      if (instance?.val) {
        try {
          spec = await loadContractSpec(rpc, contractId.trim(), networkContext, instance);
          setSpecNotice(spec ? "" : "No Wasm contract spec is available; showing structural decoding.");
        } catch (specError) {
          setSpecNotice(`Contract spec unavailable; showing structural decoding. ${specError.message || ""}`.trim());
        }
      } else {
        setSpecNotice("Contract instance is unavailable; showing structural decoding.");
      }
      setContractSpec(spec);
      setInstanceEntries(instance?.val ? decodeInstanceEntry(instance) : []);
      if (!key.trim()) {
        setEntries([]);
        if (!instance) setStorageStatus("Contract instance is archived or not found on this RPC.");
        return;
      }

      const ledgerKey = contractDataKey(
        contractId.trim(),
        readKeyValue(key.trim(), keyType),
        durability
      );
      const response = await rpc.getLedgerEntries(ledgerKey);
      const foundEntries = (response.entries || []).map((entry) => {
        const data = decodeLedgerEntryData(entry.val);
        return {
          key: { type: keyType, value: key.trim() },
          value: decodeScVal(data.contractData().val()),
          durability,
          liveUntilLedgerSeq: entry.liveUntilLedgerSeq ?? null,
        };
      });
      setEntries(foundEntries);
      if (!foundEntries.length) {
        setStorageStatus("No live entry was returned for this key; it may be archived or absent.");
      }
    } catch (error) {
      setStorageError(error.message || "Could not read contract storage.");
    } finally {
      setLoadingStorage(false);
    }
  }

  async function restoreInstance() {
    if (!publicKey) {
      setRestoreStatus("Connect a wallet to restore this contract instance.");
      return;
    }
    try {
      const result = await restoreContractWithFreighter(publicKey, contractId.trim());
      setRestoreStatus(`Instance restored. Transaction: ${result.hash}`);
      await loadStorage();
    } catch (error) {
      setRestoreStatus(error.message || "Could not restore the contract instance.");
    }
  }

  async function loadEvents(cursor = null) {
    if (!validContractId) {
      setEventError("Enter a valid Soroban contract id (C…).");
      return;
    }
    setLoadingEvents(true);
    setEventError("");
    try {
      const topics = topicsFromInputs(topicInputs);
      const start = startLedger.trim() ? Number(startLedger) : undefined;
      const end = endLedger.trim() ? Number(endLedger) : undefined;
      if (start !== undefined && (!Number.isSafeInteger(start) || start < 1)) {
        throw new Error("Start ledger must be a positive ledger number.");
      }
      if (end !== undefined && (!Number.isSafeInteger(end) || end < 1)) {
        throw new Error("End ledger must be a positive ledger number.");
      }
      if (start !== undefined && end !== undefined && start > end) {
        throw new Error("Start ledger must not be after end ledger.");
      }
      if (end !== undefined && start === undefined && !cursor) {
        throw new Error("Set a start ledger when searching to a specific end ledger.");
      }
      const rpc = getRpcServerFor(networkContext);
      let spec = contractSpec;
      if (!spec) {
        try {
          spec = await loadContractSpec(rpc, contractId.trim(), networkContext);
          setContractSpec(spec);
          setSpecNotice(spec ? "" : "No Wasm contract spec is available; showing structural decoding.");
        } catch (specError) {
          setSpecNotice(`Contract spec unavailable; showing structural decoding. ${specError.message || ""}`.trim());
        }
      }
      const latest = start === undefined && !cursor
        ? (await rpc.getLatestLedger()).sequence
        : undefined;
      const response = await rpc.getEvents({
        // The RPC refuses a cursor sent together with a ledger range.
        ...(cursor
          ? { cursor }
          : {
              startLedger: start ?? latest,
              ...(end !== undefined ? { endLedger: end } : {}),
            }),
        limit: EVENT_PAGE_SIZE,
        filters: [{
          type: "contract",
          contractIds: [contractId.trim()],
          ...(topics.length ? { topics } : {}),
        }],
      });
      const page = (response.events || []).map((event, index) => decodeContractEvent(event, index, spec));
      setEvents((current) => cursor
        ? [...current, ...page.filter((event) => !current.some((item) => item.id === event.id))]
        : page);
      setEventCursor(response.cursor ?? null);
    } catch (error) {
      setEventError(error.message || "Could not read contract events.");
    } finally {
      setLoadingEvents(false);
    }
  }

  return (
    <section className="section" aria-labelledby="contract-inspector-title">
      <h1 id="contract-inspector-title">Contract storage and events</h1>
      <label className="label" htmlFor="inspect-contract-id">Contract id</label>
      <input id="inspect-contract-id" className="input" value={contractId} onChange={(event) => setContractId(event.target.value)} />

      <div className="subhead">Stored data</div>
      <p className="muted">Instance storage is shown when present. Enter a key to inspect persistent or temporary contract data. Values include a decoded structural view and raw ScVal XDR.</p>
      <div className="form">
        <label className="label" htmlFor="inspect-key">Storage key</label>
        <input id="inspect-key" className="input" value={key} onChange={(event) => setKey(event.target.value)} />
        <div className="section__row">
          <label className="label">Key type
            <select className="input" value={keyType} onChange={(event) => setKeyType(event.target.value)}>
              <option value="string">String</option>
              <option value="symbol">Symbol</option>
              <option value="u32">u32</option>
              <option value="i32">i32</option>
              <option value="u64">u64</option>
              <option value="i64">i64</option>
              <option value="bytes">Bytes (hex)</option>
              <option value="xdr">Raw ScVal XDR (base64)</option>
            </select>
          </label>
          <label className="label">Durability
            <select className="input" value={durability} onChange={(event) => setDurability(event.target.value)}>
              <option value="persistent">Persistent</option>
              <option value="temporary">Temporary</option>
            </select>
          </label>
        </div>
        <button className="btn btn--secondary" type="button" onClick={() => void loadStorage()} disabled={loadingStorage || !validContractId}>
          {loadingStorage ? "Reading…" : "Read storage"}
        </button>
      </div>
      {storageError && <p className="info-box info-box--warning" role="alert">{storageError}</p>}
      {storageStatus && <p className="muted" role="status">{storageStatus}</p>}
      {specNotice && <p className="muted" role="status">{specNotice}</p>}
      {instanceEntries.length > 0 && <div>
        <h2 className="subhead">Instance storage</h2>
        <ul className="balance-list">{instanceEntries.map((entry, index) => (
          <li className="balance-row" key={`instance-${index}`}>
            <JsonPreview value={entry.key} />
            <JsonPreview value={entry.value} />
            <span className="muted">instance · expires at ledger {entry.liveUntilLedgerSeq ?? "unknown"}</span>
          </li>
        ))}</ul>
      </div>}
      {entries.map((entry, index) => (
        <div className="info-box" key={`data-${index}`}>
          <span className="eyebrow">{entry.durability} entry</span>
          <JsonPreview value={entry} />
        </div>
      ))}
      {!instanceEntries.length && storageStatus && /archived or not found/i.test(storageStatus) && (
        <button className="btn btn--secondary" type="button" onClick={() => void restoreInstance()} disabled={!publicKey}>Restore contract instance</button>
      )}
      {restoreStatus && <p className="muted" role="status">{restoreStatus}</p>}
      <button className="btn btn--secondary" type="button" onClick={() => downloadJson({ contractId, instanceEntries, entries }, "contract-storage.json")} disabled={!instanceEntries.length && !entries.length}>Export storage JSON</button>

      <div className="subhead">Contract events</div>
      <p className="muted">The Soroban RPC provider controls its event-retention window; older ranges may be rejected by the RPC. Each request fetches at most {EVENT_PAGE_SIZE} events and continues with the RPC cursor.</p>
      <div className="form">
        <div className="section__row">
          <label className="label" htmlFor="event-start-ledger">Start ledger
            <input id="event-start-ledger" className="input" type="number" min="1" value={startLedger} onChange={(event) => setStartLedger(event.target.value)} />
          </label>
          <label className="label" htmlFor="event-end-ledger">End ledger
            <input id="event-end-ledger" className="input" type="number" min="1" value={endLedger} onChange={(event) => setEndLedger(event.target.value)} />
          </label>
        </div>
        <div className="subhead">Topic filters (up to 4 positions; comma-separated symbol alternatives, * wildcard; use xdr:&lt;base64&gt; for other ScVal types)</div>
        {topicInputs.map((value, index) => (
          <label className="label" key={`topic-${index}`} htmlFor={`event-topic-${index}`}>
            Topic {index + 1}
            <input id={`event-topic-${index}`} className="input" value={value} onChange={(event) => setTopicInputs((current) => current.map((item, topicIndex) => topicIndex === index ? event.target.value : item))} />
          </label>
        ))}
        <div className="section__row">
          <button className="btn btn--secondary" type="button" onClick={() => void loadEvents()} disabled={loadingEvents || !validContractId}>{loadingEvents ? "Reading…" : "Search events"}</button>
          <button className="btn btn--secondary" type="button" onClick={() => void loadEvents(eventCursor)} disabled={loadingEvents || !eventCursor}>{loadingEvents ? "Reading…" : "Next page"}</button>
          <button className="btn btn--secondary" type="button" onClick={() => downloadJson({ contractId, events }, "contract-events.json")} disabled={!events.length}>Export events JSON</button>
        </div>
      </div>
      {eventError && <p className="info-box info-box--warning" role="alert">{eventError}</p>}
      {events.length ? <ul className="balance-list">{events.map((event) => (
        <li className="balance-row" key={event.id}>
          <strong>Ledger {event.ledger ?? "—"}</strong>
          <JsonPreview value={event.specDecoded ?? { topics: event.topics, value: event.value }} />
          {event.specDecodeError && <span className="muted">Spec decode failed; showing structural values: {event.specDecodeError}</span>}
          {event.transactionHash && <code>{event.transactionHash}</code>}
        </li>
      ))}</ul> : <p className="muted">No matching contract events.</p>}
    </section>
  );
}
