/**
 * One capability probe for every backend-dependent feature (#831).
 *
 * `/health` and `/api/network` say whether the backend is reachable, which
 * network it serves and whether a contract is configured. Two cheap route
 * probes record whether the registry and stream routes exist, which older
 * backends may answer with 404.
 *
 * Results are cached briefly. A failed probe (or a failed backend read
 * reported by a feature) schedules one refresh with bounded exponential
 * backoff, so an offline backend is not hammered.
 *
 * The probe never changes a backend URL and never changes a response format.
 */

import { API_BASE } from "./config";

export const DEFAULT_TTL_MS = 30_000;
export const DEFAULT_BACKOFF_MS = 1_000;
export const MAX_BACKOFF_MS = 30_000;
export const ROUTE_PROBE_TIMEOUT_MS = 1_500;

const UNKNOWN = "unknown";

function safeReason(error) {
  return error?.message ? String(error.message) : String(error ?? "Unknown backend error");
}

async function readJson(fetchImpl, url, { signal, init } = {}) {
  const response = await fetchImpl(url, {
    ...init,
    signal,
    headers: { Accept: "application/json", ...(init?.headers ?? {}) },
  });
  let data = null;
  let jsonError = null;
  try {
    data = await response.json();
  } catch {
    jsonError = "Backend returned a non-JSON response.";
  }
  return { response, data, jsonError };
}

function contractState(contract) {
  const configured = Boolean(
    contract?.kitewell &&
      contract.status !== "not_deployed" &&
      contract.status !== "not_found" &&
      contract.status !== "archived"
  );
  return {
    configured,
    status: contract?.status ?? null,
    wasmHash: contract?.wasmHash ?? null,
    id: contract?.kitewell ?? null,
  };
}

function emptyState() {
  return {
    status: UNKNOWN,
    backendReachable: null,
    requestedNetworkId: null,
    networkId: null,
    supported: null,
    contract: { configured: null, status: null, wasmHash: null, id: null },
    routes: {
      health: UNKNOWN,
      network: UNKNOWN,
      account: UNKNOWN,
      payments: UNKNOWN,
      registry: UNKNOWN,
      stream: UNKNOWN,
    },
    health: null,
    error: null,
    reason: "Backend capabilities have not been checked yet.",
    checkedAt: null,
    failures: 0,
    epoch: 0,
  };
}

function featureUsable(state, feature) {
  if (!state.backendReachable || state.supported === false) return false;
  switch (feature) {
    case "account":
      return state.routes.account === "available";
    case "payments":
      return state.routes.payments === "available";
    case "network":
      return state.routes.network === "available";
    case "registry":
      return state.routes.registry === "available" && state.contract.configured === true;
    case "stream":
      // A stream probe that could not answer is not evidence the route is gone.
      return state.routes.stream !== "missing";
    default:
      return false;
  }
}

/** Why backend reads are unavailable for a feature, or "" when they are. */
export function capabilityReason(state, feature) {
  if (!state || state.status === UNKNOWN) return "";
  if (!state.backendReachable) return state.reason || "The Kitewell backend is offline.";
  if (state.supported === false) {
    return state.reason || "The backend does not serve the selected network.";
  }
  if (featureUsable(state, feature)) return "";
  if (feature === "registry" && !state.contract.configured) {
    return "No Kitewell contract is configured on this network, so the registry is unavailable.";
  }
  if (state.routes[feature] === "missing") {
    return `This backend does not provide the ${feature} route.`;
  }
  return state.reason || `The backend cannot provide ${feature} reads right now.`;
}

/**
 * Explain a network disagreement once, so the capability chip and the network
 * health panel say the same thing.
 */
export function networkMismatchReason({
  backendNetworkId,
  requestedNetworkId,
  supported,
  walletPassphrase,
  activePassphrase,
} = {}) {
  if (supported === false) {
    return `The backend does not serve ${requestedNetworkId || "the selected network"}. Backend reads are disabled so data from another network is never mixed in.`;
  }
  if (backendNetworkId && requestedNetworkId && backendNetworkId !== requestedNetworkId) {
    return `The backend reported ${backendNetworkId} but Kitewell is set to ${requestedNetworkId}. Backend reads are disabled until both agree.`;
  }
  if (walletPassphrase && activePassphrase && walletPassphrase !== activePassphrase) {
    return "Freighter is on a different network from the selected Kitewell network. Switch either side before signing.";
  }
  return "";
}

/**
 * Create an independent capability probe (tests inject `fetchImpl` and time).
 */
