/**
 * Network health probes for Horizon, Soroban RPC and the Kitewell backend
 * (#832).
 *
 * A probe is a plain function so it can be tested with a fake `fetch` and a
 * fake clock. Each request is cancellable and bounded by a timeout. Nothing
 * here starts a timer on its own: `createNetworkHealthMonitor` polls only
 * while it is started, and stops while the document is hidden.
 *
 * Lag thresholds are measured from the highest ledger seen across sources.
 * Seconds of lag compare ledger close timestamps with each other, never with
 * the browser clock, so a skewed local clock cannot change a verdict.
 */

import { API_BASE } from "./config";

export const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
export const DEFAULT_POLL_MS = 30_000;
export const LEDGER_LAG_THRESHOLD = 5;
export const SECONDS_LAG_THRESHOLD = 30;

export const SOURCE_LABELS = {
  horizon: "Horizon",
  soroban: "Soroban RPC",
  backend: "Backend",
};

function reasonOf(error) {
  return error?.message ? String(error.message) : String(error ?? "Unknown error");
}

function toIso(value) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = typeof value === "number" ? value * (value > 10_000_000_000 ? 1 : 1000) : Date.parse(String(value));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function toLedger(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

/** Run one request with a timeout and an optional parent cancellation signal. */
async function request(fetchImpl, url, {
  signal,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  init,
  setTimeoutFn = globalThis.setTimeout?.bind(globalThis),
  clearTimeoutFn = globalThis.clearTimeout?.bind(globalThis),
} = {}) {
  const controller = new AbortController();
  let timedOut = false;
  let cancelled = false;
  const onAbort = () => {
    cancelled = true;
    controller.abort();
  };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener?.("abort", onAbort);
  let timer = null;
  if (timeoutMs > 0 && setTimeoutFn) {
    timer = setTimeoutFn(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timer?.unref?.();
  }
  try {
    const response = await fetchImpl(url, { ...init, signal: controller.signal });
    return { response, timedOut: false, cancelled: false };
  } catch (error) {
    return { response: null, timedOut, cancelled: cancelled || signal?.aborted === true, error };
  } finally {
    if (timer !== null) clearTimeoutFn?.(timer);
    signal?.removeEventListener?.("abort", onAbort);
  }
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function failureReason(result) {
  if (result.cancelled) return "Probe cancelled.";
  if (result.timedOut) return "Probe timed out.";
  return reasonOf(result.error);
}

async function probeHorizon(network, options) {
  const base = String(network?.horizonUrl || "").replace(/\/+$/, "");
  const startedAt = options.now();
  if (!base) {
    return { id: "horizon", latestLedger: null, closedAt: null, latencyMs: null, error: "No Horizon URL is configured.", reason: "No Horizon URL is configured." };
  }
  const result = await request(options.fetchImpl, `${base}/ledgers?order=desc&limit=1`, options);
  const latencyMs = Math.max(0, options.now() - startedAt);
  if (!result.response) {
    return { id: "horizon", latestLedger: null, closedAt: null, latencyMs, error: failureReason(result), reason: failureReason(result) };
  }
  const data = await readJson(result.response);
  if (!result.response.ok || !data) {
    return {
      id: "horizon",
      latestLedger: null,
      closedAt: null,
      latencyMs,
      error: result.response.ok ? "Horizon returned a non-JSON response." : `Horizon answered ${result.response.status}.`,
      reason: result.response.ok ? "Horizon returned a non-JSON response." : `Horizon answered ${result.response.status}.`,
    };
  }
  const record = data?._embedded?.records?.[0];
  const latestLedger = toLedger(record?.sequence);
  if (latestLedger === null) {
    return { id: "horizon", latestLedger: null, closedAt: null, latencyMs, error: "Horizon did not report a ledger.", reason: "Horizon did not report a ledger." };
  }
  return { id: "horizon", latestLedger, closedAt: toIso(record?.closed_at), latencyMs, error: null, reason: "" };
}

async function probeSoroban(network, options) {
  const base = String(network?.rpcUrl || "").replace(/\/+$/, "");
  const startedAt = options.now();
  if (!base) {
    return { id: "soroban", latestLedger: null, closedAt: null, latencyMs: null, error: "No Soroban RPC URL is configured.", reason: "No Soroban RPC URL is configured." };
  }
  const result = await request(options.fetchImpl, base, {
    ...options,
    init: {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "kitewell-network-health", method: "getLatestLedger" }),
    },
  });
  const latencyMs = Math.max(0, options.now() - startedAt);
  if (!result.response) {
    return { id: "soroban", latestLedger: null, closedAt: null, latencyMs, error: failureReason(result), reason: failureReason(result) };
  }
  const data = await readJson(result.response);
  if (!result.response.ok || !data) {
    return {
      id: "soroban",
      latestLedger: null,
      closedAt: null,
      latencyMs,
      error: result.response.ok ? "Soroban RPC returned a non-JSON response." : `Soroban RPC answered ${result.response.status}.`,
      reason: result.response.ok ? "Soroban RPC returned a non-JSON response." : `Soroban RPC answered ${result.response.status}.`,
    };
  }
  const body = data?.result ?? null;
  const latestLedger = toLedger(body?.sequence ?? body?.latestLedger);
  if (latestLedger === null) {
    return {
      id: "soroban",
      latestLedger: null,
      closedAt: null,
      latencyMs,
      error: data?.error?.message || "Soroban RPC did not report a ledger.",
      reason: data?.error?.message || "Soroban RPC did not report a ledger.",
    };
  }
  return {
    id: "soroban",
    latestLedger,
    closedAt: toIso(body?.closeTime ?? body?.closedAt ?? null),
    latencyMs,
    error: null,
    reason: "",
  };
}

async function probeBackend(network, options) {
  const base = String(options.backendBase ?? API_BASE).replace(/\/+$/, "");
  const startedAt = options.now();
  const result = await request(options.fetchImpl, `${base}/health`, options);
  const latencyMs = Math.max(0, options.now() - startedAt);
  if (!result.response) {
    return { id: "backend", latestLedger: null, closedAt: null, latencyMs, reachable: false, error: failureReason(result), reason: failureReason(result) };
  }
  const data = await readJson(result.response);
  if (!result.response.ok || !data?.ok) {
    const reason = result.response.ok
      ? "The backend health check did not report ok."
      : `The backend answered ${result.response.status}.`;
    return { id: "backend", latestLedger: null, closedAt: null, latencyMs, reachable: false, error: reason, reason };
  }
  return {
    id: "backend",
    latestLedger: null,
    closedAt: null,
    latencyMs,
    reachable: true,
    network: data.network ?? null,
    // Reachability is the health signal the backend exposes; it does not
    // publish a ledger sequence. Network agreement is reported by the
    // capability chip so both surfaces cannot disagree.
    error: null,
    reason: "Reachable. The backend does not report a ledger sequence; reachability only.",
  };
}

/**
 * Classify sources against the highest ledger and newest close time observed.
 *
 * @param {Array<object>} sources
 * @param {{ ledgerLagThreshold?: number, secondsLagThreshold?: number }} [options]
 */
export function classifySources(
  sources,
  { ledgerLagThreshold = LEDGER_LAG_THRESHOLD, secondsLagThreshold = SECONDS_LAG_THRESHOLD } = {}
) {
  const withLedger = sources.filter((source) => !source.error && Number.isFinite(source.latestLedger));
  const highestLedger = withLedger.reduce((max, source) => Math.max(max, source.latestLedger), 0);
  const closeTimes = sources
    .filter((source) => !source.error && source.closedAt)
    .map((source) => Date.parse(source.closedAt))
    .filter(Number.isFinite);
  const newestClose = closeTimes.length ? Math.max(...closeTimes) : null;
  const horizon = sources.find((source) => source.id === "horizon");

  return sources.map((source) => {
    const label = SOURCE_LABELS[source.id] ?? source.id;
    if (source.error) {
      return { ...source, label, state: "unreachable", failureReason: source.reason || source.error };
    }
    if (!Number.isFinite(source.latestLedger)) {
      return { ...source, label, state: "current", failureReason: source.reason || "" };
    }
    const ledgerLag = Math.max(0, highestLedger - source.latestLedger);
    const closed = source.closedAt ? Date.parse(source.closedAt) : null;
    const secondsLag = closed !== null && newestClose !== null
      ? Math.max(0, Math.round((newestClose - closed) / 1000))
      : null;
    const lagging =
      ledgerLag >= ledgerLagThreshold ||
      (secondsLag !== null && secondsLag >= secondsLagThreshold);
    const aheadOfHorizon =
      source.id === "soroban" &&
      horizon &&
      Number.isFinite(horizon.latestLedger) &&
      source.latestLedger > horizon.latestLedger;
    const failureReason = lagging
      ? `${ledgerLag} ledger${ledgerLag === 1 ? "" : "s"} behind #${highestLedger}` +
        (secondsLag !== null ? ` and ${secondsLag}s behind the newest close.` : ".")
      : aheadOfHorizon
        ? `Ahead of Horizon by ${source.latestLedger - horizon.latestLedger} ledgers; its events may not be available yet.`
        : source.reason || "";
    return {
      ...source,
      label,
      state: lagging ? "lagging" : "current",
      ledgerLag,
      secondsLag,
      aheadOfHorizon: Boolean(aheadOfHorizon),
      failureReason,
    };
  });
}

/**
 * Probe every source once. Cancellable through `signal`; each request also
 * has its own timeout.
 */
export async function probeNetworkHealth({
  network,
  backendBase = API_BASE,
  fetchImpl = globalThis.fetch?.bind(globalThis),
  signal,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  now = Date.now,
  setTimeoutFn = globalThis.setTimeout?.bind(globalThis),
  clearTimeoutFn = globalThis.clearTimeout?.bind(globalThis),
} = {}) {
  if (!fetchImpl) throw new Error("A fetch implementation is required to probe network health.");
  const options = { signal, timeoutMs, now, fetchImpl, setTimeoutFn, clearTimeoutFn, backendBase };
  const raw = await Promise.all([
    probeHorizon(network, options),
    probeSoroban(network, options),
    probeBackend(network, options),
  ]);
  const sources = classifySources(raw);
  return {
    networkId: network?.id ?? null,
    probedAt: new Date(now()).toISOString(),
    highestLedger: sources.reduce(
      (max, source) => (Number.isFinite(source.latestLedger) ? Math.max(max, source.latestLedger) : max),
      0
    ),
    sources,
  };
}

function hidden(target) {
  if (!target) return false;
  if (typeof target.visibilityState === "string") return target.visibilityState === "hidden";
  return target.hidden === true;
}

/**
 * Poll network health only while started (the panel is open). Hidden tabs
 * suspend polling; a network change aborts an in-flight probe and starts a
 * fresh one so unrelated sources are never compared.
 */
export function createNetworkHealthMonitor({
  probe = probeNetworkHealth,
  pollMs = DEFAULT_POLL_MS,
  visibilityTarget = typeof document !== "undefined" ? document : null,
  setTimeoutFn = globalThis.setTimeout?.bind(globalThis),
  clearTimeoutFn = globalThis.clearTimeout?.bind(globalThis),
  now = Date.now,
} = {}) {
  let state = { status: "idle", report: null, error: null, networkId: null };
  let listeners = new Set();
  let timer = null;
  let controller = null;
  let started = false;
  let paused = false;
  let generation = 0;
  let network = null;
  let backendBase = API_BASE;
  let cached = null;

  const getState = () => {
    if (cached) return cached;
    cached = {
      ...state,
      sources: state.report?.sources?.map((source) => ({ ...source })) ?? [],
    };
    return cached;
  };

  const notify = () => {
    const snapshot = getState();
    for (const listener of [...listeners]) {
      try {
        listener(snapshot);
      } catch {
        // Ignore broken listeners.
      }
    }
  };

  const setState = (patch) => {
    state = { ...state, ...patch };
    cached = null;
    notify();
    return state;
  };

  function clearTimer() {
    if (timer !== null) clearTimeoutFn?.(timer);
    timer = null;
  }

  function schedule() {
    clearTimer();
    if (!started || paused || !setTimeoutFn || pollMs <= 0) return;
    timer = setTimeoutFn(() => {
      timer = null;
      void refresh();
    }, pollMs);
    timer?.unref?.();
  }

  async function refresh() {
    if (!started || paused) return getState();
    generation += 1;
    const gen = generation;
    try {
      controller?.abort();
    } catch {
      // Aborting an already-finished probe is harmless.
    }
    controller = new AbortController();
    setState({ status: state.report ? "refreshing" : "probing", networkId: network?.id ?? null });
    try {
      const report = await probe({
        network,
        backendBase,
        signal: controller.signal,
        now,
        setTimeoutFn,
        clearTimeoutFn,
      });
      if (!started || paused || gen !== generation) return getState();
      setState({ status: "ready", report, error: null, networkId: network?.id ?? null });
    } catch (error) {
      if (!started || paused || gen !== generation) return getState();
      setState({ status: "error", error: reasonOf(error), networkId: network?.id ?? null });
    } finally {
      if (started && !paused && gen === generation) schedule();
    }
    return getState();
  }

  function onVisibilityChange() {
    if (!started) return;
    if (hidden(visibilityTarget)) {
      if (paused) return;
      paused = true;
      generation += 1;
      clearTimer();
      try {
        controller?.abort();
      } catch {
        // Ignore.
      }
      setState({ status: state.report ? "paused" : "idle" });
    } else if (paused) {
      paused = false;
      void refresh();
    }
  }

  return {
    getState,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start({ network: nextNetwork, backendBase: nextBase } = {}) {
      network = nextNetwork ?? network;
      backendBase = nextBase ?? backendBase;
      if (started) {
        void refresh();
        return;
      }
      started = true;
      paused = hidden(visibilityTarget);
      visibilityTarget?.addEventListener?.("visibilitychange", onVisibilityChange);
      if (paused) {
        setState({ status: "idle", networkId: network?.id ?? null });
        return;
      }
      void refresh();
    },
    stop() {
      started = false;
      paused = false;
      generation += 1;
      clearTimer();
      try {
        controller?.abort();
      } catch {
        // Ignore.
      }
      visibilityTarget?.removeEventListener?.("visibilitychange", onVisibilityChange);
      setState({ status: "idle", report: null, error: null });
    },
    refresh,
    setNetwork(nextNetwork) {
      const unchanged =
        nextNetwork === network ||
        (nextNetwork?.id === network?.id &&
          nextNetwork?.horizonUrl === network?.horizonUrl &&
          nextNetwork?.rpcUrl === network?.rpcUrl);
      if (unchanged) return;
      network = nextNetwork ?? null;
      generation += 1;
      clearTimer();
      try {
        controller?.abort();
      } catch {
        // Ignore.
      }
      setState({ report: null, error: null, status: started && !paused ? "probing" : "idle", networkId: network?.id ?? null });
      if (started && !paused) void refresh();
    },
  };
}
