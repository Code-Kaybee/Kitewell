import { useMemo, useState } from "react";
import { resolveFederationAddress } from "./stellar.js";
import {
  contactDestinationValue,
  contactIdentity,
  filterContacts,
  sortContacts,
} from "./contactValidation.js";
import { resolvePickedContact } from "./contacts.js";
import { useContacts } from "./useContacts.js";
import AddressDisplay from "./AddressDisplay.jsx";

/**
 * Shared destination input with address-book picker.
 *
 * Typing works as before. The Contacts button opens a list filtered by label
 * or address prefix. Picking a contact fills the destination and fills its
 * default memo through onSelect(destination, contact). For a federation
 * contact whose resolution changed, both addresses are shown and the user
 * must choose before the new one is used.
 */
export default function DestinationPicker({
  id,
  label,
  value,
  onChange,
  onSelect,
  onContactUpdate,
  contacts,
  networkId = "TESTNET",
  network = null,
  placeholder = "G…, M…, C…, or name*domain",
  required = false,
  disabled = false,
  inputClassName = "input",
  showLabel = true,
  resolveFederation = resolveFederationAddress,
  now = Date.now,
}) {
  const storedContacts = useContacts(networkId, network);
  const list = Array.isArray(contacts) ? contacts : storedContacts;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [pendingResolution, setPendingResolution] = useState(null);
  const [error, setError] = useState("");
  const [checkingId, setCheckingId] = useState("");

  const filtered = useMemo(
    () => sortContacts(filterContacts(list, query), "label"),
    [list, query]
  );

  function commit(destination, contact) {
    setError("");
    setPendingResolution(null);
    setOpen(false);
    setQuery("");
    if (onSelect) onSelect(destination, contact);
    else onChange?.(destination);
  }

  async function pick(contact) {
    setError("");
    if (contact.kind !== "federation") {
      commit(contactDestinationValue(contact), contact);
      return;
    }
    setCheckingId(contactIdentity(contact));
    try {
      const result = await resolvePickedContact(contact, {
        resolveFederation,
        now: now(),
      });
      if (result.status === "changed") {
        setPendingResolution(result);
        return;
      }
      commit(result.destination, contact);
    } catch (cause) {
      setError(cause?.message || "Could not check the federation address.");
    } finally {
      setCheckingId("");
    }
  }

  function useNewResolution() {
    const pending = pendingResolution;
    if (!pending) return;
    onContactUpdate?.(pending.updatedContact);
    commit(pending.currentAddress, pending.updatedContact);
  }

  const memoHint = (contact) =>
    contact.memo
      ? `Fills ${contact.memoType} memo: ${contact.memo}`
      : "No default memo";

  return (
    <div className="destination-picker">
      {showLabel && label && (
        <label className="label" htmlFor={id}>
          {label}
        </label>
      )}
      <div className="section__row">
        <input
          id={id}
          className={inputClassName}
          type="text"
          placeholder={placeholder}
          value={value}
          onChange={(event) => onChange?.(event.target.value)}
          required={required}
          disabled={disabled}
        />
        <button
          type="button"
          className="btn btn--secondary btn--sm"
          onClick={() => {
            setOpen((current) => !current);
            setError("");
          }}
          disabled={disabled}
          aria-expanded={open}
          aria-controls={`${id}-contacts`}
        >
          {open ? "Close contacts" : "Contacts"}
        </button>
      </div>
      {open && (
        <div className="info-box" id={`${id}-contacts`}>
          <label className="label" htmlFor={`${id}-contact-filter`}>
            Filter contacts
          </label>
          <input
            id={`${id}-contact-filter`}
            className="input"
            type="text"
            placeholder="Label or address prefix"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            autoComplete="off"
          />
          {filtered.length === 0 ? (
            <p className="muted">
              {list.length === 0
                ? "No contacts on this network yet. Add one in Address book."
                : "No contacts match."}
            </p>
          ) : (
            <ul className="balance-list">
              {filtered.map((contact) => (
                <li key={contactIdentity(contact)}>
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    onClick={() => void pick(contact)}
                    disabled={checkingId === contactIdentity(contact)}
                  >
                    <strong>{contact.label}</strong>{" "}
                    <span className="muted">
                      ·{" "}
                      {contact.kind === "federation" && contact.resolvedAddress ? (
                        <>
                          {contact.address} →{" "}
                          <AddressDisplay
                            address={contact.resolvedAddress}
                            toggleable={false}
                          />
                        </>
                      ) : (
                        <AddressDisplay
                          address={contactDestinationValue(contact)}
                          toggleable={false}
                        />
                      )}
                      {contact.muxedId ? ` · muxed id ${contact.muxedId}` : ""}
                      {" · "}
                      {memoHint(contact)}
                      {contact.note ? ` · ${contact.note}` : ""}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {pendingResolution && (
        <div className="info-box" role="alert">
          <p>
            Federation resolution changed for {pendingResolution.contact.label} (
            {pendingResolution.contact.address}).
          </p>
          <p>
            Saved: <code>{pendingResolution.storedAddress}</code>
          </p>
          <p>
            Current: <code>{pendingResolution.currentAddress}</code>
          </p>
          <p className="muted">
            Confirm before using the new address.
          </p>
          <div className="section__row">
            <button
              type="button"
              className="btn btn--primary btn--sm"
              onClick={useNewResolution}
            >
              Use new address
            </button>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() =>
                commit(pendingResolution.storedAddress, pendingResolution.contact)
              }
            >
              Use saved address
            </button>
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => setPendingResolution(null)}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {error && (
        <p className="muted" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
