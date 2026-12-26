import { getActiveNetworkId } from "./network";
import { requireApiBase } from "./config";
import { getBackendToken } from "./backendSessionStore";

/** Fetch a Kitewell backend URL, attaching the in-memory bearer token when present. */
async function backendFetch(url, options) {
  const token = getBackendToken();
  // A route-specific token (sponsor session) must not be replaced.
  if (!token || options?.headers?.Authorization) {
    return options === undefined ? fetch(url) : fetch(url, options);
  }
  const headers = { ...(options?.headers || {}), Authorization: `Bearer ${token}` };
  return fetch(url, { ...options, headers });
}

/** Read an error message from either the shared object shape or a plain string. */
export function backendErrorMessage(body, fallback) {
  if (typeof body?.error === "string") return body.error;
  if (typeof body?.error?.message === "string") return body.error.message;
  return fallback;
}

/**
 * Build the network query parameter for backend calls.
 * `networkOrOptions` accepts either a network id string or an options object
 * whose `network` property carries the network id.
 */
export function networkParam(networkOrOptions) {
  if (networkOrOptions == null) return null;
  if (typeof networkOrOptions === "object" && !Array.isArray(networkOrOptions)) {
    if ("network" in networkOrOptions && networkOrOptions.network != null) {
      return networkOrOptions.network;
    }
    if ("signal" in networkOrOptions) {
      return getActiveNetworkId();
    }
    return null;
  }
  if (typeof networkOrOptions === "string") return networkOrOptions;
  return null;
}

/** Network configuration for `network`, or for the server's own when omitted. */
export async function fetchNetworkInfo(network) {
  const query = network ? `?${new URLSearchParams({ network })}` : "";
  const res = await backendFetch(`${requireApiBase()}/api/network${query}`);
  if (!res.ok) throw new Error("Backend network endpoint failed");
  const data = await res.json();
  if (data && typeof data === "object") data.arrivedAt = Date.now();
  return data;
}

/** Read the configured registry and the viewer's nickname from the backend. */
export async function fetchRegistryViaApi(contractId, viewerAddress, network) {
  const query = new URLSearchParams({ network });
  const res = await backendFetch(`${requireApiBase()}/api/registry?${query}`);
  const state = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(backendErrorMessage(state, "Registry fetch failed"));
  if (state.contractId !== contractId) throw new Error("Backend serves another contract");

  let builder = null;
  if (viewerAddress) {
    const builderRes = await backendFetch(
      `${requireApiBase()}/api/registry/builders/${encodeURIComponent(viewerAddress)}?${query}`
    );
    if (builderRes.status !== 404) {
      const row = await builderRes.json().catch(() => ({}));
      if (!builderRes.ok) throw new Error(backendErrorMessage(row, "Builder fetch failed"));
      builder = row.name;
    }
  }
  return {
    labName: state.labName,
    builderCount: state.builderCount,
    builder,
    paused: state.paused,
    admin: state.admin,
    pendingAdmin: state.pendingAdmin,
    archived: false,
  };
}

export async function fetchHealth() {
  const res = await backendFetch(`${requireApiBase()}/health`);
  if (!res.ok) throw new Error("Backend health check failed");
  return res.json();
}

