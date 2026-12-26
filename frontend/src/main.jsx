/* eslint-disable react-refresh/only-export-components */
// Must be the first import: the Stellar SDK expects a global Buffer.
import "./bufferPolyfill";
import { StrictMode, lazy, Suspense, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/dm-sans/opsz.css";
import "@fontsource-variable/dm-sans/opsz-italic.css";
import "@fontsource-variable/syne/index.css";
import "./App.css";
import App from "./App.jsx";
import ErrorBoundary, { PanelSkeleton } from "./ErrorBoundary.jsx";
import StorageFallbackNotice from "./StorageFallbackNotice.jsx";
import { reloadNetworkPreferences } from "./network";
import { persistentStore } from "./persistentStore";
import { enableDevelopmentWallet } from "./walletAdapter";
import { startOfflineShell } from "./offlineShell";
import { bestEffort, openPersistentStore } from "./startup";
import { capabilities } from "./capabilities";
import { globalErrorCollector } from "./diagnostics";


// Loaded only when the storage route is opened, so its bundle stays off the Lab path.
const BrowserStorageSettings = lazy(() => import("./BrowserStorageSettings.jsx"));

function Kitewell({ storageFallback }) {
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
    <StorageFallbackNotice fallback={storageFallback} />
    <nav className="section__row" aria-label="Browser storage navigation">
      <a href={settings ? "#" : "#storage"}>{settings ? "Back to Kitewell" : "Browser storage"}</a>
    </nav>
    {settings ? (
      <Suspense fallback={<PanelSkeleton label="browser storage" />}>
        <BrowserStorageSettings />
      </Suspense>
    ) : <App />}
  </>;
}

// Development serves fresh modules from memory, so a worker there would only serve stale ones.
if (import.meta.env.PROD) void startOfflineShell();

const root = createRoot(document.getElementById("root"));

function renderApp(storageFallback, networkId) {
  root.render(
    <StrictMode>
      <ErrorBoundary name="Kitewell application" networkId={networkId}>
        <Kitewell storageFallback={storageFallback} />
      </ErrorBoundary>
    </StrictMode>
  );
}

async function bootstrap() {
  globalErrorCollector.start();
  // A refused IndexedDB must not stop the app: the store keeps working in memory.
  const storageFallback = await openPersistentStore(persistentStore);
  await bestEffort(enableDevelopmentWallet);
  const networkId = reloadNetworkPreferences();
  void capabilities.refresh({ networkId }).catch(() => {});
  renderApp(storageFallback, networkId);
}

bootstrap().catch((error) => {
  try {
    globalErrorCollector.record("startup", error);
  } catch {
    // Diagnostics are best-effort.
  }
  // Even an unexpected startup failure still renders a recoverable shell.
  renderApp(true, null);
});
