import { useEffect, useRef, useState } from "react";
import SigningRequirementsList from "./SigningRequirementsList";
import {
  inspectMultisigEnvelope,
  addSignatureToEnvelopeWithFreighter,
  submitMultisigEnvelope,
  openMultisigProposalSession,
  listStoredMultisigProposals,
  createStoredMultisigProposal,
  signStoredMultisigProposal,
  submitStoredMultisigProposal,
  deleteStoredMultisigProposal,
} from "./multisigEnvelope";

/**
 * Paste a multi-sig envelope, co-sign it with the connected wallet, and submit
 * once every account it needs meets the threshold its operations require.
 * `seedXdr` is an envelope handed off by a flow the connected key could not
 * fully authorise.
 */
export default function MultisigCosignPanel({ publicKey, onToast, walletName = "Freighter", seedXdr = null }) {
  const [xdr, setXdr] = useState("");
  const [summary, setSummary] = useState(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [description, setDescription] = useState("");
  const [session, setSession] = useState(null);
  const [proposals, setProposals] = useState([]);

  const run = async (label, fn) => {
    setBusy(label);
    setError("");
    try {
      await fn();
    } catch (err) {
      setError(err?.message || String(err));
    } finally {
      setBusy("");
    }
  };

  const inspect = (value = xdr) => {
    // A failed decode must never leave the previous envelope's signers on screen.
    setSummary(null);
    return run("inspect", async () =>
      setSummary(await inspectMultisigEnvelope(value, publicKey))
    );
  };

  const refreshInbox = () =>
    run("inbox", async () => {
      const nextSession = await openMultisigProposalSession(publicKey);
      const rows = await listStoredMultisigProposals(nextSession.token);
      setSession(nextSession);
      setProposals(rows);
    });

  const createProposal = () =>
    run("create", async () => {
      const activeSession = session ?? await openMultisigProposalSession(publicKey);
      const proposal = await createStoredMultisigProposal(
        activeSession.token,
        xdr,
        description
      );
      setSession(activeSession);
      setProposals((current) => [proposal, ...current.filter((item) => item.id !== proposal.id)]);
      onToast?.("Multisig proposal created.");
    });

  const signProposal = (proposal) =>
    run(`sign-${proposal.id}`, async () => {
      const next = await signStoredMultisigProposal(session.token, proposal, publicKey);
      setProposals((current) => current.map((item) => item.id === next.id ? next : item));
      onToast?.("Proposal signature added.");
    });

  const submitProposal = (proposal) =>
    run(`submit-${proposal.id}`, async () => {
      const next = await submitStoredMultisigProposal(session.token, proposal.id);
      setProposals((current) => current.map((item) => item.id === next.id ? next : item));
      onToast?.(`Proposal ${next.state}.`);
    });

  const removeProposal = (proposal) =>
    run(`delete-${proposal.id}`, async () => {
      await deleteStoredMultisigProposal(session.token, proposal.id);
      setProposals((current) => current.filter((item) => item.id !== proposal.id));
      onToast?.("Proposal deleted.");
    });

  const seeded = useRef(null);
  useEffect(() => {
    if (!seedXdr || seeded.current === seedXdr) return;
    seeded.current = seedXdr;
    setXdr(seedXdr);
    inspect(seedXdr);
    // Only a new hand-off re-inspects; `inspect` is recreated every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seedXdr]);

  const myRows = (summary?.requirements?.accounts ?? []).filter((account) =>
    account.signers.some((signer) => signer.key === publicKey)
  );
  const me = summary?.signers.find((s) => s.key === publicKey);
  const canSign = Boolean(
    publicKey &&
      myRows.some((account) => !account.signers.find((signer) => signer.key === publicKey).signed)
  );

  return (
    <div className="section" id="multisig-cosign-section">
      <div className="section__row">
        <h2>Co-sign a multi-sig envelope</h2>
        <p className="muted">
          Store an envelope for co-signers, or paste XDR directly when the backend is unavailable.
        </p>
      </div>
      <div className="section__row">
        <button
          type="button"
          disabled={!publicKey || busy}
          onClick={refreshInbox}
        >
          {busy === "inbox" ? "Loading inbox…" : "Authenticate & load inbox"}
        </button>
      </div>
      {proposals.length > 0 && (
        <>
          <h3 className="subhead">Multisig proposal inbox</h3>
          <ul className="signature-list">
            {proposals.map((proposal) => {
              const meOnProposal = proposal.signers.find((signer) => signer.key === publicKey);
              return (
                <li key={proposal.id}>
                  <strong>{proposal.description || "Transaction proposal"}</strong>
                  {" · "}{proposal.state}
                  {" · "}weight {proposal.weightCollected}/{proposal.weightNeeded}
                  {" · "}<code>{proposal.hash.slice(0, 12)}…</code>
                  <div className="section__row">
                    <button
                      type="button"
                      disabled={!session || !meOnProposal || meOnProposal.signed || busy}
                      onClick={() => signProposal(proposal)}
                    >
                      {busy === `sign-${proposal.id}` ? "Signing…" : "Sign"}
                    </button>
                    <button
                      type="button"
                      disabled={!session || proposal.state !== "ready" || busy}
                      onClick={() => submitProposal(proposal)}
                    >
                      {busy === `submit-${proposal.id}` ? "Submitting…" : "Submit"}
                    </button>
                    {proposal.creator === publicKey && (
                      <button
                        type="button"
                        disabled={!session || busy}
                        onClick={() => removeProposal(proposal)}
                      >
                        Delete
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}
      <label className="label" htmlFor="multisig-envelope-xdr">
        Transaction envelope XDR
      </label>
      <textarea
        id="multisig-envelope-xdr"
        rows={4}
        value={xdr}
        placeholder="Transaction envelope XDR (base64)"
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? "multisig-error" : undefined}
        onChange={(e) => {
          setXdr(e.target.value);
          setSummary(null);
        }}
        onPaste={(e) => {
          const pasted = e.clipboardData?.getData("text")?.trim();
          if (!pasted) return;
          e.preventDefault();
          setXdr(pasted);
          inspect(pasted);
        }}
      />
      <div className="section__row">
        <button type="button" disabled={!xdr.trim() || busy} onClick={() => inspect()}>
          {busy === "inspect" ? "Checking…" : "Check signatures"}
        </button>
      </div>
      <label className="label" htmlFor="multisig-proposal-description">
        Proposal description
      </label>
      <input
        id="multisig-proposal-description"
        value={description}
        maxLength={500}
        onChange={(event) => setDescription(event.target.value)}
      />
      <button
        type="button"
        disabled={!publicKey || !xdr.trim() || busy}
        onClick={createProposal}
      >
        {busy === "create" ? "Creating proposal…" : "Create stored proposal"}
      </button>
      {error && (
        <p className="error" id="multisig-error" role="alert">
          {error}
        </p>
      )}
      {summary && (
        <>
          <h3 className="subhead">Signatures on this envelope</h3>
          {summary.signatures.length > 0 ? (
            <ul className="signature-list">
              {summary.signatures.map((signature, index) => (
                <li key={`${signature.hint}-${index}`}>
                  <code>hint {signature.hint}</code> ·{" "}
                  {signature.matched ? (
                    <>
                      <code>{signature.signer}</code>
                      {signature.isConnected && " (connected wallet)"}
                    </>
                  ) : (
                    <span>
                      {signature.status === "invalid"
                        ? "unmatched (does not verify on this network)"
                        : "unmatched"}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">This envelope has no signatures yet.</p>
          )}
          <h3 className="subhead">Signers on the source account</h3>
          <ul className="signature-list">
            {summary.signers.map((s) => (
              <li key={s.key}>
                <code>{s.key}</code> · weight {s.weight} ·{" "}
                {s.signed ? "signed" : "not signed"}
                {s.key === publicKey ? " (you)" : ""}
              </li>
            ))}
          </ul>
          {summary.unknown > 0 && (
            <p className="muted">
              {summary.unknown} signature(s) could not be matched to a signer on
              the source account.
            </p>
          )}
          <p>
            Weight {summary.totalWeight} — low ({summary.thresholds.low}):{" "}
            {summary.meets.low ? "met" : "not met"}, medium ({summary.thresholds.medium}):{" "}
            {summary.meets.medium ? "met" : "not met"}, high ({summary.thresholds.high}):{" "}
            {summary.meets.high ? "met" : "not met"}
          </p>
          {summary.required && (
            <p>
              This envelope needs the <strong>{summary.required.level}</strong> threshold (
              {summary.required.threshold}) on its source account:{" "}
              {summary.required.met ? "met" : "not met"}.
            </p>
          )}
          <SigningRequirementsList requirements={summary.requirements} />
          {publicKey && !me && myRows.length === 0 && (
            <p className="muted">The connected account is not a signer on this envelope.</p>
          )}
          <div className="section__row">
            <button
              type="button"
              disabled={!canSign || busy}
              onClick={() =>
                run("sign", async () => {
                  const next = await addSignatureToEnvelopeWithFreighter(summary.xdr, publicKey);
                  setXdr(next.xdr);
                  setSummary(next);
                  onToast?.("Signature added.");
                })
              }
            >
              {busy === "sign" ? `Signing in ${walletName}…` : "Add my signature"}
            </button>
            <button
              type="button"
              disabled={!summary.canSubmit || busy}
              onClick={() =>
                run("submit", async () => {
                  const result = await submitMultisigEnvelope(summary.xdr);
                  onToast?.(`Submitted ${result.hash}`);
                })
              }
            >
              {busy === "submit" ? "Submitting…" : "Submit"}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