export function createCapabilityProbe({
  fetchImpl = globalThis.fetch?.bind(globalThis),
  apiBase = API_BASE,
  ttlMs = DEFAULT_TTL_MS,
  backoffMs = DEFAULT_BACKOFF_MS,
  maxBackoffMs = MAX_BACKOFF_MS,
  routeTimeoutMs = ROUTE_PROBE_TIMEOUT_MS,
  now = Date.now,
  setTimeoutFn = globalThis.setTimeout?.bind(globalThis),
  clearTimeoutFn = globalThis.clearTimeout?.bind(globalThis),
} = {}) {
  let state = emptyState();
  let inFlight = null;
  let inFlightNetwork = null;
  let generation = 0;
  let retryTimer = null;
  let disposed = false;
  let cached = null;
  const listeners = new Set();

  const notify = () => {
    const snapshot = getState();
    for (const listener of [...listeners]) {
      try {
        listener(snapshot);
      } catch {
        // A broken listener must not break capability detection.
      }
    }
  };

  const setState = (patch) => {
    state = { ...state, ...patch };
    cached = null;
    notify();
    return state;
  };

  function getState() {
    if (cached) return cached;
    cached = {
      ...state,
      contract: { ...state.contract },
      routes: { ...state.routes },
      health: state.health ? { ...state.health } : null,
    };
    return cached;
  }

  function clearRetry() {
    if (retryTimer !== null) clearTimeoutFn?.(retryTimer);
    retryTimer = null;
  }

  function scheduleRetry() {
    if (disposed || !setTimeoutFn) return;
    clearRetry();
    const delay = Math.min(maxBackoffMs, backoffMs * 2 ** Math.min(state.failures, 6));
    retryTimer = setTimeoutFn(() => {
      retryTimer = null;
      if (disposed) return;
      void refresh({ force: true, networkId: state.requestedNetworkId }).catch(() => {});
    }, delay);
    retryTimer?.unref?.();
  }

  async function probeRoute(url, { signal, init } = {}) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener?.("abort", abort);
    let timer = null;
    if (setTimeoutFn && routeTimeoutMs > 0) {
      timer = setTimeoutFn(() => controller.abort(), routeTimeoutMs);
      timer?.unref?.();
    }
    try {
      const response = await fetchImpl(url, { ...init, signal: controller.signal });
      return { response, error: null };
    } catch (error) {
      return { response: null, error: safeReason(error) };
    } finally {
      if (timer !== null) clearTimeoutFn?.(timer);
      signal?.removeEventListener?.("abort", abort);
    }
  }

  async function runProbe(requestedNetworkId, signal) {
    const query = requestedNetworkId ? `?${new URLSearchParams({ network: requestedNetworkId })}` : "";
    const next = emptyState();
    next.requestedNetworkId = requestedNetworkId ?? null;
    next.failures = state.failures;
    next.epoch = state.epoch + 1;

    const health = await readJson(fetchImpl, `${apiBase}/health`, { signal }).catch((error) => ({
      response: null,
      data: null,
      jsonError: safeReason(error),
    }));

    if (!health.response) {
      next.status = "offline";
      next.backendReachable = false;
      next.error = health.jsonError || "The Kitewell backend could not be reached.";
      next.reason = next.error;
      next.routes.health = "error";
      next.checkedAt = now();
      return next;
    }

    next.routes.health = health.response.ok && health.data ? "available" : "error";
    if (!health.response.ok || !health.data || health.data.ok === false) {
      next.status = "offline";
      next.backendReachable = false;
      next.error = health.jsonError ||
        (health.response.ok
          ? "The backend health check did not report ok."
          : `The backend health check answered ${health.response.status}.`);
      next.reason = next.error;
      next.checkedAt = now();
      return next;
    }

    next.backendReachable = true;
    next.health = {
      ok: health.data.ok === true,
      service: health.data.service ?? null,
      network: health.data.network ?? null,
    };

    const network = await readJson(fetchImpl, `${apiBase}/api/network${query}`, { signal }).catch((error) => ({
      response: null,
      data: null,
      jsonError: safeReason(error),
    }));

    if (!network.response) {
      next.status = "partial";
      next.error = network.jsonError || "The backend network route did not answer.";
      next.reason = next.error;
      next.routes.network = "error";
      next.checkedAt = now();
      return next;
    }

    if (network.response.status === 404) {
      next.routes.network = "missing";
    } else if (network.response.status === 400) {
      next.routes.network = "available";
      next.supported = false;
      next.error = network.data?.error || `The backend does not support ${requestedNetworkId || "this network"}.`;
    } else if (network.response.ok && network.data) {
      next.routes.network = "available";
      next.supported = true;
      next.networkId = network.data.network ?? next.health.network ?? null;
      next.contract = contractState(network.data.contract);
    } else {
      next.routes.network = "error";
      next.error = network.jsonError ||
        (network.response.ok
          ? "The backend network route returned an invalid response."
          : `The backend network route answered ${network.response.status}.`);
    }

    if (next.routes.network === "available" && next.supported !== false) {
      next.routes.account = "available";
      next.routes.payments = "available";
    }

    const registry = await probeRoute(`${apiBase}/api/registry${query}`, { signal });
    if (!registry.response) {
      next.routes.registry = "error";
    } else if (registry.response.status === 404) {
      next.routes.registry = "missing";
    } else {
      next.routes.registry = "available";
    }

    const stream = await probeRoute(`${apiBase}/api/stream/account/not-an-address${query}`, {
      signal,
      init: { headers: { Accept: "text/event-stream" } },
    });
    if (!stream.response) {
      next.routes.stream = "error";
    } else if (stream.response.status === 404) {
      next.routes.stream = "missing";
    } else {
      next.routes.stream = "available";
      try {
        await stream.response.body?.cancel?.();
      } catch {
        // The probe only needs the status line.
      }
    }

    const full =
      next.supported === true &&
      next.routes.network === "available" &&
      next.routes.registry === "available" &&
      next.contract.configured === true &&
      next.routes.stream !== "missing";
    next.status = full ? "full" : "partial";
    next.reason = full
      ? "Backend reads are available for this network."
      : next.error ||
        networkMismatchReason({
          backendNetworkId: next.networkId,
          requestedNetworkId,
          supported: next.supported,
        }) ||
        "Some backend features are unavailable; Kitewell is using direct reads where it can.";
    next.checkedAt = now();
    return next;
  }

  async function refresh({ networkId = null, force = false, signal } = {}) {
    const requested = networkId ?? state.requestedNetworkId;
    if (disposed) return getState();
    if (!fetchImpl) {
      setState({
        status: "offline",
        backendReachable: false,
        error: "No fetch implementation is available.",
        reason: "No fetch implementation is available.",
        checkedAt: now(),
      });
      return getState();
    }
    if (!force && inFlight && inFlightNetwork === requested) return inFlight;
    if (
      !force &&
      state.checkedAt !== null &&
      state.requestedNetworkId === requested &&
      now() - state.checkedAt < ttlMs
    ) {
      return getState();
    }

    clearRetry();
    generation += 1;
    const gen = generation;
    inFlightNetwork = requested;
    inFlight = (async () => {
      try {
        const next = await runProbe(requested, signal);
        if (disposed || gen !== generation) return getState();
        if (next.status === "offline" || next.routes.health === "error") {
          next.failures = state.failures + 1;
          setState(next);
          scheduleRetry();
        } else {
          next.failures = 0;
          setState(next);
        }
        return getState();
      } catch (error) {
        if (disposed || gen !== generation) return getState();
        const failures = state.failures + 1;
        setState({
          ...emptyState(),
          requestedNetworkId: requested ?? null,
          status: "offline",
          backendReachable: false,
          error: safeReason(error),
          reason: safeReason(error),
          failures,
          checkedAt: now(),
          epoch: state.epoch + 1,
        });
        scheduleRetry();
        return getState();
      } finally {
        if (gen === generation) {
          inFlight = null;
          inFlightNetwork = null;
        }
      }
    })();
    return inFlight;
  }

  return {
    getState,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    refresh,
    /** A backend read failed; mark the cache stale and retry with backoff. */
    recordFailure(error) {
      if (disposed) return getState();
      const failures = state.failures + 1;
      const known = state.status !== UNKNOWN;
      setState({
        ...state,
        // Before the first probe, one failed read must not disable the
        // optimistic startup behaviour; it only asks for a fresh probe.
        status: known
          ? (state.backendReachable === false ? "offline" : "partial")
          : state.status,
        error: safeReason(error),
        reason: state.reason || safeReason(error),
        checkedAt: null,
        failures,
      });
      scheduleRetry();
      return getState();
    },
    /**
     * Whether a feature may use the backend right now.
     *
     * Before the first probe the answer is optimistic so a slow probe does not
     * change startup behaviour; once a probe has run its result is obeyed.
     */
    can(feature, { networkId } = {}) {
      if (state.status === UNKNOWN) return true;
      if (networkId && state.requestedNetworkId !== networkId) return false;
      return featureUsable(state, feature);
    },
    reason: (feature, options) => capabilityReason(state, feature, options),
    dispose() {
      disposed = true;
      generation += 1;
      clearRetry();
      listeners.clear();
    },
  };
}

/** App-wide probe. */
export const capabilities = createCapabilityProbe();
