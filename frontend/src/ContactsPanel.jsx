import { useMemo, useRef, useState } from "react";
import { shortenAddress } from "./addressFormat.js";
import AddressDisplay from "./AddressDisplay.jsx";
import { useContacts } from "./useContacts.js";
import {
  CONTACT_CSV_COLUMNS,
  contactIdentity,
  contactsToCsv,
  contactsToJson,
  deleteContact,
  filterContacts,
  findDuplicateContact,
  findRelatedContacts,
  groupContactsByBase,
  importContactsFile,
  saveContact,
  sortContacts,
  updateContact,
} from "./contacts.js";
import {
  MAX_CONTACT_LABEL,
  MAX_CONTACT_MEMO,
  MAX_CONTACT_NOTE,
  contactNetworkKey,
  normalizeContact,
} from "./contactValidation.js";

const EMPTY_FORM = {
  label: "",
  address: "",
  memoType: "text",
  memo: "",
  note: "",
};

function downloadText(text, filename, type) {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

function fileSafe(value) {
  return String(value || "contacts").replace(/[^A-Za-z0-9._-]+/g, "_");
}

export default function ContactsPanel({ networkId = "TESTNET", network = null }) {
  const activeNetworkId = networkId;
  const activeNetwork = network;
  const networkKey = contactNetworkKey(activeNetworkId, activeNetwork);
  const contacts = useContacts(activeNetworkId, activeNetwork);
  const [form, setForm] = useState(EMPTY_FORM);
  const [editing, setEditing] = useState(null);
  const [query, setQuery] = useState("");
  const [sortBy, setSortBy] = useState("label");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [rejected, setRejected] = useState([]);
  const [busy, setBusy] = useState(false);
  const fileInputRef = useRef(null);

  const sortedGroups = useMemo(() => {
    const filtered = sortContacts(filterContacts(contacts, query), sortBy);
    return groupContactsByBase(filtered);
  }, [contacts, query, sortBy]);

  const preview = useMemo(() => {
    if (!form.address.trim()) return null;
    try {
      return normalizeContact({
        label: form.label.trim() || "Preview",
        address: form.address,
        memoType: "text",
        memo: "",
        note: "",
      });
    } catch {
      return null;
    }
  }, [form.address, form.label]);

  const relatedPreview = useMemo(() => {
    if (!preview) return [];
    const others = contacts.filter(
      (entry) => contactIdentity(entry) !== contactIdentity(editing)
    );
    return findRelatedContacts(others, preview);
  }, [preview, contacts, editing]);

  const duplicatePreview = useMemo(() => {
    if (!preview) return null;
    const others = contacts.filter(
      (entry) => contactIdentity(entry) !== contactIdentity(editing)
    );
    return findDuplicateContact(others, preview);
  }, [preview, contacts, editing]);

  function updateForm(patch) {
    setForm((current) => ({ ...current, ...patch }));
  }

  function resetForm() {
    setForm(EMPTY_FORM);
    setEditing(null);
  }

  async function handleSubmit(event) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setNotice("");
    try {
      let saved;
      if (editing) {
        saved = await updateContact(activeNetworkId, activeNetwork, editing, form);
        const related = findRelatedContacts(
          contacts.filter((entry) => contactIdentity(entry) !== contactIdentity(saved)),
          saved
        );
        setNotice(
          related.length
            ? `Updated ${saved.label}. Shares base account ${shortenAddress(saved.baseAccount)} with ${related.map((entry) => entry.label).join(", ")}.`
            : `Updated ${saved.label}.`
        );
      } else {
        saved = await saveContact(activeNetworkId, activeNetwork, form);
        const related = findRelatedContacts(contacts, saved);
        setNotice(
          related.length
            ? `Saved ${saved.label}. Shares base account ${shortenAddress(saved.baseAccount)} with ${related.map((entry) => entry.label).join(", ")}.`
            : `Saved ${saved.label}.`
        );
      }
      resetForm();
    } catch (cause) {
      setError(cause?.message || "Could not save contact.");
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(contact) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await deleteContact(activeNetworkId, activeNetwork, contact);
      if (editing && contactIdentity(editing) === contactIdentity(contact)) {
        resetForm();
      }
      setNotice(`Deleted ${contact.label}.`);
    } catch (cause) {
      setError(cause?.message || "Could not delete contact.");
    } finally {
      setBusy(false);
    }
  }

  function startEdit(contact) {
    setEditing(contact);
    setForm({
      label: contact.label,
      address: contact.address,
      memoType: contact.memoType || "text",
      memo: contact.memo || "",
      note: contact.note || "",
    });
    setError("");
    setNotice("");
  }

  function exportJson() {
    setError("");
    try {
      downloadText(
        contactsToJson(contacts),
        `kitewell-contacts-${fileSafe(networkKey)}.json`,
        "application/json"
      );
      setNotice(`Exported ${contacts.length} contacts as JSON.`);
    } catch (cause) {
      setError(cause?.message || "Could not export contacts.");
    }
  }

  function exportCsv() {
    setError("");
    try {
      const csv = contactsToCsv(contacts);
      downloadText(
        csv || `${CONTACT_CSV_COLUMNS.join(",")}\r\n`,
        `kitewell-contacts-${fileSafe(networkKey)}.csv`,
        "text/csv;charset=utf-8"
      );
      setNotice(`Exported ${contacts.length} contacts as CSV.`);
    } catch (cause) {
      setError(cause?.message || "Could not export contacts.");
    }
  }

  async function handleImport(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    setBusy(true);
    setError("");
    setNotice("");
    setRejected([]);
    try {
      const text = await file.text();
      const result = await importContactsFile(
        activeNetworkId,
        activeNetwork,
        text,
        { fileName: file.name }
      );
      setRejected(result.rejected);
      setNotice(
        `Imported ${result.accepted.length} contact${result.accepted.length === 1 ? "" : "s"}.` +
          (result.rejected.length
            ? ` ${result.rejected.length} row${result.rejected.length === 1 ? "" : "s"} rejected.`
            : "")
      );
    } catch (cause) {
      setError(cause?.message || "Could not import contacts.");
    } finally {
      setBusy(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  return (
    <div className="section">
      <h2>Address book</h2>
      <p className="muted">
        Contacts stay in this browser. Only {activeNetwork?.name || activeNetworkId}{" "}
        contacts are shown here.
      </p>

      <form className="form" onSubmit={handleSubmit}>
        <h3>{editing ? `Edit ${editing.label}` : "Add contact"}</h3>
        <label className="label" htmlFor="contact-label">
          Label
        </label>
        <input
          id="contact-label"
          className="input"
          type="text"
          maxLength={MAX_CONTACT_LABEL}
          value={form.label}
          onChange={(event) => updateForm({ label: event.target.value })}
          required
        />
        <label className="label" htmlFor="contact-address">
          Address
        </label>
        <input
          id="contact-address"
          className="input"
          type="text"
          placeholder="G…, M…, C…, or name*domain"
          value={form.address}
          onChange={(event) => updateForm({ address: event.target.value })}
          required
        />
        {duplicatePreview && (
          <p className="muted" role="alert">
            This address is already saved as {duplicatePreview.label}.
          </p>
        )}
        {!duplicatePreview && relatedPreview.length > 0 && preview && (
          <p className="muted">
            Related to {relatedPreview.map((entry) => entry.label).join(", ")}:
            shares base account <AddressDisplay address={preview.baseAccount} />.
          </p>
        )}
        <label className="label" htmlFor="contact-memo-type">
          Default memo type
        </label>
        <select
          id="contact-memo-type"
          className="input"
          value={form.memoType}
          onChange={(event) => updateForm({ memoType: event.target.value })}
        >
          <option value="text">Text</option>
          <option value="id">ID</option>
          <option value="hash">Hash</option>
        </select>
        <label className="label" htmlFor="contact-memo">
          Default memo (optional)
        </label>
        <input
          id="contact-memo"
          className="input"
          type="text"
          maxLength={MAX_CONTACT_MEMO}
          value={form.memo}
          onChange={(event) => updateForm({ memo: event.target.value })}
        />
        <label className="label" htmlFor="contact-note">
          Note (optional)
        </label>
        <textarea
          id="contact-note"
          className="input"
          maxLength={MAX_CONTACT_NOTE}
          rows={2}
          value={form.note}
          onChange={(event) => updateForm({ note: event.target.value })}
        />
        <div className="section__row">
          <button className="btn btn--primary" type="submit" disabled={busy}>
            {editing ? "Save changes" : "Add contact"}
          </button>
          {editing && (
            <button
              className="btn btn--ghost"
              type="button"
              onClick={resetForm}
              disabled={busy}
            >
              Cancel edit
            </button>
          )}
        </div>
      </form>

      {error && (
        <p className="muted" role="alert">
          {error}
        </p>
      )}
      {notice && <p className="muted" role="status">{notice}</p>}

      <div className="section">
        <h3>Saved contacts ({contacts.length})</h3>
        <div className="section__row">
          <label className="label" htmlFor="contact-search">
            Search
          </label>
          <input
            id="contact-search"
            className="input"
            type="text"
            placeholder="Label or address prefix"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <label className="label" htmlFor="contact-sort">
            Sort
          </label>
          <select
            id="contact-sort"
            className="input"
            value={sortBy}
            onChange={(event) => setSortBy(event.target.value)}
          >
            <option value="label">Label</option>
            <option value="address">Address</option>
            <option value="created">Created</option>
            <option value="updated">Updated</option>
          </select>
        </div>

        {sortedGroups.length === 0 ? (
          <p className="muted">
            {contacts.length === 0
              ? "No contacts on this network yet."
              : "No contacts match."}
          </p>
        ) : (
          sortedGroups.map((group) => (
            <div className="info-box" key={group.baseAccount}>
              <h4>
                Base account <AddressDisplay address={group.baseAccount} />
                {group.related && (
                  <span className="muted"> · Related entries share this account</span>
                )}
              </h4>
              <ul className="balance-list">
                {group.contacts.map((contact) => (
                  <li key={contactIdentity(contact)}>
                    <p>
                      <strong>{contact.label}</strong>{" "}
                      <span className="muted">({contact.kind})</span>
                    </p>
                    <p>
                      <code>{contact.address}</code>
                      {contact.muxedId && (
                        <span className="muted"> · muxed id {contact.muxedId}</span>
                      )}
                    </p>
                    {contact.kind === "federation" && (
                      <p className="muted">
                        Resolved to <code>{contact.resolvedAddress}</code>
                        {contact.resolvedAt
                          ? ` at ${contact.resolvedAt}`
                          : ""}
                      </p>
                    )}
                    {contact.memo && (
                      <p className="muted">
                        Default {contact.memoType} memo: {contact.memo}
                      </p>
                    )}
                    {contact.note && <p className="muted">{contact.note}</p>}
                    <div className="section__row">
                      <button
                        className="btn btn--secondary btn--sm"
                        type="button"
                        onClick={() => startEdit(contact)}
                        disabled={busy}
                      >
                        Edit
                      </button>
                      <button
                        className="btn btn--ghost btn--sm"
                        type="button"
                        onClick={() => void handleDelete(contact)}
                        disabled={busy}
                      >
                        Delete
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          ))
        )}
      </div>

      <div className="section">
        <h3>Export and import</h3>
        <p className="muted">
          JSON and CSV files use the same row rules. Rejected rows are listed
          below with a reason.
        </p>
        <div className="section__row">
          <button
            className="btn btn--secondary btn--sm"
            type="button"
            onClick={exportJson}
          >
            Export JSON
          </button>
          <button
            className="btn btn--secondary btn--sm"
            type="button"
            onClick={exportCsv}
          >
            Export CSV
          </button>
          <label className="label" htmlFor="contact-import">
            Import JSON or CSV
          </label>
          <input
            id="contact-import"
            ref={fileInputRef}
            className="input"
            type="file"
            accept=".json,.csv,application/json,text/csv"
            onChange={(event) => void handleImport(event)}
            disabled={busy}
          />
        </div>
        {rejected.length > 0 && (
          <div className="info-box" role="alert">
            <h4>Rejected rows</h4>
            <ul className="balance-list">
              {rejected.map((item, index) => (
                <li key={`${item.index ?? index}-${index}`}>
                  Row {item.line ?? (item.index ?? index) + 1}: {item.reason}
                  {item.row !== undefined && (
                    <>
                      {" "}
                      <code>{JSON.stringify(item.row)}</code>
                    </>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}
