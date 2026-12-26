import { shortenAddress } from "./addressFormat";

/**
 * Displays SEP-29 `config.memo_required` check status for a destination and
 * renders the explicit, separately labelled confirmation control required to
 * continue without a memo when one is required.
 */
export default function MemoRequiredNotice({
  idPrefix,
  check,
  checking = false,
  hasMemo = false,
  canAddMemo = false,
  confirmedWithoutMemo = false,
  onConfirmChange,
}) {
  if (checking && !check) {
    return (
      <p className="muted" role="status">
        Checking destination memo requirement (SEP-29)…
      </p>
    );
  }

  if (!check) return null;

  if (check.status === "required" && !hasMemo) {
    const checkboxId = `${idPrefix}-confirm-no-memo`;
    return (
      <div className="info-box info-box--warning" role="alert">
        <span className="eyebrow">Memo required (SEP-29)</span>
        <p>
          {check.isMuxed && check.accountId ? (
            <>
              The underlying account ({shortenAddress(check.accountId)}) for
              this muxed destination sets <code>config.memo_required</code> and
              requires a memo to credit incoming funds. Without a memo, your
              funds may not be credited.
            </>
          ) : (
            <>
              This destination sets <code>config.memo_required</code> and
              requires a memo to credit incoming funds. Without a memo, your
              funds may not be credited.
            </>
          )}
        </p>
        <p className="muted">
          {canAddMemo
            ? "Add a text, ID, or hash memo to continue, or explicitly confirm below to send without a memo."
            : "This form does not attach a memo. Explicitly confirm below only if you are sure you want to continue without one."}
        </p>
        <label className="memo-confirm" htmlFor={checkboxId}>
          <input
            id={checkboxId}
            type="checkbox"
            checked={confirmedWithoutMemo}
            onChange={(e) => onConfirmChange?.(e.target.checked)}
          />
          <span>
            Continue without a memo (I understand this destination requires a
            SEP-29 memo)
          </span>
        </label>
      </div>
    );
  }

  if (check.status === "required" && hasMemo) {
    return (
      <div className="info-box" role="status">
        <span className="eyebrow">Memo required (SEP-29)</span>
        <p className="muted">
          This destination sets <code>config.memo_required</code>. The memo you
          entered satisfies this requirement.
        </p>
      </div>
    );
  }

  if (
    check.status === "unknown" &&
    (check.reason === "not_found" || check.reason === "error")
  ) {
    return (
      <div className="info-box" role="status">
        <span className="eyebrow">Memo requirement unknown</span>
        <p className="muted">
          {check.reason === "not_found"
            ? "This destination account was not found on Horizon, so its SEP-29 memo requirement is unknown (not assumed optional)."
            : "Could not load this destination account from Horizon, so its SEP-29 memo requirement is unknown (not assumed optional)."}
        </p>
      </div>
    );
  }

  return null;
}
