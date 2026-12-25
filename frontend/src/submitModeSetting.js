/**
 * Where signed envelopes are submitted: directly to Horizon / Soroban RPC
 * ("direct", the default) or through the backend submission route
 * ("backend"). The setting is stored in localStorage and read at submit time.
 */

export const SUBMIT_MODE_STORAGE_KEY = "kitewell.submitMode";
export const SUBMIT_MODES = Object.freeze({
  DIRECT: "direct",
  BACKEND: "backend",
});

export function getSubmitMode() {
  try {
    return globalThis.localStorage?.getItem(SUBMIT_MODE_STORAGE_KEY) === SUBMIT_MODES.BACKEND
      ? SUBMIT_MODES.BACKEND
      : SUBMIT_MODES.DIRECT;
  } catch {
    return SUBMIT_MODES.DIRECT;
  }
}

export function setSubmitMode(mode) {
  const next = mode === SUBMIT_MODES.BACKEND ? SUBMIT_MODES.BACKEND : SUBMIT_MODES.DIRECT;
  try {
    globalThis.localStorage?.setItem(SUBMIT_MODE_STORAGE_KEY, next);
  } catch {
    // Storage may be unavailable (private mode); the default stays direct.
  }
  return next;
}

export function isBackendSubmitEnabled() {
  return getSubmitMode() === SUBMIT_MODES.BACKEND;
}