/** Open a short lived wallet session and submit an already signed inner envelope. */
export async function requestSponsoredFeeBump(publicKey, innerXdr, network, signChallenge, { submit = true } = {}) {
  const challengeResponse = await backendFetch(`${requireApiBase()}/api/sponsor/challenge/${encodeURIComponent(publicKey)}`);
  const challenge = await challengeResponse.json().catch(() => ({}));
  if (!challengeResponse.ok) throw new Error(backendErrorMessage(challenge, "Sponsorship is unavailable."));
  const signedChallenge = await signChallenge(challenge.xdr);
  const sessionResponse = await backendFetch(`${requireApiBase()}/api/sponsor/session`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: challenge.id, xdr: signedChallenge }),
  });
  const session = await sessionResponse.json().catch(() => ({}));
  if (!sessionResponse.ok) throw new Error(backendErrorMessage(session, "Could not open a sponsor session."));
  const response = await backendFetch(`${requireApiBase()}/api/sponsor/fee-bump`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.token}` },
    body: JSON.stringify({ innerXdr, network, submit }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(backendErrorMessage(data, "Sponsor refused the transaction."));
    error.rule = data.rule;
    throw error;
  }
  return data;
}

/** Read the latest ledger sequence directly from the selected Horizon. */
export async function fetchLatestHorizonLedger(horizonUrl) {
  const base = String(horizonUrl || "").replace(/\/$/, "");
  const res = await fetch(`${base}/ledgers?order=desc&limit=1`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error("Latest Horizon ledger fetch failed");
  const sequence = data?._embedded?.records?.[0]?.sequence;
  return sequence == null ? null : Number(sequence);
}

export async function fetchAccountViaApi(publicKey, network, options = {}) {
  const params = new URLSearchParams();
  if (network != null) params.set("network", network);

  const url = `${requireApiBase()}/api/account/${publicKey}` +
    (params.toString() ? `?${params.toString()}` : "");
  const res = options.signal
    ? await backendFetch(url, { signal: options.signal })
    : await backendFetch(url);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(backendErrorMessage(data, "Account fetch failed"));
  if (data && typeof data === "object") data.arrivedAt = Date.now();
  return data;
}

export async function fetchAccountsViaApi(addresses, network, options = {}) {
  const unique = [...new Set(addresses)];
  if (unique.length > 20) throw new Error("Watch at most 20 accounts at a time.");
  const params = new URLSearchParams({ addresses: unique.join(",") });
  if (network != null) params.set("network", network);

  const response = await backendFetch(`${requireApiBase()}/api/accounts?${params}`, {
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (response.status === 404 || response.status === 405) {
    return Promise.all(unique.map(async (address) => {
      try {
        return { address, account: await fetchAccountViaApi(address, network, options), error: null };
      } catch (error) {
        if (error?.name === "AbortError") throw error;
        return { address, account: null, error: error.message || "Account read failed" };
      }
    }));
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(backendErrorMessage(data, "Batch account fetch failed"));
  if (!Array.isArray(data.results)) throw new Error("Batch account response is invalid");
  return data.results;
}

export async function fetchAccountsViaHorizon(addresses, horizonUrl, options = {}) {
  const unique = [...new Set(addresses)];
  if (unique.length > 20) throw new Error("Watch at most 20 accounts at a time.");
  const base = String(horizonUrl || "").replace(/\/+$/, "");
  if (!base) throw new Error("A Horizon URL is required to read watched accounts.");

  return Promise.all(unique.map(async (address) => {
    try {
      const response = await fetch(`${base}/accounts/${encodeURIComponent(address)}`, {
        ...(options.signal ? { signal: options.signal } : {}),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        return {
          address,
          account: null,
          error: {
            code: response.status === 404 ? "account_not_found" : "horizon_error",
            message: data.detail || data.title || `Horizon account read failed (${response.status}).`,
          },
        };
      }

      const balances = (Array.isArray(data.balances) ? data.balances : []).map((balance) => {
        if (balance.asset_type === "native") {
          return {
            key: "native",
            code: "XLM",
            issuer: null,
            balance: balance.balance,
            isNative: true,
          };
        }
        if (balance.asset_type === "liquidity_pool_shares") {
          return {
            key: `pool:${balance.liquidity_pool_id}`,
            code: "POOL",
            issuer: null,
            balance: balance.balance,
            isNative: false,
            isPoolShare: true,
          };
        }
        return {
          key: `${balance.asset_code}:${balance.asset_issuer}`,
          code: balance.asset_code,
          issuer: balance.asset_issuer,
          balance: balance.balance,
          isNative: false,
        };
      });

      return {
        address,
        account: {
          id: data.account_id || data.id,
          balances,
          subentryCount: data.subentry_count ?? 0,
          signers: data.signers || [],
          lastModifiedLedger: data.last_modified_ledger ?? null,
        },
        error: null,
      };
    } catch (error) {
      if (error?.name === "AbortError") throw error;
      return {
        address,
        account: null,
        error: { code: "horizon_error", message: error.message || "Horizon account read failed." },
      };
    }
  }));
}

/**
 * Read an account's reconstructed balance history from the backend.
 *
 * `params` carries `asset`, `from`, `to`, `interval` (`day` or `hour`) and
 * optional `events`/`includeEvents`. The backend validates every value.
 */
export async function fetchBalanceHistory(
  publicKey,
  params = {},
  networkOrOptions = {},
  options = {}
) {
  const network = networkParam(networkOrOptions);
  const query = new URLSearchParams();
  if (params.asset != null && params.asset !== "") query.set("asset", String(params.asset));
  if (params.from != null && params.from !== "") query.set("from", String(params.from));
  if (params.to != null && params.to !== "") query.set("to", String(params.to));
  if (params.interval != null && params.interval !== "") query.set("interval", String(params.interval));
  if (params.events === true || params.includeEvents === true) query.set("events", "true");
  if (network != null) query.set("network", network);

  const url = `${requireApiBase()}/api/account/${publicKey}/balance-history` +
    (query.toString() ? `?${query.toString()}` : "");
  const res = options.signal
    ? await backendFetch(url, { signal: options.signal })
    : await backendFetch(url);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(backendErrorMessage(data, "Balance history fetch failed"));
  return data;
}

export async function fetchPaymentsViaApi(publicKey, limit = 15, cursor, networkOrOptions = {}, options = {}) {
  const network = networkParam(networkOrOptions);

  const params = new URLSearchParams({ limit: String(limit) });
  if (cursor) params.set("cursor", cursor);
  if (network != null) params.set("network", network);

  const url = `${requireApiBase()}/api/payments/${publicKey}?${params.toString()}`;
  const res = options.signal
    ? await backendFetch(url, { signal: options.signal })
    : await backendFetch(url);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(backendErrorMessage(data, "Payments fetch failed"));
  return { records: data.records || [], nextCursor: data.nextCursor ?? null };
}

/** How long the custom network form waits for a Horizon root before refusing. */
export const HORIZON_ROOT_TIMEOUT_MS = 5000;

/**
 * Whether a JSON body looks like a Horizon root (`GET /`).
 *
 * Horizon's root names its own version, the network passphrase it serves and
 * the links to its resources. A body without all three is something else, for
 * example a Soroban RPC endpoint, a web page or another API.
 */
export function looksLikeHorizonRoot(body) {
  return Boolean(
    body &&
      typeof body === "object" &&
      typeof body.horizon_version === "string" &&
      body.horizon_version.trim() &&
      typeof body.network_passphrase === "string" &&
      body.network_passphrase.trim() &&
      body._links &&
      typeof body._links === "object"
  );
}

/**
 * Request a Horizon root and confirm it is one, before a custom network is saved.
 *
 * Only an HTTPS URL is requested. A redirect that lands on plain HTTP, an
 * error status, a body that is not a Horizon root, and no answer within
 * `timeoutMs` are each refused with their own message. Nothing is stored here.
 *
 * @param {string} horizonUrl The HTTPS Horizon URL the form will save.
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<object>} The Horizon root body.
 * @throws {Error} Why the URL was refused.
 */
export async function fetchHorizonRoot(horizonUrl, { timeoutMs = HORIZON_ROOT_TIMEOUT_MS } = {}) {
  let url;
  try {
    url = new URL(String(horizonUrl || "").trim());
  } catch {
    throw new Error("Horizon URL must be a valid HTTPS URL.");
  }
  if (url.protocol !== "https:") throw new Error("Horizon URL must use HTTPS.");

  let res;
  try {
    res = await fetch(url.toString(), {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      throw new Error(
        `Horizon did not answer within ${timeoutMs / 1000} seconds. Nothing was saved.`,
        { cause: error }
      );
    }
    throw new Error(`Could not reach Horizon at ${url.origin}. Nothing was saved.`, {
      cause: error,
    });
  }

  // fetch follows redirects; the final URL says where the answer came from.
  if (res.url && new URL(res.url).protocol !== "https:") {
    throw new Error("Horizon redirected to a non-HTTPS URL. Nothing was saved.");
  }
  if (!res.ok) {
    throw new Error(`Horizon root answered ${res.status}. Nothing was saved.`);
  }

  const body = await res.json().catch(() => null);
  if (!looksLikeHorizonRoot(body)) {
    throw new Error("That URL did not answer like a Horizon server. Nothing was saved.");
  }
  return body;
}

/**
 * Submit a signed envelope through the backend's idempotent transaction route.
 *
 * Returns the stored record on HTTP 200 (final) or 202 (pending). A transport
 * failure, or a backend that does not serve the route (404/405) or is
 * unavailable (502/503/504), marks `error.backendUnreachable = true` so the
 * caller can fall back to direct submission before the request was accepted.
 * Any other HTTP response (including a 400 rejection) is final and must not
 * fall back.
 */
export async function submitTransactionViaBackend(
  envelopeXdr,
  network = getActiveNetworkId(),
  { idempotencyKey, signal } = {},
) {
  const headers = { "Content-Type": "application/json" };
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  let response;
  try {
    response = await backendFetch(`${requireApiBase()}/api/transactions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ envelopeXdr, network }),
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (error?.name === "AbortError") throw error;
    const wrapped = new Error("The backend is unreachable.");
    wrapped.backendUnreachable = true;
    wrapped.cause = error;
    throw wrapped;
  }
  if ([404, 405, 502, 503, 504].includes(response.status)) {
    const unavailable = new Error("The backend submission route is unavailable.");
    unavailable.backendUnreachable = true;
    unavailable.status = response.status;
    throw unavailable;
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const resultCodes = payload?.error?.resultCodes ?? null;
    const message =
      payload?.error?.message ||
      (typeof payload?.error === "string" ? payload.error : null) ||
      "The backend rejected the transaction.";
    const error = new Error(message);
    error.status = response.status;
    error.code = payload?.error?.code ?? null;
    error.resultCodes = resultCodes;
    error.response = {
      status: response.status,
      data: {
        title: message,
        detail: message,
        result_codes: resultCodes ?? undefined,
        error: payload,
      },
    };
    throw error;
  }
  return payload;
}

