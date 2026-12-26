import { useCallback, useEffect, useRef, useState } from "react";
import {
  ALERT_RULES,
  alertLivePoliteness,
  createAlertEngine,
  evaluateLowBalance,
  loadAlertSettings,
  loadAlerts,
  markAllRead,
  maybeNotify,
  requestNotificationPermission,
  saveAlertSettings,
  saveAlerts,
  unreadCount,
} from "./alertRules";
import { getAccountEffects, streamAccountEffects } from "./stellar";
import { explorerTxUrl } from "./stellar";

/**
 * Notification centre (#775): badge opener, alert list with read state,
 * per-rule switches and thresholds, mark-all-read, optional browser
 * notifications (explicit opt-in, hidden-page only), and polite /
 * assertive live-region announcements. Works from the effects stream
 * and, without it, from effects loaded on demand.
 */
export function NotificationCentre({
  publicKey,
  networkId,
  ownTxHashes = [],
  nativeBalance,
  minimumBalance,
  onNavigate,
}) {
  const [open, setOpen] = useState(false);
  const [alerts, setAlerts] = useState([]);
  const [settings, setSettings] = useState(null);
  const [announcement, setAnnouncement] = useState({ polite: "", assertive: "" });
  const engineRef = useRef(null);
  const ownTxRef = useRef(ownTxHashes);
  useEffect(() => {
    ownTxRef.current = ownTxHashes;
  }, [ownTxHashes]);

  useEffect(() => {
    // Sync persisted alerts/settings for the connected account.
    /* eslint-disable react-hooks/set-state-in-effect */
    if (!publicKey) {
      setAlerts([]);
      setSettings(null);
      engineRef.current = null;
      return;
    }
    const loadedSettings = loadAlertSettings(networkId, publicKey);
    const loadedAlerts = loadAlerts(networkId, publicKey);
    setSettings(loadedSettings);
    setAlerts(loadedAlerts);
    engineRef.current = createAlertEngine(
      loadedSettings,
      loadedAlerts.map((alert) => alert.token).filter(Boolean)
    );
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [publicKey, networkId]);

  const ingest = useCallback(
    (effects) => {
      if (!engineRef.current || !publicKey) return;
      const fresh = engineRef.current.ingest(effects, {
        account: publicKey,
        ownTxHashes: ownTxRef.current,
      });
      if (fresh.length === 0) return;
      setAlerts((current) => {
        const next = saveAlerts(networkId, publicKey, [...fresh, ...current]);
        return next;
      });
      const latest = fresh[0];
      setAnnouncement((current) => ({
        ...current,
        [alertLivePoliteness(latest)]: latest.description,
      }));
      if (settings) {
        fresh.forEach((alert) => maybeNotify(alert, settings));
      }
    },
    [publicKey, networkId, settings]
  );

  // Streamed effects (self-contained source until #770 lands).
  useEffect(() => {
    if (!publicKey) return undefined;
    let close = () => {};
    try {
      close = streamAccountEffects(publicKey, (effect) => ingest([effect]));
    } catch {
      /* on-demand loading below still works */
    }
    return () => close();
  }, [publicKey, ingest]);

  // Low-balance rule from current balances.
  useEffect(() => {
    if (!publicKey || !settings || nativeBalance == null || minimumBalance == null) {
      return;
    }
    const alert = evaluateLowBalance({ nativeBalance, minimumBalance }, settings);
    if (!alert) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setAlerts((current) => {
      if (current.some((a) => a.id === alert.id && !a.read)) return current;
      return saveAlerts(networkId, publicKey, [alert, ...current]);
    });
  }, [publicKey, networkId, settings, nativeBalance, minimumBalance]);

  const loadOnDemand = async () => {
    if (!publicKey) return;
    const effects = await getAccountEffects(publicKey).catch(() => []);
    // Oldest first so grouping/order read naturally.
    ingest([...effects].reverse());
  };

  const updateSettings = (next) => {
    setSettings(next);
    engineRef.current?.setSettings(next);
    if (publicKey) saveAlertSettings(networkId, publicKey, next);
  };

  const enableBrowserNotifications = async () => {
    const permission = await requestNotificationPermission();
    if (permission === "granted" && settings) {
      updateSettings({ ...settings, browserNotifications: true });
    }
  };

  const badge = unreadCount(alerts);

  return (
    <div className="notification-centre">
      <button
        type="button"
        className="btn btn--secondary btn--sm"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        Alerts{badge > 0 ? ` (${badge} unread)` : ""}
      </button>
      <div aria-live="polite" className="visually-hidden">
        {announcement.polite}
      </div>
      <div aria-live="assertive" className="visually-hidden">
        {announcement.assertive}
      </div>
      {open && (
        <div className="section">
          <h3 className="subhead">Notification centre</h3>
          {!publicKey ? (
            <p className="muted">Connect Freighter to see account alerts.</p>
          ) : (
            <>
              <div className="section__actions">
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={loadOnDemand}
                >
                  Check recent effects
                </button>{" "}
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={() =>
                    setAlerts((current) =>
                      saveAlerts(networkId, publicKey, markAllRead(current))
                    )
                  }
                >
                  Mark all read
                </button>
              </div>
              {alerts.length === 0 ? (
                <p className="muted">No alerts yet.</p>
              ) : (
                <ul className="balance-list">
                  {alerts.map((alert) => (
                    <li key={alert.id} className="balance-row">
                      <div>
                        <strong>{alert.read ? "" : "● "}{alert.severity}</strong>{" "}
                        <span>{alert.description}</span>{" "}
                        {alert.ownTransaction && (
                          <span className="muted">(your transaction)</span>
                        )}{" "}
                        {alert.txHash && (
                          <a
                            href={explorerTxUrl(alert.txHash)}
                            target="_blank"
                            rel="noreferrer"
                          >
                            transaction
                          </a>
                        )}{" "}
                        {onNavigate && (
                          <button
                            type="button"
                            className="btn btn--secondary btn--sm"
                            onClick={() => onNavigate(alert.tab)}
                          >
                            Open {alert.tab}
                          </button>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              {settings && (
                <fieldset className="section">
                  <legend>Alert rules</legend>
                  {ALERT_RULES.map((rule) => (
                    <label key={rule.id} className="label">
                      <input
                        type="checkbox"
                        checked={settings.enabled[rule.id] !== false}
                        onChange={(event) =>
                          updateSettings({
                            ...settings,
                            enabled: {
                              ...settings.enabled,
                              [rule.id]: event.target.checked,
                            },
                          })
                        }
                      />{" "}
                      {rule.label}
                    </label>
                  ))}
                  <label className="label">
                    Large incoming threshold
                    <input
                      className="input input--compact"
                      value={settings.largeIncomingThreshold}
                      onChange={(event) =>
                        updateSettings({
                          ...settings,
                          largeIncomingThreshold: event.target.value,
                        })
                      }
                    />
                  </label>
                  <label className="label">
                    Low-balance multiple of minimum
                    <input
                      className="input input--compact"
                      value={settings.lowBalanceMultiple}
                      onChange={(event) =>
                        updateSettings({
                          ...settings,
                          lowBalanceMultiple: event.target.value,
                        })
                      }
                    />
                  </label>
                  <label className="label">
                    <input
                      type="checkbox"
                      checked={settings.notificationDetails}
                      onChange={(event) =>
                        updateSettings({
                          ...settings,
                          notificationDetails: event.target.checked,
                        })
                      }
                    />{" "}
                    Include amounts in browser notifications
                  </label>
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    onClick={enableBrowserNotifications}
                  >
                    {settings.browserNotifications
                      ? "Browser notifications on"
                      : "Enable browser notifications"}
                  </button>
                </fieldset>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
