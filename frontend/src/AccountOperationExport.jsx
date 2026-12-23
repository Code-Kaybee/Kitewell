import { useEffect, useMemo, useRef, useState } from "react";
import * as StellarSdk from "@stellar/stellar-sdk";
import {
  accountOperationsToCsv,
  accountOperationsToJsonl,
  streamAccountOperationHistory,
} from "./accountOperationHistory";

const OPERATION_GROUPS = Object.freeze({
  Payments: ["payment"],
  "Path payments": ["path_payment_strict_receive", "path_payment_strict_send"],
  Offers: ["manage_sell_offer", "manage_buy_offer", "create_passive_sell_offer"],
  Trustlines: ["change_trust", "allow_trust", "set_trust_line_flags", "clawback", "clawback_claimable_balance"],
  "Account changes": [
    "create_account", "account_merge", "set_options", "manage_data",
    "begin_sponsoring_future_reserves", "end_sponsoring_future_reserves", "revoke_sponsorship",
  ],
});

function defaultFromDate() {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() - 30);
  return date.toISOString().slice(0, 10);
}

function createConfig(accountId, from, to, groups, format, horizonUrl) {
  return {
    accountId: accountId.trim(),
    from,
    to,
    recordTypes: Object.keys(groups).filter((name) => groups[name])
      .flatMap((name) => OPERATION_GROUPS[name]),
    format,
    horizonUrl,
  };
}

async function openStreamFile(format) {
  if (typeof window.showSaveFilePicker !== "function") {
    throw new Error("This browser cannot write large exports in chunks. Use a browser with File System Access support.");
  }
  const handle = await window.showSaveFilePicker({
    suggestedName: `account-operations.${format === "csv" ? "csv" : "jsonl"}`,
    types: [{
      description: format === "csv" ? "CSV file" : "JSON Lines file",
      accept: { [format === "csv" ? "text/csv" : "application/x-ndjson"]: [format === "csv" ? ".csv" : ".jsonl"] },
    }],
  });
  return handle.createWritable();
}

