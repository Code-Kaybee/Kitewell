import { useEffect, useState } from "react";
import { persistentStore } from "./persistentStore";

/**
 * Says plainly that settings and history are not being saved when the browser
 * refused IndexedDB and the store fell back to memory for this tab.
 */
export default function StorageFallbackNotice({ fallback = false, store = persistentStore }) {
  const [message, setMessage] = useState(() => {
    try {
      return store.message();
    } catch {
      return "";
    }
  });

  useEffect(() => {
    if (!store?.subscribe) return undefined;
    return store.subscribe(() => {
      try {
        setMessage(store.message());
      } catch {
        setMessage("");
      }
    });
  }, [store]);

  if (!fallback) return null;

  return (
    <div className="info-box info-box--warning storage-fallback-notice" role="status">
      <span className="eyebrow">Settings are not saved</span>
      <p>
        This browser blocked IndexedDB, so Kitewell is running in memory for this tab.
        Your settings, saved network and transaction history will not persist after a reload.
      </p>
      {message && <p className="muted">{message}</p>}
    </div>
  );
}