/**
 * Read one normalised transaction status from the backend.
 *
 * `options.waitSeconds` long-polls the backend route. Transport failure or an
 * unavailable route sets `error.backendUnavailable = true` so callers can fall
 * back to direct Horizon reads.
 */
export async function fetchTransactionStatus(
  hash,
  { network = getActiveNetworkId(), waitSeconds, signal } = {},
) {
  const params = new URLSearchParams();
  if (network != null) params.set("network", network);
  if (waitSeconds != null) params.set("wait", String(waitSeconds));
  const query = params.toString();
  let response;
  try {
    response = await backendFetch(
      `${requireApiBase()}/api/transactions/${encodeURIComponent(hash)}${query ? `?${query}` : ""}`,
      { headers: { Accept: "application/json" }, ...(signal ? { signal } : {}) },
    );
  } catch (error) {
    if (error?.name === "AbortError") throw error;
    const wrapped = new Error("The backend is unreachable.");
    wrapped.backendUnavailable = true;
    wrapped.cause = error;
    throw wrapped;
  }
  if ([404, 405, 502, 503, 504].includes(response.status)) {
    const unavailable = new Error("The backend status route is unavailable.");
    unavailable.backendUnavailable = true;
    unavailable.status = response.status;
    throw unavailable;
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(
      payload?.error?.message ||
        (typeof payload?.error === "string" ? payload.error : null) ||
        `The backend answered ${response.status}.`,
    );
    error.status = response.status;
    error.code = payload?.error?.code ?? null;
    throw error;
  }
  return payload;
}

