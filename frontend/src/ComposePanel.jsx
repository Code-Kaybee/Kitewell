import { useState } from "react";
import DestinationPicker from "./DestinationPicker.jsx";
import {
  buildComposedOperation,
  inspectComposedOperations,
  MAX_COMPOSED_OPERATIONS,
  submitComposedOperations,
} from "./freighter";

const labels = {
  payment: "Payment",
  createAccount: "Create account",
  changeTrust: "Change trustline",
  manageData: "Set account data",
  manageSellOffer: "Create sell offer",
  accountMerge: "Merge account",
  createClaimableBalance: "Create claimable balance",
};

const fields = {
  payment: [["destination", "Destination account"], ["asset", "Asset"], ["amount", "Amount"]],
  createAccount: [["destination", "New account"], ["amount", "Starting XLM"]],
  changeTrust: [["code", "Asset code"], ["issuer", "Issuer"], ["limit", "Limit"]],
  manageData: [["name", "Entry name"], ["value", "Value"]],
  manageSellOffer: [["asset", "Selling asset"], ["buyingAsset", "Buying asset"], ["amount", "Amount"], ["price", "Buying units per selling unit"]],
  accountMerge: [["destination", "Destination account"]],
  createClaimableBalance: [["destination", "Claimant"], ["asset", "Asset"], ["amount", "Amount"]],
};

function parseAsset(value) {
  if (!value || value === "XLM") return { isNative: true };
  const parts = value.split(":");
  if (parts.length !== 2 || parts.some(part => !part)) throw new Error("Enter XLM or CODE:ISSUER.");
  const [code, issuer] = parts;
  return { isNative: false, code, issuer };
}

export default function ComposePanel({ publicKey, networkId, network, contacts }) {
  const [type, setType] = useState("payment");
  const [draft, setDraft] = useState({});
  const [entries, setEntries] = useState([]);
  const [findings, setFindings] = useState(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [hash, setHash] = useState("");
  const blocked = findings?.some(item => item.severity === "blocker");
  const canCheck = publicKey && entries.length > 0 && !pending;

  function add(event) {
    event.preventDefault();
    setError("");
    try {
      const entry = Object.fromEntries(Object.entries(draft).map(([key, value]) => [key, key === "value" ? value : value.trim()]));
      entry.type = type;
      if (fields[type].some(([key]) => key === "asset")) entry.asset = parseAsset(entry.asset);
      if (type === "manageSellOffer") entry.buyingAsset = parseAsset(entry.buyingAsset);
      buildComposedOperation(entry);
      setEntries([...entries, entry]);
      setFindings(null);
      setHash("");
      setDraft({});
    } catch (cause) {
      setError(cause.message);
    }
  }

  function reorder(index, offset) {
    const next = [...entries];
    const target = index + offset;
    [next[index], next[target]] = [next[target], next[index]];
    setEntries(next);
    setFindings(null);
  }

  async function check() {
    setPending(true);
    setError("");
    setFindings(null);
    try {
      const result = await inspectComposedOperations(publicKey, entries);
      setFindings(result.findings);
    } catch (cause) {
      setError(cause.message);
    } finally {
      setPending(false);
    }
  }

  async function sign(allowBlockers = false) {
    if (allowBlockers && !window.confirm("Proceed with the operations showing blockers? Stellar may reject the transaction and charge a fee.")) return;
    setPending(true);
    setError("");
    setHash("");
    try {
      const result = await submitComposedOperations(publicKey, entries, { onFindings: setFindings, allowBlockers });
      setHash(result.hash);
      setEntries([]);
      setFindings(null);
    } catch (cause) {
      setError(cause.message);
    } finally {
      setPending(false);
    }
  }

  function finding(item, index) {
    const role = item.severity === "blocker" ? "alert" : "status";
    return <p key={index} role={role}>{item.severity === "blocker" ? "Blocker" : "Warning"} · {item.message} ({item.code})</p>;
  }

  return (
    <section className="panel">
      <h2>Compose transaction</h2>
      <form onSubmit={add}>
        <fieldset disabled={pending}>
          <label>Operation <select value={type} onChange={event => { setType(event.target.value); setDraft({}); }}>
            {Object.entries(labels).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
          </select></label>
          {fields[type].map(([key, label]) => (
            key === "destination" ? (
              <DestinationPicker
                key={key}
                id={`compose-${type}-${key}`}
                label={label}
                value={draft[key] ?? ""}
                onChange={value => setDraft({ ...draft, [key]: value })}
                onSelect={destination => setDraft({ ...draft, [key]: destination })}
                contacts={contacts}
                networkId={networkId}
                network={network}
                placeholder="G…, M…, C…, or name*domain"
                required
              />
            ) : (
              <label key={key}>{label}
                <input
                  value={draft[key] ?? ""}
                  onChange={event => setDraft({ ...draft, [key]: event.target.value })}
                  placeholder={key === "asset" || key === "buyingAsset" ? "XLM or CODE:ISSUER" : undefined}
                  required={!["asset", "buyingAsset", "limit", "value"].includes(key)}
                />
              </label>
            )
          ))}
          <button type="submit" disabled={entries.length === MAX_COMPOSED_OPERATIONS}>Add operation</button>
        </fieldset>
      </form>
      <ol>
        {entries.map((entry, index) => (
          <li key={index}>
            <strong>{labels[entry.type]}</strong>
            <span>{[entry.amount, entry.destination, entry.code, entry.name].filter(Boolean).join(" · ")}</span>
            <button type="button" disabled={pending || index === 0} onClick={() => reorder(index, -1)}>Move up</button>
            <button type="button" disabled={pending || index === entries.length - 1} onClick={() => reorder(index, 1)}>Move down</button>
            <button type="button" disabled={pending} onClick={() => {
              setEntries(entries.filter((_, item) => item !== index));
              setFindings(null);
            }}>Remove</button>
            {findings?.filter(item => item.index === index).map(finding)}
          </li>
        ))}
      </ol>
      {findings?.filter(item => item.index === -1).map(finding)}
      {findings?.length === 0 && <p role="status">No blockers in the live account snapshot.</p>}
      {!publicKey && <p>Connect Freighter to check and sign.</p>}
      {error && <p role="alert">{error}</p>}
      {hash && <p role="status">Submitted transaction {hash}</p>}
      <button type="button" disabled={!canCheck} onClick={() => void check()}>Check operations</button>
      <button type="button" disabled={!canCheck || !findings || blocked} onClick={() => void sign()}>Sign and submit</button>
      {blocked && <button type="button" disabled={!canCheck} onClick={() => void sign(true)}>Override blockers and sign</button>}
    </section>
  );
}
