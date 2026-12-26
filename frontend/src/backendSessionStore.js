/**
 * In-memory holder for the backend session token.
 *
 * The SEP-10 token is kept only in this module's memory (never in
 * localStorage, IndexedDB or the URL). It is cleared on sign-out, wallet
 * disconnect, account change and network change.
 */

let current = null;

export function setBackendSession(session) {
  current = session && typeof session === "object" ? { ...session } : null;
}

export function getBackendSession() {
  return current ? { ...current } : null;
}

export function getBackendToken() {
  return typeof current?.token === "string" && current.token ? current.token : null;
}

export function clearBackendSession() {
  current = null;
}

/** Authorization header for backend calls, or an empty object when signed out. */
export function backendAuthHeaders(extra = {}) {
  const token = getBackendToken();
  return token ? { ...extra, Authorization: `Bearer ${token}` } : { ...extra };
}
