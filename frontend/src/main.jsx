/* eslint-disable react-refresh/only-export-components */
import { Buffer } from "buffer";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/dm-sans/opsz.css";
import "@fontsource-variable/dm-sans/opsz-italic.css";
import "@fontsource-variable/syne/index.css";
import "./App.css";
import App from "./App.jsx";
import BrowserStorageSettings from "./BrowserStorageSettings.jsx";
import { reloadNetworkPreferences } from "./network";
import { persistentStore } from "./persistentStore";
import { enableDevelopmentWallet } from "./walletAdapter";
import { startOfflineShell } from "./offlineShell";

globalThis.Buffer = Buffer;

function Kitewell() {
  const [settings, setSettings] = useState(window.location.hash === "#storage");
  useEffect(() => {
    const route = () => {
      reloadNetworkPreferences();
      setSettings(window.location.hash === "#storage");
    };
    window.addEventListener("hashchange", route);
    return () => window.removeEventListener("hashchange", route);
  }, []);
  return <>
    <nav className="section__row" aria-label="Browser storage navigation">
      <a href={settings ? "#" : "#storage"}>{settings ? "Back to Kitewell" : "Browser storage"}</a>
    </nav>
    {settings ? <BrowserStorageSettings /> : <App />}
  </>;
}

// Development serves fresh modules from memory, so a worker there would only serve stale ones.
if (import.meta.env.PROD) void startOfflineShell();

void Promise.all([persistentStore.open(), enableDevelopmentWallet()]).then(() => {
  reloadNetworkPreferences();
  createRoot(document.getElementById("root")).render(
    <StrictMode>
      <Kitewell />
    </StrictMode>
  );
});
