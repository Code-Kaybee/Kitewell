import { useEffect, useState } from "react";
import * as StellarSdk from "@stellar/stellar-sdk";
import {
  bytesToHex,
  computeCommitment,
  decodeCommitRevealBackup,
  encodeCommitRevealBackup,
  generateSalt,
} from "./commitReveal";
import {
  invokeByte32CommitReveal,
  readByte32CommitRevealStatus,
} from "./freighter";

function utf8Bytes(text) {
  return new TextEncoder().encode(text);
}

function toScBytes(bytes) {
  return StellarSdk.nativeToScVal(bytes, { type: "bytes" });
}

function safeJson(value) {
  return JSON.stringify(value, (_key, item) => {
    if (typeof item === "bigint") return item.toString();
    if (item instanceof Uint8Array) return bytesToHex(item);
    if (item instanceof Map) return Object.fromEntries(item);
    return item;
  }, 2);
}

function downloadText(text, filename) {
  const blob = new Blob([text], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

function describeError(error) {
  const text = error?.message || String(error);
  for (const name of ["HashMismatch", "AlreadyRevealed", "NotCommitter", "AlreadyCommitted", "NotCommitted"]) {
    if (text.includes(name)) return `${name}: ${text}`;
  }
  return text;
}

function statusName(record) {
  const status = record?.status;
  if (typeof status === "string") return status;
  if (status && typeof status === "object") {
    if (status.name) return status.name;
    if (status.tag) return status.tag;
    const value = safeJson(status);
    if (/revealed/i.test(value)) return "Revealed";
  }
  return record ? "Committed" : "Not committed";
}

export default function CommitRevealPanel({ initialContractId = "", publicKey, networkContext }) {
  const [contractId, setContractId] = useState(initialContractId);
  const [slotId, setSlotId] = useState("");
  const [salt, setSalt] = useState("");
  const [value, setValue] = useState("");
  const [computed, setComputed] = useState(null);
  const [status, setStatus] = useState(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [backupSaved, setBackupSaved] = useState(false);

  useEffect(() => {
    let active = true;
    if (!salt || !value) {
      return () => { active = false; };
    }
    computeCommitment(salt, value).then((hash) => {
      if (active) setComputed({ salt, value, hash });
    }).catch((hashError) => {
      if (active) setError(hashError.message || "Could not compute the commitment.");
    });
    return () => { active = false; };
  }, [salt, value]);

  const validContract = StellarSdk.StrKey.isValidContract(contractId.trim());
  const validSlot = slotId.trim().length > 0 && slotId.trim().length <= 128;
  const commitment = computed?.salt === salt && computed?.value === value
    ? computed.hash
    : "";

  function prepareNewSlot() {
    try {
      setSlotId(generateSalt(16));
      setSalt(generateSalt(32));
      setBackupSaved(false);
      setStatus(null);
      setError("");
      setNotice("");
    } catch (generationError) {
      setError(generationError.message || "Could not create secure random bytes.");
    }
  }

  async function downloadBackup() {
    try {
      const backup = await encodeCommitRevealBackup({
        contractId: contractId.trim(),
        salt,
        slotId: slotId.trim(),
        value,
        commitment,
      });
      downloadText(backup, "kitewell-commit-reveal-backup.json");
      setBackupSaved(true);
      setNotice("Backup downloaded. Keep it private; it is required to reveal.");
      setError("");
    } catch (backupError) {
      setError(backupError.message || "Could not create the backup file.");
    }
  }

  async function loadBackup(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      if (file.size > 100_000) throw new Error("Backup file is too large.");
      const backup = await decodeCommitRevealBackup(await file.text());
      setContractId(backup.contractId);
      setSalt(backup.salt);
      setSlotId(backup.slotId);
      setValue(backup.value);
      setBackupSaved(true);
      setStatus(null);
      setError("");
      setNotice("Backup loaded into this tab only; it was not saved to browser storage.");
    } catch (backupError) {
      setError(backupError.message || "Could not read the backup file.");
    }
  }

  async function refreshStatus() {
    setError("");
    setNotice("");
    setBusy(true);
    try {
      if (!publicKey) throw new Error("Connect the wallet that made the commitment.");
      if (!validContract || !validSlot) throw new Error("Enter a valid contract id and slot id.");
      const result = await readByte32CommitRevealStatus(
        contractId.trim(),
        publicKey,
        toScBytes(utf8Bytes(slotId.trim())),
        networkContext
      );
      setStatus(result);
      setNotice(result.exists ? "Commitment found for this wallet and slot." : "No commitment exists for this wallet and slot.");
    } catch (statusError) {
      setError(describeError(statusError));
    } finally {
      setBusy(false);
    }
  }

  async function commit() {
    setError("");
    setNotice("");
    setBusy(true);
    try {
      if (!publicKey) throw new Error("Connect Freighter to commit.");
      if (!validContract || !validSlot) throw new Error("Enter a valid contract id and slot id.");
      if (!salt || !value || !commitment) throw new Error("Enter a non-empty value and generate a salt first.");
      if (!backupSaved) throw new Error("Download the backup and confirm you have saved it before committing.");
      const current = await readByte32CommitRevealStatus(
        contractId.trim(),
        publicKey,
        toScBytes(utf8Bytes(slotId.trim())),
        networkContext
      );
      if (current.exists) throw new Error("AlreadyCommitted: choose another slot id.");
      const result = await invokeByte32CommitReveal(publicKey, contractId.trim(), "commit", [
        StellarSdk.nativeToScVal(publicKey, { type: "address" }),
        toScBytes(utf8Bytes(slotId.trim())),
        toScBytes(Uint8Array.from(commitment.match(/.{2}/g), (byte) => Number.parseInt(byte, 16))),
      ], networkContext);
      setNotice(`Commit submitted: ${result.hash}`);
      setStatus({ exists: true, record: { commitment, status: "Committed" } });
    } catch (submitError) {
      setError(describeError(submitError));
    } finally {
      setBusy(false);
    }
  }

  async function reveal() {
    setError("");
    setNotice("");
    setBusy(true);
    try {
      if (!publicKey) throw new Error("Connect the original committer wallet to reveal.");
      if (!validContract || !validSlot) throw new Error("Enter a valid contract id and slot id.");
      if (!salt || !value || !commitment) throw new Error("Load a valid backup or enter the original salt and value.");
      const current = await readByte32CommitRevealStatus(
        contractId.trim(),
        publicKey,
        toScBytes(utf8Bytes(slotId.trim())),
        networkContext
      );
      if (!current.exists) throw new Error("NotCommitted: no commitment exists for this wallet and slot.");
      const result = await invokeByte32CommitReveal(publicKey, contractId.trim(), "reveal", [
        StellarSdk.nativeToScVal(publicKey, { type: "address" }),
        toScBytes(utf8Bytes(slotId.trim())),
        toScBytes(utf8Bytes(salt)),
        toScBytes(utf8Bytes(value)),
      ], networkContext);
      setStatus({ ...current, record: { ...current.record, status: "Revealed" } });
      setNotice(`Value revealed. Transaction: ${result.hash}`);
    } catch (submitError) {
      setError(describeError(submitError));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="section" aria-labelledby="commit-reveal-title">
      <h1 id="commit-reveal-title">Byte32 commit-reveal</h1>
      <p className="muted">Hashing runs locally as SHA-256(UTF-8 salt || UTF-8 value). The salt and value stay in this tab unless you download the recovery backup.</p>
      <label className="label" htmlFor="commit-reveal-contract">Contract id</label>
      <input id="commit-reveal-contract" className="input" value={contractId} onChange={(event) => setContractId(event.target.value)} />
      <div className="form">
        <div className="section__row">
          <label className="label" htmlFor="commit-reveal-slot">Slot id
            <input id="commit-reveal-slot" className="input" maxLength={128} value={slotId} onChange={(event) => { setSlotId(event.target.value); setBackupSaved(false); }} />
          </label>
          <button className="btn btn--secondary" type="button" onClick={prepareNewSlot}>Generate salt and slot</button>
        </div>
        <label className="label" htmlFor="commit-reveal-salt">Salt
          <input id="commit-reveal-salt" className="input" value={salt} onChange={(event) => { setSalt(event.target.value); setBackupSaved(false); }} />
        </label>
        <label className="label" htmlFor="commit-reveal-value">Value (UTF-8)
          <textarea id="commit-reveal-value" className="input" maxLength={4096} value={value} onChange={(event) => { setValue(event.target.value); setBackupSaved(false); }} />
        </label>
      </div>
      {salt && value && commitment && <div className="info-box">
        <span className="eyebrow">Local preview</span>
        <p>Salt bytes: <code>{bytesToHex(utf8Bytes(salt))}</code></p>
        <p>Value bytes: <code>{bytesToHex(utf8Bytes(value))}</code></p>
        <p>SHA-256: <code>{commitment}</code></p>
      </div>}
      <div className="section__row">
        <button className="btn btn--secondary" type="button" onClick={() => void downloadBackup()} disabled={!validSlot || !salt || !value || !commitment || busy}>Download recovery backup</button>
        <label className="btn btn--secondary">Load backup
          <input type="file" accept="application/json,.json" onChange={loadBackup} />
        </label>
      </div>
      {backupSaved && <p className="muted" role="status">Backup downloaded for these current inputs.</p>}
      <div className="section__row">
        <button className="btn btn--primary" type="button" onClick={() => void commit()} disabled={busy || !publicKey || !backupSaved || !commitment}>Commit</button>
        <button className="btn btn--primary" type="button" onClick={() => void reveal()} disabled={busy || !publicKey || !commitment}>Reveal</button>
        <button className="btn btn--secondary" type="button" onClick={() => void refreshStatus()} disabled={busy || !publicKey || !validSlot}>Check status</button>
      </div>
      {error && <p className="info-box info-box--warning" role="alert">{error}</p>}
      {notice && <p className="muted" role="status">{notice}</p>}
      {status && <div className="info-box">
        <span className="eyebrow">Wallet commitment status</span>
        <p>{status.exists ? statusName(status.record) : "Not committed"}</p>
        <pre>{safeJson(status)}</pre>
      </div>}
    </section>
  );
}