async function multisigRequest(path, { token, method = "GET", body } = {}) {
  const response = await fetch(`${requireApiBase()}/api/multisig${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = response.status === 204
    ? null
    : await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data?.error || "Multisig proposal request failed.");
  }
  return data;
}

export function createMultisigAuthChallenge(account, network) {
  return multisigRequest("/auth/challenge", {
    method: "POST",
    body: { account, network },
  });
}

export function openMultisigAuthSession(id, xdr) {
  return multisigRequest("/auth/session", {
    method: "POST",
    body: { id, xdr },
  });
}

export function fetchMultisigProposals(token) {
  return multisigRequest("/proposals", { token });
}

export function createMultisigProposal(token, { xdr, description = "", network }) {
  return multisigRequest("/proposals", {
    token,
    method: "POST",
    body: { xdr, description, network },
  });
}

export function addMultisigProposalSignature(token, id, { xdr, signature }) {
  return multisigRequest(`/proposals/${encodeURIComponent(id)}/signatures`, {
    token,
    method: "POST",
    body: { ...(xdr ? { xdr } : {}), ...(signature ? { signature } : {}) },
  });
}

export function submitMultisigProposal(token, id) {
  return multisigRequest(`/proposals/${encodeURIComponent(id)}/submit`, {
    token,
    method: "POST",
    body: {},
  });
}

export function deleteMultisigProposal(token, id) {
  return multisigRequest(`/proposals/${encodeURIComponent(id)}`, {
    token,
    method: "DELETE",
  });
}
