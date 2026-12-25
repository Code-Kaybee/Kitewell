import { API_BASE } from "./config";
import {
  inspectChallenge,
  readJwtClaims,
  signChallengeEnvelope,
  verifyChallengeSignatures,
} from "./sep10WebAuth";
import {
  clearBackendSession,
  getBackendSession,
  getBackendToken,
  setBackendSession,
} from "./backendSessionStore";

function apiBaseOf(apiBase) {
  return String(apiBase ?? API_BASE).replace(/\/$/, "");
}

async function readError(response) {
  const payload = await response.json().catch(() => ({}));
  return (
    payload?.error?.message ||
    (typeof payload?.error === "string" ? payload.error : null) ||
    `The backend answered ${response.status}.`
  );
}

/**
 * Sign in to the Kitewell backend with a SEP-10 challenge.
 *
 * The flow uses the existing sep10WebAuth helpers: request a challenge, check
 * it before signing, sign with the wallet, verify both signatures, post the
 * signed challenge and read the token claims. The token is kept in memory only
 * and is never returned by this function.
 */
export async function signInToBackend({
  account,
  networkId = "",
  networkPassphrase,
  sign,
  apiBase = API_BASE,
  fetchFn = globalThis.fetch,
  nowMs = Date.now(),
} = {}) {
  if (typeof fetchFn !== "function") {
    throw new Error("This session cannot make requests, so backend sign-in is unavailable.");
  }
  const base = apiBaseOf(apiBase);
  const query = new URLSearchParams({ account: String(account ?? ""), network: String(networkId ?? "") });
  const response = await fetchFn(`${base}/api/auth?${query.toString()}`, {
    method: "GET",
    headers: { Accept: "application/json" },
  });
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  const payload = await response.json().catch(() => ({}));
  if (typeof payload.challenge !== "string" || !payload.challenge) {
    throw new Error("The backend returned no challenge transaction.");
  }
  if (typeof payload.serverAccount !== "string" || !payload.serverAccount) {
    throw new Error("The backend returned no server signing account.");
  }

  const challenge = inspectChallenge({
    challengeXdr: payload.challenge,
    clientAccount: account,
    expectedServerAccount: payload.serverAccount,
    networkPassphrase,
    nowMs,
  });
  const signedXdr = await signChallengeEnvelope({ challengeXdr: payload.challenge, sign });
  const signatures = verifyChallengeSignatures({
    envelopeXdr: signedXdr,
    serverAccount: payload.serverAccount,
    clientAccount: account,
    networkPassphrase,
  });
  if (!signatures.serverSigned || !signatures.clientSigned) {
    throw new Error(
      "Refused: the signed challenge is not backed by both the server's and this account's signature.",
    );
  }

  const verifyResponse = await fetchFn(`${base}/api/auth`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ transaction: signedXdr, network: payload.network ?? networkId }),
  });
  if (!verifyResponse.ok) {
    throw new Error(await readError(verifyResponse));
  }
  const verified = await verifyResponse.json().catch(() => ({}));
  if (typeof verified.token !== "string" || !verified.token) {
    throw new Error("The backend returned no access token.");
  }
  const claims = readJwtClaims(verified.token, {
    expectedSubject: account,
    nowMs,
  });
  const session = {
    token: verified.token,
    subject: claims.subject,
    network: verified.network ?? payload.network ?? networkId,
    issuedAtMs: claims.issuedAtMs,
    expiresAtMs: claims.expiresAtMs,
    tokenId: verified.tokenId ?? null,
  };
  setBackendSession(session);
  return {
    challenge,
    session: {
      subject: claims.subject,
      network: session.network,
      issuedAtMs: claims.issuedAtMs,
      expiresAtMs: claims.expiresAtMs,
      expired: claims.expired,
      tokenId: session.tokenId,
    },
  };
}

/** Revoke the backend session (best effort) and clear the in-memory token. */
export async function signOutFromBackend({
  apiBase = API_BASE,
  fetchFn = globalThis.fetch,
} = {}) {
  const token = getBackendToken();
  clearBackendSession();
  if (!token || typeof fetchFn !== "function") return { revoked: false };
  try {
    const response = await fetchFn(`${apiBaseOf(apiBase)}/api/auth/revoke`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    return { revoked: response.ok };
  } catch {
    return { revoked: false };
  }
}

export function isSignedInToBackend() {
  return Boolean(getBackendToken());
}

export function backendSessionSummary() {
  return getBackendSession();
}
