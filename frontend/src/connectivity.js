import { useSyncExternalStore } from "react";

/**
 * App-wide connectivity. Two inputs: the browser's online/offline events and
 * requests that fail without any answer. An answer with an error status (a 500
 * from Horizon, a contract error) is an upstream problem, not a lost
 * connection, and never flips this state.
 *
 * Phases:
 *  - `online`   actions are available.
 *  - `offline`  the connection is gone; saved data is shown read-only.
 *  - `syncing`  the connection is back; data is refreshed once and pending
 *               submissions are reconciled before actions are enabled again.
 */

/** Tabs that only work on what is already on the page. */
export const OFFLINE_SAFE_TABS = ["Decode", "Muxed"];

export const OFFLINE_REASON =
  "You are offline. Building, signing and submitting are disabled until the connection is back.";

const NETWORK_FAILURE_MESSAGE = /failed to fetch|network ?error|load failed|networkerror|network request failed/i;

/** True when the browser says there is no connection. */
function browserOffline(navigatorLike) {
  return navigatorLike?.onLine === false;
}

/**
 * Sorts a failed request into:
 *  - `"offline"`  the browser is offline, or the request got no answer at all
 *  - `"upstream"` a server answered with an error status
 *  - `"other"`    anything else (validation, a thrown contract error, ...)
 */
export function classifyFailure(error, navigatorLike = globalThis.navigator) {
  if (browserOffline(navigatorLike)) return "offline";
  if (!error) return "other";
  const status = error.response?.status ?? error.status ?? error.statusCode;
  if (Number.isInteger(status) && status > 0) return "upstream";
  if (error.response) return "upstream";
  if (error.code === "ERR_NETWORK") return "offline";
  if ((error.name === "TypeError" || error.isAxiosError || error.name === "NetworkError" || error.name === "AxiosError") &&
    NETWORK_FAILURE_MESSAGE.test(String(error.message))) return "offline";
  if (error.message === "Network Error") return "offline";
  return "other";
}

/**
 * @param {object} [options]
 * @param {{ addEventListener: Function, removeEventListener: Function }} [options.target]
 * @param {{ onLine?: boolean }} [options.navigator]
 */
export function createConnectivity({ target = globalThis.window, navigator: navigatorLike = globalThis.navigator } = {}) {
  const listeners = new Set();
  let state = { phase: browserOffline(navigatorLike) ? "offline" : "online", reason: "" };
  const set = (phase, reason = "") => {
    if (state.phase === phase && state.reason === reason) return;
    state = { phase, reason };
    listeners.forEach((listener) => listener());
  };

  const wentOffline = () => set("offline", "browser");
  const cameBack = () => {
    // Do not unlock anything yet: the app refreshes first and then calls finishSync.
    if (state.phase === "offline") set("syncing");
  };
  target?.addEventListener?.("offline", wentOffline);
  target?.addEventListener?.("online", cameBack);

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Call with the error of a failed request. Returns its classification. */
    reportFailure(error) {
      const kind = classifyFailure(error, navigatorLike);
      if (kind === "offline") set("offline", browserOffline(navigatorLike) ? "browser" : "request");
      return kind;
    },
    /**
     * A request got an answer. If we were only offline because a request got
     * none, that request was the refresh, so we are simply back.
     */
    reportSuccess() {
      if (state.phase === "offline" && state.reason === "request" && !browserOffline(navigatorLike)) set("online");
    },
    /** The refresh after reconnecting has finished (whatever its result). */
    finishSync() {
      if (state.phase === "syncing") set("online");
    },
    dispose() {
      target?.removeEventListener?.("offline", wentOffline);
      target?.removeEventListener?.("online", cameBack);
      listeners.clear();
    },
  };
}

export const connectivity = createConnectivity();

export function useConnectivity() {
  return useSyncExternalStore(connectivity.subscribe, connectivity.getState, connectivity.getState);
}

/** Why an action is unavailable, or "" when it is available. */
export function actionBlockReason(phase, tab) {
  if (phase === "online" || OFFLINE_SAFE_TABS.includes(tab)) return "";
  return phase === "syncing"
    ? "Back online. Refreshing your data before actions are enabled again."
    : OFFLINE_REASON;
}
