import { useState } from "react";
import { describePendingAction, pendingActionRowState } from "./pendingActionRow";

const ROLE_OPTIONS = ["Admin", "Pauser", "Moderator"];
const REASON_OPTIONS = [
  { value: "1", label: "Spam" },
  { value: "2", label: "Abuse" },
  { value: "3", label: "Impersonation" },
  { value: "4", label: "Other" },
];

export default function LabAdminPanel({
  adminState,
  publicKey,
  paused,
  proposeAdminForm,
  setProposeAdminForm,
  onProposeAdmin,
  onAcceptAdmin,
  onSetPaused,
  onGrantRole,
  onRevokeRole,
  onExecuteAction,
  onCancelAction,
  onModerateRemove,
  onLiftBlock,
  onLookupBuilder,
  loading,
  Spinner,
}) {
  const [grantForm, setGrantForm] = useState({ address: "", role: "Pauser" });
  const [revokeForm, setRevokeForm] = useState({ address: "", role: "Pauser" });
  const [removeForm, setRemoveForm] = useState({ address: "", reason: "1" });
  const [liftForm, setLiftForm] = useState({ address: "" });
  const [removeConfirm, setRemoveConfirm] = useState(null);
  const [liftConfirm, setLiftConfirm] = useState(null);
  const [lookupError, setLookupError] = useState("");

  if (!adminState) return null;

  const roles = Array.isArray(adminState.roles) ? adminState.roles : [];
  const isAdmin = Boolean(
    publicKey &&
      (roles.includes("Admin") ||
        (adminState.admin && publicKey === adminState.admin))
  );
  const isPauser = Boolean(publicKey && (isAdmin || roles.includes("Pauser")));
  const pendingActions = Array.isArray(adminState.pendingActions)
    ? adminState.pendingActions
    : [];
  const ledgerSeq = adminState.ledgerSeq;
  const isModerator = Boolean(publicKey && roles.includes("Moderator"));
  const canLift = Boolean(publicKey && (isAdmin || isModerator));

  const reviewRemove = async (event) => {
    event.preventDefault();
    setLookupError("");
    const address = removeForm.address.trim();
    if (!address) {
      setLookupError("Enter a builder address to remove.");
      return;
    }
    let name = null;
    let registered = false;
    if (typeof onLookupBuilder === "function") {
      try {
        const lookup = await onLookupBuilder(address);
        name = lookup?.name ?? null;
        registered = Boolean(lookup?.registered);
      } catch (err) {
        setLookupError(err.message || "Could not read the builder name.");
        return;
      }
    }
    setRemoveConfirm({
      address,
      reason: Number(removeForm.reason) || 1,
      name,
      registered,
    });
  };

  const reviewLift = async (event) => {
    event.preventDefault();
    setLookupError("");
    const address = liftForm.address.trim();
    if (!address) {
      setLookupError("Enter an address to lift the block.");
      return;
    }
    let name = null;
    if (typeof onLookupBuilder === "function") {
      try {
        const lookup = await onLookupBuilder(address);
        name = lookup?.name ?? null;
      } catch (err) {
        setLookupError(err.message || "Could not read the builder name.");
        return;
      }
    }
    setLiftConfirm({ address, name });
  };

  return (
    <div className="info-box">
      <span className="eyebrow">Admin</span>
      <div style={{ marginBottom: 12 }}>
        <span className="metadata-label">Current admin</span>
        <code style={{ display: "block", marginTop: 4, overflowWrap: "anywhere" }}>
          {adminState.admin || "Unset"}
        </code>
      </div>
      <p className="muted">
        {!adminState.admin
          ? "The contract admin is unset."
          : !publicKey
            ? "Connect a wallet to check whether it is the admin."
            : isAdmin
              ? "Connected wallet is the contract admin."
              : "Connected wallet is not the contract admin."}
      </p>
      {publicKey && (
        <div style={{ marginBottom: 12 }}>
          <span className="metadata-label">Connected wallet roles</span>
          <p className="muted" style={{ marginTop: 4 }}>
            {roles.length > 0 ? roles.join(", ") : "None"}
          </p>
        </div>
      )}
      {pendingActions.length > 0 && (
        <div style={{ marginBottom: 12 }}>
          <span className="metadata-label">Pending actions</span>
          {pendingActions.map((action) => {
            const row = pendingActionRowState(action, ledgerSeq);
            return (
              <div key={action.id} style={{ marginTop: 8 }}>
                <p className="muted" style={{ marginBottom: 4 }}>
                  #{action.id} {describePendingAction(action)} · {row.ledgersLeft}{" "}
                  ledgers left
                </p>
                <button
                  className="btn btn--primary"
                  type="button"
                  onClick={() => onExecuteAction?.(action.id)}
                  disabled={!row.canExecute || loading === `execute-${action.id}`}
                >
                  Execute
                </button>{" "}
                <button
                  className="btn btn--secondary"
                  type="button"
                  onClick={() => onCancelAction?.(action.id)}
                  disabled={
                    !isAdmin || !row.canCancel || loading === `cancel-${action.id}`
                  }
                >
                  Cancel
                </button>
              </div>
            );
          })}
        </div>
      )}
      {adminState.pendingAdmin && (
        <div style={{ marginBottom: 12 }}>
          <span className="metadata-label">Pending admin</span>
          <code style={{ display: "block", marginTop: 4, overflowWrap: "anywhere" }}>
            {adminState.pendingAdmin}
          </code>
        </div>
      )}
      {isPauser && (
        <div style={{ marginTop: 12 }}>
          <p className="muted" style={{ marginBottom: 8 }}>
            {paused
              ? "Registration is paused."
              : "Registration is open. Pausers can pause it."}
          </p>
          <button
            className="btn btn--secondary"
            type="button"
            onClick={() => onSetPaused?.(!paused)}
            disabled={loading === "set-paused"}
          >
            {loading === "set-paused" ? (
              <>
                <Spinner /> Updating…
              </>
            ) : paused ? (
              "Unpause registration"
            ) : (
              "Pause registration"
            )}
          </button>
        </div>
      )}
      {isAdmin && (
        <form onSubmit={onProposeAdmin} style={{ marginTop: 12 }}>
          <label className="label" htmlFor="propose-admin-address">
            Propose successor admin
          </label>
          <input
            id="propose-admin-address"
            className="input"
            placeholder="G… address"
            value={proposeAdminForm.address}
            onChange={(event) =>
              setProposeAdminForm({ address: event.target.value })
            }
          />
          <button
            className="btn btn--primary"
            type="submit"
            disabled={loading === "propose-admin"}
          >
            {loading === "propose-admin" ? (
              <>
                <Spinner /> Proposing…
              </>
            ) : (
              "Propose admin"
            )}
          </button>
        </form>
      )}
      {isAdmin && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            onGrantRole?.(grantForm.address, grantForm.role);
          }}
          style={{ marginTop: 12 }}
        >
          <label className="label" htmlFor="grant-role-address">
            Grant role
          </label>
          <input
            id="grant-role-address"
            className="input"
            placeholder="G… or C… address"
            value={grantForm.address}
            onChange={(event) =>
              setGrantForm({ ...grantForm, address: event.target.value })
            }
          />
          <select
            className="input"
            aria-label="Role to grant"
            value={grantForm.role}
            onChange={(event) =>
              setGrantForm({ ...grantForm, role: event.target.value })
            }
          >
            {ROLE_OPTIONS.map((role) => (
              <option key={role} value={role}>
                {role}
              </option>
            ))}
          </select>
          <button
            className="btn btn--primary"
            type="submit"
            disabled={loading === "grant-role"}
          >
            {loading === "grant-role" ? (
              <>
                <Spinner /> Granting…
              </>
            ) : (
              "Grant role"
            )}
          </button>
        </form>
      )}
      {isAdmin && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            onRevokeRole?.(revokeForm.address, revokeForm.role);
          }}
          style={{ marginTop: 12 }}
        >
          <label className="label" htmlFor="revoke-role-address">
            Revoke role
          </label>
          <input
            id="revoke-role-address"
            className="input"
            placeholder="G… or C… address"
            value={revokeForm.address}
            onChange={(event) =>
              setRevokeForm({ ...revokeForm, address: event.target.value })
            }
          />
          <select
            className="input"
            aria-label="Role to revoke"
            value={revokeForm.role}
            onChange={(event) =>
              setRevokeForm({ ...revokeForm, role: event.target.value })
            }
          >
            {ROLE_OPTIONS.map((role) => (
              <option key={role} value={role}>
                {role}
              </option>
            ))}
          </select>
          <button
            className="btn btn--secondary"
            type="submit"
            disabled={loading === "revoke-role"}
          >
            {loading === "revoke-role" ? (
              <>
                <Spinner /> Revoking…
              </>
            ) : (
              "Revoke role"
            )}
          </button>
        </form>
      )}
      {lookupError && (
        <p className="muted" style={{ marginTop: 12 }}>
          {lookupError}
        </p>
      )}
      {isModerator && !removeConfirm && (
        <form onSubmit={reviewRemove} style={{ marginTop: 12 }}>
          <label className="label" htmlFor="moderate-remove-address">
            Remove builder
          </label>
          <input
            id="moderate-remove-address"
            className="input"
            placeholder="G… address"
            value={removeForm.address}
            onChange={(event) =>
              setRemoveForm({ ...removeForm, address: event.target.value })
            }
          />
          <select
            className="input"
            aria-label="Removal reason code"
            value={removeForm.reason}
            onChange={(event) =>
              setRemoveForm({ ...removeForm, reason: event.target.value })
            }
          >
            {REASON_OPTIONS.map((reason) => (
              <option key={reason.value} value={reason.value}>
                {reason.value} · {reason.label}
              </option>
            ))}
          </select>
          <button
            className="btn btn--secondary"
            type="submit"
            disabled={loading === "moderate-remove"}
          >
            Review removal
          </button>
        </form>
      )}
      {isModerator && removeConfirm && (
        <div style={{ marginTop: 12 }}>
          <p className="muted" style={{ marginBottom: 8 }}>
            Remove{" "}
            {removeConfirm.registered && removeConfirm.name
              ? removeConfirm.name
              : "this address"}{" "}
            ({removeConfirm.address}) with reason {removeConfirm.reason}?
            Current name: {removeConfirm.name || "not registered"}.
          </p>
          <button
            className="btn btn--secondary"
            type="button"
            onClick={() => {
              onModerateRemove?.(removeConfirm.address, removeConfirm.reason);
              setRemoveConfirm(null);
            }}
            disabled={loading === "moderate-remove"}
          >
            {loading === "moderate-remove" ? (
              <>
                <Spinner /> Removing…
              </>
            ) : (
              "Confirm removal"
            )}
          </button>
          <button
            className="btn btn--secondary"
            type="button"
            onClick={() => setRemoveConfirm(null)}
            style={{ marginLeft: 8 }}
          >
            Cancel
          </button>
        </div>
      )}
      {canLift && !liftConfirm && (
        <form onSubmit={reviewLift} style={{ marginTop: 12 }}>
          <label className="label" htmlFor="lift-block-address">
            Lift block
          </label>
          <input
            id="lift-block-address"
            className="input"
            placeholder="G… address"
            value={liftForm.address}
            onChange={(event) => setLiftForm({ address: event.target.value })}
          />
          <button
            className="btn btn--secondary"
            type="submit"
            disabled={loading === "lift-block"}
          >
            Review lift
          </button>
        </form>
      )}
      {canLift && liftConfirm && (
        <div style={{ marginTop: 12 }}>
          <p className="muted" style={{ marginBottom: 8 }}>
            Lift the block on {liftConfirm.address}? Current name:{" "}
            {liftConfirm.name || "not registered"}.
          </p>
          <button
            className="btn btn--secondary"
            type="button"
            onClick={() => {
              onLiftBlock?.(liftConfirm.address);
              setLiftConfirm(null);
            }}
            disabled={loading === "lift-block"}
          >
            {loading === "lift-block" ? (
              <>
                <Spinner /> Lifting…
              </>
            ) : (
              "Confirm lift"
            )}
          </button>
          <button
            className="btn btn--secondary"
            type="button"
            onClick={() => setLiftConfirm(null)}
            style={{ marginLeft: 8 }}
          >
            Cancel
          </button>
        </div>
      )}
      {publicKey && publicKey === adminState.pendingAdmin && (
        <div style={{ marginTop: 12 }}>
          <p className="muted" style={{ marginBottom: 8 }}>
            You are the pending admin. Accept to become the live admin.
          </p>
          <button
            className="btn btn--primary"
            type="button"
            onClick={onAcceptAdmin}
            disabled={loading === "accept-admin"}
          >
            {loading === "accept-admin" ? (
              <>
                <Spinner /> Accepting…
              </>
            ) : (
              "Accept admin"
            )}
          </button>
        </div>
      )}
    </div>
  );
}
