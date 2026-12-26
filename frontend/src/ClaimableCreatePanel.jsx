import { useMemo, useState } from "react";
import { PredicateBuilder } from "./PredicateBuilder";
import {
  MAX_CLAIMANTS,
  claimantWarnings,
  claimableReserveStroops,
  describePredicate,
  evaluatePredicate,
  not,
  absBefore,
  unconditional,
} from "./claimPredicate";
import { formatStroops } from "./accountReserve";

/**
 * Multi-claimant claimable-balance create form (#776): up to the
 * protocol maximum of claimants, each with its own predicate tree, a
 * one-action self fallback, pre-sign warnings (never-satisfiable /
 * unclaimable-after / duplicates) and the reserve locked per claimant.
 */
export function ClaimableCreatePanel({
  publicKey,
  balances,
  baseReserveStroops,
  loading,
  onCreate,
}) {
  const [amount, setAmount] = useState("");
  const [assetKey, setAssetKey] = useState("native");
  const [claimants, setClaimants] = useState([
    { destination: "", predicate: unconditional() },
  ]);

  const [nowSec] = useState(() => Math.floor(Date.now() / 1000));
  const warnings = useMemo(() => {
    try {
      return claimantWarnings(
        claimants.filter((c) => c.destination.trim()),
        nowSec
      );
    } catch {
      return [];
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [claimants]);

  const reserve =
    baseReserveStroops != null
      ? formatStroops(
          claimableReserveStroops(claimants.length, baseReserveStroops)
        )
      : null;

  const updateClaimant = (index, patch) =>
    setClaimants((rows) =>
      rows.map((row, i) => (i === index ? { ...row, ...patch } : row))
    );

  const addSelfFallback = () => {
    if (!publicKey || claimants.length >= MAX_CLAIMANTS) return;
    if (claimants.some((c) => c.destination === publicKey)) return;
    setClaimants((rows) => [
      ...rows,
      {
        destination: publicKey,
        // Reclaimable by the creator after 30 days if nobody claimed.
        predicate: not(absBefore(String(nowSec + 30 * 86400))),
      },
    ]);
  };

  return (
    <form
      className="form"
      onSubmit={(event) => {
        event.preventDefault();
        onCreate({ claimants, amount, assetKey });
      }}
    >
      <h3 className="subhead">Create claimable balance</h3>
      <label className="label" htmlFor="claimable-amount">
        Amount
      </label>
      <input
        id="claimable-amount"
        className="input"
        value={amount}
        onChange={(event) => setAmount(event.target.value)}
        placeholder="5"
        required
      />
      <label className="label" htmlFor="claimable-asset">
        Asset
      </label>
      <select
        id="claimable-asset"
        className="input"
        value={assetKey}
        onChange={(event) => setAssetKey(event.target.value)}
      >
        {(balances || []).map((balance) => (
          <option key={balance.key} value={balance.key}>
            {balance.code} — {balance.balance}
          </option>
        ))}
      </select>

      {claimants.map((claimant, index) => {
        const evaluation = evaluatePredicate(
          claimant.predicate,
          nowSec,
          nowSec
        );
        return (
          <fieldset key={index} className="section">
            <legend>Claimant {index + 1}</legend>
            <label className="label">
              Destination (G…)
              <input
                className="input"
                value={claimant.destination}
                onChange={(event) =>
                  updateClaimant(index, { destination: event.target.value })
                }
                placeholder="G…"
                required
              />
            </label>
            <PredicateBuilder
              value={claimant.predicate}
              onChange={(predicate) => updateClaimant(index, { predicate })}
            />
            <p className="muted">
              {describePredicate(claimant.predicate)} —{" "}
              {evaluation.status === "never"
                ? "can never be satisfied"
                : evaluation.claimableNow
                  ? evaluation.until
                    ? `claimable now until ${new Date(evaluation.until).toLocaleString()}`
                    : "claimable immediately"
                  : evaluation.from
                    ? `claimable from ${new Date(evaluation.from).toLocaleString()}`
                    : "claim timing unknown"}
            </p>
            {claimants.length > 1 && (
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                onClick={() =>
                  setClaimants((rows) => rows.filter((_, i) => i !== index))
                }
              >
                Remove claimant
              </button>
            )}
          </fieldset>
        );
      })}

      <div className="section__actions">
        <button
          type="button"
          className="btn btn--secondary btn--sm"
          disabled={claimants.length >= MAX_CLAIMANTS}
          onClick={() =>
            setClaimants((rows) => [
              ...rows,
              { destination: "", predicate: unconditional() },
            ])
          }
        >
          Add claimant ({claimants.length}/{MAX_CLAIMANTS})
        </button>{" "}
        <button
          type="button"
          className="btn btn--secondary btn--sm"
          disabled={!publicKey || claimants.length >= MAX_CLAIMANTS}
          onClick={addSelfFallback}
        >
          Add myself as fallback (reclaim after 30 days)
        </button>
      </div>

      {warnings.length > 0 && (
        <div className="info-box info-box--warning" role="alert">
          {warnings.map((warning) => (
            <p key={warning}>{warning}</p>
          ))}
        </div>
      )}
      <p className="muted">
        Pre-sign summary: {claimants.length} claimant
        {claimants.length === 1 ? "" : "s"}
        {reserve
          ? `, reserve locked ${reserve} XLM (one base reserve per claimant, returned when the balance is claimed)`
          : ", one base reserve locked per claimant, returned when the balance is claimed"}
        .
      </p>
      <button
        type="submit"
        className="btn btn--primary"
        disabled={loading === "claimable-create"}
      >
        {loading === "claimable-create" ? "Creating…" : "Create claimable balance"}
      </button>
    </form>
  );
}
