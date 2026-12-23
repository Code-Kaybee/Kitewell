import { useSyncExternalStore } from "react";

/**
 * Registers the service worker that keeps the app shell offline and tells the
 * page when a newer release is waiting. A waiting release is only applied when
 * the user asks, so a half-completed flow is never interrupted.
 */

let updateReady = false;
const listeners = new Set();
const setUpdateReady = (value) => {
  if (updateReady === value) return;
  updateReady = value;
  listeners.forEach((listener) => listener());
};

export const isUpdateReady = () => updateReady;

export function useUpdateReady() {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    () => updateReady,
    () => false,
  );
}

/**
 * @param {object} [options]
 * @param {string} [options.baseUrl] Site root, with the trailing slash (`/kitewell/`).
 * @param {object} [options.navigator]
 * @param {{ reload: Function }} [options.location]
 * @param {{ addEventListener: Function }} [options.document]
 * @returns {Promise<{ applyUpdate: () => void } | null>} null where workers are unavailable.
 */
export async function registerOfflineShell({
  baseUrl = import.meta.env.BASE_URL,
  navigator: nav = globalThis.navigator,
  location = globalThis.location,
  document: doc = globalThis.document,
} = {}) {
  const container = nav?.serviceWorker;
  if (!container) return null;

  let registration;
  try {
    registration = await container.register(`${baseUrl}sw.js`, { scope: baseUrl, updateViaCache: "none" });
  } catch {
    // Private modes and locked-down browsers refuse workers; the Lab works online as before.
    return null;
  }

  // Only a page that already has a worker is being updated; the first install is not an update.
  const announce = (worker) => {
    if (worker && container.controller) setUpdateReady(true);
  };
  announce(registration.waiting);
  registration.addEventListener("updatefound", () => {
    const worker = registration.installing;
    worker?.addEventListener("statechange", () => {
      if (worker.state === "installed") announce(worker);
    });
  });

  // A tab that stays open for days still finds out about a new release.
  doc?.addEventListener?.("visibilitychange", () => {
    if (doc.visibilityState === "visible") registration.update().catch(() => {});
  });

  return {
    applyUpdate() {
      const waiting = registration.waiting;
      if (!waiting) return;
      container.addEventListener("controllerchange", () => location.reload(), { once: true });
      waiting.postMessage({ type: "SKIP_WAITING" });
    },
  };
}

let applyUpdate = () => {};

/** Called once at startup, in production builds only. */
export function startOfflineShell(options) {
  return registerOfflineShell(options).then((shell) => {
    if (shell) applyUpdate = shell.applyUpdate;
    return shell;
  });
}

export const applyWaitingUpdate = () => applyUpdate();
export const dismissUpdate = () => setUpdateReady(false);
