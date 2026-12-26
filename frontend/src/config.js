/**
 * Kitewell frontend config.
 *
 * Horizon URLs, network passphrases and explorer bases live in ./network so a
 * network switch updates them in one place. VITE_API_BASE is read once here.
 * A production build without it disables backend features instead of calling
 * localhost from a deployed page.
 */
const rawApiBase = import.meta.env.VITE_API_BASE?.trim().replace(/\/$/, "");

/** Backend base URL, or `null` when a production build has no backend URL. */
export const API_BASE = rawApiBase || (import.meta.env.PROD ? null : "http://localhost:8787");

/** Whether backend-backed features are available in this build. */
export const BACKEND_ENABLED = Boolean(API_BASE);

/** Error shown when a backend feature is used in a build without VITE_API_BASE. */
export const BACKEND_DISABLED_MESSAGE =
  "Backend features are disabled: VITE_API_BASE was not set when this site was built.";

/** Throw a clear error when backend access is not configured. */
export function requireApiBase() {
  if (!API_BASE) throw new Error(BACKEND_DISABLED_MESSAGE);
  return API_BASE;
}
