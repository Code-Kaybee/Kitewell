import { useEffect, useState } from "react";
import { formatAge } from "./accountSnapshot";
import { actionBlockReason } from "./connectivity";
import { applyWaitingUpdate, dismissUpdate } from "./offlineShell";

/** Small badge for the header. */
export function ConnectivityBadge({ phase }) {
  if (phase === "online") return null;
  return (
    <span className="eyebrow connectivity-badge" role="status">
      {phase === "syncing" ? "Reconnecting…" : "Offline"}
    </span>
  );
}

/** Says why actions are unavailable, and shows the saved account while offline. */
/** Re-renders every minute while `active`, so "5 minutes ago" keeps moving. */
function useTick(active) {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!active) return undefined;
    const timer = setInterval(() => setTick((tick) => tick + 1), 60_000);
    return () => clearInterval(timer);
  }, [active]);
}

export function OfflineNotice({ phase, tab, snapshot, networkLabel, now }) {
  useTick(phase === "offline");
  if (phase === "online") return null;
  const reason = actionBlockReason(phase, tab);
  return (
    <div className="info-box info-box--warning offline-notice">
      <p role="status">
        {reason || (phase === "syncing"
          ? "Back online. Refreshing your data."
          : "Offline. Only tools that need no network are available on this tab.")}
      </p>
      {phase === "offline" && <OfflineSnapshot snapshot={snapshot} networkLabel={networkLabel} now={now} />}
    </div>
  );
}

export function OfflineSnapshot({ snapshot, networkLabel, now }) {
  if (!snapshot) {
    return <p className="muted">No saved account data for {networkLabel} in this browser yet.</p>;
  }
  return (
    <section aria-labelledby="offline-snapshot-title">
      <h2 id="offline-snapshot-title" className="eyebrow">Saved account (read-only)</h2>
      <p className="muted">
        <code>{snapshot.address}</code> on {networkLabel}, saved{" "}
        <time dateTime={snapshot.savedAt}>{formatAge(snapshot.savedAt, now)}</time>. It may be out of date.
      </p>
      {snapshot.balances.length === 0 ? (
        <p className="muted">This account had no balances when it was saved.</p>
      ) : (
        <table className="table">
          <caption className="sr-only">Balances saved {formatAge(snapshot.savedAt, now)}</caption>
          <thead>
            <tr><th scope="col">Asset</th><th scope="col">Balance</th></tr>
          </thead>
          <tbody>
            {snapshot.balances.map((row) => (
              <tr key={`${row.code}:${row.issuer ?? "native"}`}>
                <td>{row.code}</td>
                <td>{row.balance}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

/** Shown when a new release is waiting. Nothing happens until the user answers. */
export function UpdatePrompt({ ready, onUpdate = applyWaitingUpdate, onLater = dismissUpdate }) {
  if (!ready) return null;
  return (
    <div className="info-box update-prompt" role="status">
      <p>A new version of Kitewell is ready. Updating reloads the page, so finish what you are doing first.</p>
      <div className="section__row">
        <button className="btn btn--sm" type="button" onClick={onUpdate}>Update now</button>
        <button className="btn btn--secondary btn--sm" type="button" onClick={onLater}>Later</button>
      </div>
    </div>
  );
}