export default function AccountOperationExport({ publicKey, horizonUrl }) {
  const [accountId, setAccountId] = useState(publicKey || "");
  const [from, setFrom] = useState(defaultFromDate);
  const [to, setTo] = useState(() => new Date().toISOString().slice(0, 10));
  const [groups, setGroups] = useState(() => Object.fromEntries(Object.keys(OPERATION_GROUPS).map((name) => [name, true])));
  const [format, setFormat] = useState("csv");
  const [progress, setProgress] = useState(null);
  const [checkpoint, setCheckpoint] = useState(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [summary, setSummary] = useState(null);
  const controllerRef = useRef(null);
  const writerRef = useRef(null);
  const csvHeaderWrittenRef = useRef(false);

  useEffect(() => () => {
    controllerRef.current?.abort();
    void writerRef.current?.abort().catch(() => {});
  }, []);

  const selectedTypes = useMemo(
    () => Object.keys(groups).filter((name) => groups[name]).flatMap((name) => OPERATION_GROUPS[name]),
    [groups]
  );

  async function run(resume = false) {
    if (running) return;
    setError("");
    setSummary(null);
    const config = resume ? checkpoint?.config : createConfig(accountId, from, to, groups, format, horizonUrl);
    if (!config) return;
    if (!StellarSdk.StrKey.isValidEd25519PublicKey(config.accountId)) {
      setError("Enter a valid Stellar public account address (G…).");
      return;
    }
    if (!config.recordTypes.length) {
      setError("Select at least one operation type.");
      return;
    }
    setRunning(true);
    const controller = new AbortController();
    controllerRef.current = controller;
    let writer;
    let wroteCsvHeader = csvHeaderWrittenRef.current;
    let firstLedger = checkpoint?.firstLedger ?? null;
    let lastLedger = checkpoint?.lastLedger ?? null;
    let reachedDate = progress?.reachedDate ?? null;
    let currentCheckpoint = resume ? checkpoint : null;
    try {
      if (resume) {
        writer = writerRef.current;
        if (!writer) throw new Error("The original output file is no longer available. Start a new export.");
      } else {
        setCheckpoint(null);
        setProgress(null);
        if (writerRef.current) {
          await writerRef.current.abort();
          writerRef.current = null;
        }
        writer = await openStreamFile(config.format);
        writerRef.current = writer;
        wroteCsvHeader = false;
        csvHeaderWrittenRef.current = false;
      }
      const iterator = streamAccountOperationHistory({
        ...config,
        pageSize: 200,
        chunkSize: 100,
        cursor: currentCheckpoint?.cursor ?? null,
        counts: currentCheckpoint?.counts,
        signal: controller.signal,
      });
      for await (const chunk of iterator) {
        currentCheckpoint = {
          config,
          cursor: chunk.cursor,
          counts: chunk.counts,
          firstLedger,
          lastLedger,
        };
        for (const record of chunk.records) {
          if (record.created_at) reachedDate = record.created_at.slice(0, 10);
          const ledger = Number(record.ledger);
          if (Number.isSafeInteger(ledger)) {
            firstLedger = firstLedger == null ? ledger : Math.min(firstLedger, ledger);
            lastLedger = lastLedger == null ? ledger : Math.max(lastLedger, ledger);
          }
        }
        currentCheckpoint.firstLedger = firstLedger;
        currentCheckpoint.lastLedger = lastLedger;
        setCheckpoint(chunk.done ? null : currentCheckpoint);
        setProgress({
          ...chunk.counts,
          cursor: chunk.cursor,
          done: chunk.done,
          reachedDate: chunk.counts.reachedAt?.slice(0, 10) ?? reachedDate,
          rangeEnd: config.to,
        });
        if (chunk.records.length) {
          if (config.format === "csv") {
            let text = accountOperationsToCsv(chunk.records);
            if (wroteCsvHeader) text = text.slice(text.indexOf("\r\n") + 2);
            else {
              wroteCsvHeader = true;
              csvHeaderWrittenRef.current = true;
            }
            if (text) await writer.write(text);
          } else {
            const text = accountOperationsToJsonl(chunk.records);
            if (text) await writer.write(text);
          }
        }
        if (chunk.done) {
          if (config.format === "csv" && !wroteCsvHeader) {
            await writer.write(accountOperationsToCsv([]));
            csvHeaderWrittenRef.current = true;
          }
          await writer.close();
          writerRef.current = null;
          csvHeaderWrittenRef.current = false;
          setCheckpoint(null);
          setSummary({
            count: chunk.counts.selected,
            firstLedger,
            lastLedger,
            pages: chunk.counts.pages,
          });
        }
      }
    } catch (runError) {
      if (runError?.name === "AbortError" && controller.signal.aborted) {
        const latest = runError.checkpoint || currentCheckpoint;
        if (latest) {
          setCheckpoint({ ...latest, config, firstLedger, lastLedger });
          setProgress({ ...latest.counts, cursor: latest.cursor, done: false, rangeEnd: config.to });
        }
      } else {
        setError(runError.name === "AbortError"
          ? "File selection was cancelled."
          : runError.message || "Could not export account history.");
        if (currentCheckpoint) setCheckpoint({ ...currentCheckpoint, config, firstLedger, lastLedger });
      }
    } finally {
      controllerRef.current = null;
      setRunning(false);
    }
  }

  function cancel() {
    controllerRef.current?.abort();
  }

  return (
    <section className="section" aria-labelledby="account-operation-export-title">
      <h1 id="account-operation-export-title">Full account history export</h1>
      <p className="muted">Export all selected Horizon operations for an inclusive UTC date range. Large exports are written in chunks to a local file, not kept in memory.</p>
      <div className="form">
        <label className="label" htmlFor="history-export-account">Account
          <input id="history-export-account" className="input" value={accountId} onChange={(event) => setAccountId(event.target.value)} disabled={running} />
        </label>
        <div className="section__row">
          <label className="label" htmlFor="history-export-from">From (UTC)
            <input id="history-export-from" className="input" type="date" value={from} onChange={(event) => setFrom(event.target.value)} disabled={running} />
          </label>
          <label className="label" htmlFor="history-export-to">To (UTC)
            <input id="history-export-to" className="input" type="date" value={to} onChange={(event) => setTo(event.target.value)} disabled={running} />
          </label>
        </div>
        <fieldset className="form">
          <legend className="label">Operation types</legend>
          {Object.keys(OPERATION_GROUPS).map((name) => (
            <label key={name}>
              <input type="checkbox" checked={groups[name]} disabled={running} onChange={(event) => setGroups((current) => ({ ...current, [name]: event.target.checked }))} />
              {" "}{name}
            </label>
          ))}
        </fieldset>
        <label className="label" htmlFor="history-export-format">Output
          <select id="history-export-format" className="input" value={format} onChange={(event) => setFormat(event.target.value)} disabled={running}>
            <option value="csv">CSV</option>
            <option value="jsonl">JSON Lines</option>
          </select>
        </label>
        {checkpoint && <p className="muted">Resume will continue {checkpoint.config.accountId} for {checkpoint.config.from} to {checkpoint.config.to} UTC in the already-open output file.</p>}
        <div className="section__row">
          <button className="btn btn--primary" type="button" onClick={() => void run()} disabled={running || !selectedTypes.length}>Start new export</button>
          {checkpoint && <button className="btn btn--secondary" type="button" onClick={() => void run(true)} disabled={running}>Resume from saved cursor</button>}
          {running && <button className="btn btn--secondary" type="button" onClick={cancel}>Cancel</button>}
        </div>
      </div>
      {error && <p className="info-box info-box--warning" role="alert">{error}</p>}
      {progress && <div className="info-box" role="status">
        <span className="eyebrow">{progress.done ? "Export complete" : running ? "Export progress" : "Export paused"}</span>
        <p>Pages fetched: {progress.pages} · rows kept: {progress.selected} · rows scanned: {progress.scanned}</p>
        <p>Date reached: {progress.reachedDate || "Scanning older records"} · range end: {progress.rangeEnd || to} UTC</p>
        <p>Cursor: {progress.cursor || "start"}</p>
      </div>}
      {summary && <div className="info-box">
        <span className="eyebrow">Export summary</span>
        <p>{summary.count} rows · ledgers {summary.firstLedger ?? "—"} to {summary.lastLedger ?? "—"} · {summary.pages} pages</p>
      </div>}
    </section>
  );
}
