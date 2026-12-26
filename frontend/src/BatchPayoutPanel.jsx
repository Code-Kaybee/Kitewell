import { useEffect, useMemo, useState } from "react";
import {
  BATCH_POLICIES,
  batchResultCsv,
  batchTotals,
  chooseBatchRun,
  clearBatchState,
  flagDuplicates,
  loadBatchState,
  maxResignsFor,
  parsePayoutCsv,
  planChunks,
  runBatch,
  saveBatchState,
  validatePayoutRows,
} from "./batchPayout";
import { submitBatchChunkWithFreighter } from "./freighter";
import {
  checkTransactionApplied,
  loadHorizonAccount,
  resolveFederationAddress,
} from "./stellar";
import { downloadCsv } from "./csvExport";
import { formatStroops } from "./accountReserve";

/**
 * Batch payouts from CSV (#778): parse, validate + pre-check every
 * destination, choose a fallback policy, review totals/fees/reserve
 * and the worst-case re-sign count, then sign chunk by chunk with
 * per-row status. Progress persists so a reload resumes safely —
 * a row is only retried after its transaction is known not applied.
 */
export function BatchPayoutPanel({
  publicKey,
  networkId,
  balances,
  baseReserveStroops,
  showToast,
}) {
  const [csvText, setCsvText] = useState("");
  const [parseErrors, setParseErrors] = useState([]);
  const [rows, setRows] = useState([]);
  const [policy, setPolicy] = useState("skip");
  const [reclaimDays, setReclaimDays] = useState("30");
  const [busy, setBusy] = useState("");
  const [runState, setRunState] = useState(null);

  useEffect(() => {
    // Restore any stored batch run for resume.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (publicKey) setRunState(loadBatchState(networkId, publicKey));
  }, [publicKey, networkId]);

  const chunks = useMemo(() => planChunks(rows), [rows]);
  const totals = useMemo(
    () =>
      batchTotals(rows, {
        baseReserveStroops: baseReserveStroops ?? 5000000,
      }),
    [rows, baseReserveStroops]
  );

  const handleParse = async () => {
    const { rows: parsed, errors } = parsePayoutCsv(csvText);
    setParseErrors(errors);
    if (parsed.length === 0) {
      setRows([]);
      return;
    }
    setBusy("validate");
    try {
      const validated = await validatePayoutRows(flagDuplicates(parsed), {
        senderAssets: balances || [],
        resolveFederation: resolveFederationAddress,
        loadAccount: loadHorizonAccount,
        defaultPolicy: policy,
      });
      setRows(validated);
      const duplicates = validated.filter((row) => row.duplicateOf);
      if (duplicates.length > 0) {
        showToast(
          `${duplicates.length} duplicate row(s) flagged before signing.`,
          "error"
        );
      }
    } catch (err) {
      showToast(err.message || "Could not validate rows.", "error");
    } finally {
      setBusy("");
    }
  };

  const execute = async (state) => {
    setBusy("run");
    try {
      const final = await runBatch(state, {
        submitChunk: (chunkRows, chunk) =>
          submitBatchChunkWithFreighter(publicKey, chunkRows, {
            memo: chunk.memo,
            memoType: chunk.memoType || "text",
            reclaimDelaySec: Math.max(1, Math.floor(Number(reclaimDays) || 30)) * 86400,
          }),
        checkTx: checkTransactionApplied,
        onProgress: (snapshot) => {
          setRunState(snapshot);
          saveBatchState(networkId, publicKey, snapshot);
        },
      });
      setRunState(final);
      saveBatchState(networkId, publicKey, final);
      showToast(
        final.complete
          ? "Batch payout finished."
          : "Batch paused — outcome unknown or interrupted. Resume to continue safely.",
        final.complete ? "success" : "error"
      );
    } catch (err) {
      showToast(err.message || "Batch payout failed.", "error");
    } finally {
      setBusy("");
    }
  };

  const buildFreshRun = () => {
    const state = {
      rows: rows.map((row) => ({ ...row })),
      chunks: chunks.map((chunk) => ({
        ...chunk,
        rows: chunk.rows.map((row) => ({ rowNumber: row.rowNumber })),
      })),
      maxResigns: maxResignsFor(chunks),
      resigns: 0,
      complete: false,
    };
    // runBatch looks rows up by number; chunk row stubs are enough.
    state.chunks = state.chunks.map((chunk) => ({
      ...chunk,
      rows: chunk.rows.map(
        (stub) => state.rows.find((row) => row.rowNumber === stub.rowNumber)
      ),
    }));
    return state;
  };

  const handleRun = async () => {
    if (!publicKey) return showToast("Connect Freighter first.", "error");
    // A stored run is the record of what was already paid: resume it rather
    // than rebuilding every row as pending from the parsed CSV.
    const stored = loadBatchState(networkId, publicKey) ?? runState;
    const choice = chooseBatchRun(stored, null);
    if (choice.blocked) {
      return showToast(
        "The stored batch has already finished. Discard it before paying another batch.",
        "error"
      );
    }
    if (choice.resumed) {
      showToast("Resuming the stored batch; rows already paid are not sent again.", "info");
      return execute(choice.state);
    }
    if (rows.length === 0) return undefined;
    return execute(buildFreshRun());
  };

  const handleDiscard = () => {
    clearBatchState(networkId, publicKey);
    setRunState(null);
  };

  const displayRows = runState?.rows?.length ? runState.rows : rows;

  return (
    <div className="section">
      <h3 className="subhead">Batch payouts from CSV</h3>
      <p className="muted">
        Columns: destination, amount, optional asset, memo, policy. Rows are
        packed into transactions of at most 100 operations, signed one after
        another. Progress is stored; a reload resumes without paying twice.
      </p>
      <label className="label" htmlFor="batch-csv-file">
        CSV file
      </label>
      <input
        id="batch-csv-file"
        className="input"
        type="file"
        accept=".csv,text/csv"
        onChange={async (event) => {
          const file = event.target.files?.[0];
          if (file) setCsvText(await file.text());
        }}
      />
      <label className="label" htmlFor="batch-csv-text">
        Or paste CSV
      </label>
      <textarea
        id="batch-csv-text"
        className="input"
        rows={6}
        value={csvText}
        onChange={(event) => setCsvText(event.target.value)}
        placeholder={"destination,amount,asset,memo\nG…,10,XLM,thanks"}
      />
      <label className="label" htmlFor="batch-policy">
        Default policy when a destination cannot receive directly
      </label>
      <select
        id="batch-policy"
        className="input"
        value={policy}
        onChange={(event) => setPolicy(event.target.value)}
      >
        {BATCH_POLICIES.map((value) => (
          <option key={value} value={value}>
            {value}
          </option>
        ))}
      </select>
      <label className="label" htmlFor="batch-reclaim-days">
        Claimable-balance reclaim delay (days)
      </label>
      <input
        id="batch-reclaim-days"
        className="input"
        type="number"
        min="1"
        value={reclaimDays}
        onChange={(event) => setReclaimDays(event.target.value)}
      />
      <div className="section__actions">
        <button
          type="button"
          className="btn btn--secondary"
          disabled={busy === "validate" || !csvText}
          onClick={handleParse}
        >
          {busy === "validate" ? "Validating…" : "Parse and validate"}
        </button>
      </div>
      {parseErrors.length > 0 && (
        <div className="info-box info-box--warning" role="alert">
          {parseErrors.map((error, index) => (
            <p key={index}>
              Row {error.row}
              {error.column ? `, ${error.column}` : ""}: {error.message}
            </p>
          ))}
        </div>
      )}
      {displayRows.length > 0 && (
        <>
          <p className="muted">
            {totals.operationCount} operations in {chunks.length} transaction
            {chunks.length === 1 ? "" : "s"} · totals{" "}
            {totals.perAsset.map((t) => `${t.amount} ${t.asset}`).join(", ") ||
              "—"}{" "}
            · fees {formatStroops(totals.feeStroops)} XLM · reserve impact{" "}
            {formatStroops(totals.reserveStroops)} XLM · {totals.skipped}{" "}
            skipped · worst-case re-signs for failure isolation:{" "}
            {maxResignsFor(chunks)}
          </p>
          <ul className="balance-list">
            {displayRows.map((row) => (
              <li key={row.rowNumber} className="balance-row">
                <div>
                  <strong>
                    #{row.rowNumber} {row.amount} {row.asset}
                  </strong>{" "}
                  <span className="muted">
                    → {row.destination} · {row.action || "unvalidated"} (
                    {row.actionReason || ""}) · {row.status}
                    {row.txHash ? ` · tx ${row.txHash.slice(0, 12)}…` : ""}
                    {row.failureCode ? ` · ${row.failureCode}` : ""}
                    {row.duplicateOf ? ` · duplicate of row ${row.duplicateOf}` : ""}
                    {row.problems?.length ? ` · ${row.problems.join(" ")}` : ""}
                  </span>
                </div>
              </li>
            ))}
          </ul>
          <div className="section__actions">
            <button
              type="button"
              className="btn btn--primary"
              disabled={
                busy === "run" ||
                (totals.operationCount === 0 && !(runState && !runState.complete))
              }
              onClick={handleRun}
            >
              {busy === "run" ? "Paying…" : "Sign and pay batch"}
            </button>{" "}
            {runState && !runState.complete && (
              <button
                type="button"
                className="btn btn--secondary"
                disabled={busy === "run"}
                onClick={() => execute(structuredClone(runState))}
              >
                Resume stored batch
              </button>
            )}{" "}
            {runState && (
              <button
                type="button"
                className="btn btn--secondary"
                disabled={busy === "run"}
                onClick={handleDiscard}
              >
                Discard stored batch
              </button>
            )}{" "}
            <button
              type="button"
              className="btn btn--secondary"
              onClick={() =>
                downloadCsv(batchResultCsv(displayRows), "batch-payout-results.csv")
              }
            >
              Download result CSV
            </button>
          </div>
        </>
      )}
    </div>
  );
}
