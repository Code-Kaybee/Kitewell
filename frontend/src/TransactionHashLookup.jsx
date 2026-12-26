import { useEffect, useRef, useState } from "react";
import { getTransactionByHash, explorerTxUrl } from "./stellar";
import { fetchTransactionStatus } from "./api";

const OPERATION_FIELDS = [
  ["source_account", "Source"],
  ["from", "From"],
  ["to", "To"],
  ["amount", "Amount"],
  ["asset_code", "Asset"],
  ["asset_issuer", "Issuer"],
  ["destination", "Destination"],
  ["starting_balance", "Starting balance"],
  ["limit", "Limit"],
  ["trustor", "Trustor"],
  ["authorize", "Authorized"],
];

export function TransactionHashDetails({ transaction, operations }) {
  return (
    <div className="section" aria-live="polite">
      <div className="info-box">
        <span className="eyebrow">Transaction</span>
        <div className="metadata-grid">
          <div>
            <span className="metadata-label">Hash</span>
            <span className="metadata-value">{transaction.hash}</span>
          </div>
          <div>
            <span className="metadata-label">Result</span>
            <span className="metadata-value">{transaction.successful ? "Success" : "Failed"}</span>
          </div>
          <div>
            <span className="metadata-label">Fee charged</span>
            <span className="metadata-value">{transaction.fee_charged} stroops</span>
          </div>
        </div>
        <a href={explorerTxUrl(transaction.hash)} target="_blank" rel="noreferrer">
          View on StellarExpert ↗
        </a>
      </div>
      <h3>Operations</h3>
      {operations.map((operation, index) => (
        <div className="info-box" key={operation.id ?? index}>
          <span className="eyebrow">Operation {index + 1} · {operation.type}</span>
          <div className="metadata-grid">
            {OPERATION_FIELDS.filter(([key]) => operation[key] != null).map(([key, label]) => (
              <div key={key}>
                <span className="metadata-label">{label}</span>
                <span className="metadata-value">{String(operation[key])}</span>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

export function TransactionStatusSummary({ result }) {
  if (!result) return null;
  const { status, ledger, closeTime, feeCharged, resultCodes, soroban, sources } = result;
  return (
    <div className="info-box" role="status" aria-live="polite">
      <span className="eyebrow">Transaction status</span>
      <div className="metadata-grid">
        <div>
          <span className="metadata-label">Status</span>
          <span className="metadata-value">{status}</span>
        </div>
        <div>
          <span className="metadata-label">Ledger</span>
          <span className="metadata-value">{ledger ?? "—"}</span>
        </div>
        <div>
          <span className="metadata-label">Close time</span>
          <span className="metadata-value">{closeTime ?? "—"}</span>
        </div>
        <div>
          <span className="metadata-label">Fee charged</span>
          <span className="metadata-value">{feeCharged != null ? `${feeCharged} stroops` : "—"}</span>
        </div>
        <div>
          <span className="metadata-label">Result code</span>
          <span className="metadata-value">{resultCodes?.transaction ?? "—"}</span>
        </div>
        <div>
          <span className="metadata-label">Sources</span>
          <span className="metadata-value">
            {Array.isArray(sources) && sources.length > 0 ? sources.join(", ") : "none"}
          </span>
        </div>
        {soroban?.returnValue != null && (
          <div>
            <span className="metadata-label">Return value</span>
            <span className="metadata-value">{JSON.stringify(soroban.returnValue)}</span>
          </div>
        )}
        {soroban?.diagnosticSummary && (
          <div>
            <span className="metadata-label">Diagnostics</span>
            <span className="metadata-value">{soroban.diagnosticSummary}</span>
          </div>
        )}
      </div>
    </div>
  );
}

export function TransactionHashOutcome({ result, error }) {
  return (
    <>
      {error && <div className="info-box info-box--warning" role="alert">{error}</div>}
      {result && <TransactionHashDetails {...result} />}
    </>
  );
}

export default function TransactionHashLookup({ networkId = "TESTNET" } = {}) {
  const [hash, setHash] = useState("");
  const [statusResult, setStatusResult] = useState(null);
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);
  const requestRef = useRef(null);

  useEffect(() => () => requestRef.current?.abort(), []);

  const load = async (event) => {
    event.preventDefault();
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setStatusResult(null);
    setResult(null);
    setError(null);
    setLoading(true);
    try {
      try {
        const status = await fetchTransactionStatus(hash, {
          network: networkId,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        setStatusResult(status);
        if (status.status === "success" || status.status === "failed") {
          // Horizon supplies the operation list; the route supplies the
          // normalised status and which sources answered.
          try {
            const found = await getTransactionByHash(hash, { signal: controller.signal });
            if (!controller.signal.aborted) setResult(found);
          } catch {
            // The normalized status still stands when Horizon omits operations.
          }
        }
      } catch (routeError) {
        if (!routeError?.backendUnavailable) throw routeError;
        const found = await getTransactionByHash(hash, { signal: controller.signal });
        if (!controller.signal.aborted) setResult(found);
      }
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause.message || "Could not load transaction.");
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  };

  return (
    <div className="section">
      <h3>Load a transaction by hash</h3>
      <p className="muted">
        Read one transaction status through the backend on the selected network, with a
        direct Horizon fallback when the backend is unreachable. No wallet or signing is needed.
      </p>
      <form className="form" onSubmit={load}>
        <label className="label" htmlFor="lookup-transaction-hash">Transaction hash</label>
        <input
          id="lookup-transaction-hash"
          className="input"
          type="text"
          value={hash}
          onChange={(event) => setHash(event.target.value)}
          placeholder="64 hexadecimal characters"
          spellCheck={false}
        />
        <button className="btn btn--primary" type="submit" disabled={loading}>
          {loading ? "Loading…" : "Load transaction"}
        </button>
      </form>
      {error && <div className="info-box info-box--warning" role="alert">{error}</div>}
      <TransactionStatusSummary result={statusResult} />
      {result && <TransactionHashOutcome result={result} />}
    </div>
  );
}
