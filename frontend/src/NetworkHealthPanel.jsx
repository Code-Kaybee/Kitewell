import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  createNetworkHealthMonitor,
  LEDGER_LAG_THRESHOLD,
  SECONDS_LAG_THRESHOLD,
} from "./networkHealth";
import {
  closeNetworkHealth,
  isNetworkHealthOpen,
  subscribeNetworkHealth,
  toggleNetworkHealth,
} from "./networkHealthPanelStore";

const STATE_LABELS = {
  current: "Current",
  lagging: "Lagging",
  unreachable: "Unreachable",
};

function formatLedger(value) {
  return Number.isFinite(value) ? `#${value}` : "—";
}

function formatTime(value) {
  if (!value) return "—";
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString().replace("T", " ").replace("Z", " UTC") : "—";
}

function formatLatency(value) {
  return Number.isFinite(value) ? `${value} ms` : "—";
}

/**
 * Header popover comparing Horizon, Soroban RPC and backend health (#832).
 *
 * Probes run only while the popover is open. The monitor stops polling when
 * the document is hidden and is disposed on unmount, so a closed tab or a
 * closed panel leaves no timer behind.
 */
export default function NetworkHealthPanel({
  network,
  backendBase,
  monitor: injectedMonitor,
  defaultOpen = false,
}) {
  const [open, setOpen] = useState(() => defaultOpen || isNetworkHealthOpen());
  const monitor = useMemo(
    () => injectedMonitor ?? createNetworkHealthMonitor(),
    [injectedMonitor]
  );
  const snapshot = useSyncExternalStore(monitor.subscribe, monitor.getState, monitor.getState);
  const networkKey = network?.id ?? null;

  useEffect(() => subscribeNetworkHealth(setOpen), []);

  useEffect(() => {
    if (!open) {
      monitor.stop();
      return undefined;
    }
    monitor.start({ network, backendBase });
    return () => monitor.stop();
  }, [open, network, backendBase, monitor]);

  const report = snapshot.report;
  const sources = report?.sources ?? [];

  return (
    <div className="network-health">
      <button
        type="button"
        className="btn btn--secondary btn--sm network-health__trigger"
        aria-expanded={open}
        aria-controls="network-health-panel"
        onClick={() => {
          if (open) {
            closeNetworkHealth();
            setOpen(false);
          } else {
            toggleNetworkHealth();
            setOpen(true);
          }
        }}
      >
        Network health
      </button>
      {open && (
        <section
          id="network-health-panel"
          className="network-health__panel"
          aria-label="Network health"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              closeNetworkHealth();
              setOpen(false);
            }
          }}
        >
          <div className="section__row network-health__heading">
            <h2>Network health</h2>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => {
                closeNetworkHealth();
                setOpen(false);
              }}
            >
              Close
            </button>
          </div>
          <p className="muted">
            Lagging means at least {LEDGER_LAG_THRESHOLD} ledgers or {SECONDS_LAG_THRESHOLD} seconds
            behind the newest source. Seconds compare ledger close times with each other, not with
            this browser&apos;s clock.
          </p>
          {snapshot.status === "error" && (
            <p className="info-box info-box--warning" role="alert">
              {snapshot.error || "Network health could not be checked."}
            </p>
          )}
          {sources.length === 0 ? (
            <p className="muted" role="status">
              {snapshot.status === "probing" || snapshot.status === "refreshing"
                ? "Checking Horizon, Soroban RPC and the backend…"
                : "No network health data yet."}
            </p>
          ) : (
            <div className="network-health__scroll">
            <table className="table network-health__table">
              <caption className="sr-only">
                Horizon, Soroban RPC and backend ledger health for {network?.label ?? networkKey ?? "this network"}
              </caption>
              <thead>
                <tr>
                  <th scope="col">Source</th>
                  <th scope="col">Latest ledger</th>
                  <th scope="col">Closed</th>
                  <th scope="col">Latency</th>
                  <th scope="col">State</th>
                  <th scope="col">Reason</th>
                </tr>
              </thead>
              <tbody>
                {sources.map((source) => (
                  <tr key={source.id} className={`network-health__row network-health__row--${source.state}`}>
                    <th scope="row">{source.label}</th>
                    <td>{formatLedger(source.latestLedger)}</td>
                    <td>{formatTime(source.closedAt)}</td>
                    <td>{formatLatency(source.latencyMs)}</td>
                    <td>
                      <span className={`status-pill status-pill--${source.state}`}>
                        {STATE_LABELS[source.state] ?? source.state}
                      </span>
                    </td>
                    <td>{source.failureReason || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          )}
          <p className="muted">
            Probes pause while this tab is hidden. Nothing is selected or switched automatically.
          </p>
        </section>
      )}
    </div>
  );
}
