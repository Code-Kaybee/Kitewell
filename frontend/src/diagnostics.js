/**
 * Redaction and bounded global-error collection for crash diagnostics.
 *
 * The diagnostic bundle is only shown and copied on demand. It is never
 * written to browser storage, so a failure cannot grow storage or leak a
 * secret between sessions.
 *
 * Redaction mirrors the two places that already decide what is sensitive:
 * `backend/src/logRedact.js` (field names) and `frontend/src/persistentStore.js`
 * (value patterns).
 */

export const REDACTED = "[redacted]";

const MAX_ENTRIES = 20;

/** Field names removed from structured values, matched case-insensitively. */
const SENSITIVE_FIELDS = new Set([
  "password",
  "secret",
  "token",
  "authorization",
  "apikey",
  "seed",
  "sponsorseed",
  "privatekey",
  "signedxdr",
  "signedenvelope",
  "envelope",
  "innerxdr",
  "outerxdr",
]);

const STRING_PATTERNS = [
  // Stellar secret key (S…).
  /\bS[A-Z2-7]{55}\b/g,
  // Three-part bearer token such as a JWT.
  /\b[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\b/g,
  // Base64 signed envelope.
  /\bAAAAA[A-Za-z0-9+/]{70,}={0,2}/g,
  // Credentials embedded in a URL.
  /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi,
  // Sensitive assignments in free text.
  /((?:token|secret|api[-_ ]?key|authorization|signed[-_ ]?xdr|private[-_ ]?key|seed)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&#]+)/gi,
  // Sensitive query parameters.
  /([?&](?:auth|key|secret|token|password|api[-_]?key)=)[^&#\s]*/gi,
];

const CREDENTIAL_REPLACEMENT = "$1" + REDACTED + "@";
const ASSIGNMENT_REPLACEMENT = "$1" + REDACTED;
const QUERY_REPLACEMENT = "$1" + REDACTED;

/** Redact every known secret pattern from a string. */
export function redactText(value) {
  let text = typeof value === "string" ? value : String(value ?? "");
  if (!text) return text;
  text = text.replace(STRING_PATTERNS[3], CREDENTIAL_REPLACEMENT);
  text = text.replace(STRING_PATTERNS[5], QUERY_REPLACEMENT);
  text = text.replace(STRING_PATTERNS[4], ASSIGNMENT_REPLACEMENT);
  text = text.replace(STRING_PATTERNS[0], REDACTED);
  text = text.replace(STRING_PATTERNS[1], REDACTED);
  text = text.replace(STRING_PATTERNS[2], REDACTED);
  return text;
}

const normalizeName = (name) => String(name).trim().toLowerCase().replace(/[_-]/g, "");

/**
 * Deep-copy a value with sensitive fields and secret patterns removed.
 * Errors are flattened to name/message/stack so a custom `toJSON` cannot
 * smuggle data out.
 */
export function redactValue(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactText(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Error) {
    return {
      name: redactText(value.name || "Error"),
      message: redactText(value.message || ""),
      ...(value.stack ? { stack: redactText(value.stack) } : {}),
    };
  }
  if (depth > 6) return REDACTED;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redactValue(item, depth + 1));
  if (typeof value === "object") {
    const copy = {};
    for (const [key, entry] of Object.entries(value).slice(0, 50)) {
      copy[key] = SENSITIVE_FIELDS.has(normalizeName(key))
        ? REDACTED
        : redactValue(entry, depth + 1);
    }
    return copy;
  }
  return redactText(String(value));
}

function messageOf(value) {
  if (value instanceof Error) return value.message || value.name || "Error";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Bounded in-memory collection of uncaught errors and unhandled rejections.
 *
 * `start()` is idempotent, so React Strict Mode mounting twice cannot register
 * the listeners twice. Nothing here touches storage.
 */
export function createGlobalErrorCollector({
  target = globalThis,
  maxEntries = MAX_ENTRIES,
  now = Date.now,
} = {}) {
  let entries = [];
  let started = false;
  const listeners = new Set();

  const notify = () => {
    const snapshot = entries.slice();
    for (const listener of [...listeners]) {
      try {
        listener(snapshot);
      } catch {
        // A broken listener must not break error collection.
      }
    }
  };

  const record = (kind, value, extra = {}) => {
    const entry = {
      kind,
      at: new Date(now()).toISOString(),
      message: redactText(messageOf(value)),
      ...extra,
    };
    entries = [...entries.slice(-(Math.max(1, maxEntries) - 1)), entry];
    notify();
    return entry;
  };

  const onError = (event) => {
    record("error", event?.error ?? event?.message ?? "Uncaught error", {
      ...(event?.filename ? { source: redactText(event.filename) } : {}),
      ...(Number.isFinite(event?.lineno) ? { line: event.lineno } : {}),
      ...(Number.isFinite(event?.colno) ? { column: event.colno } : {}),
    });
  };

  const onRejection = (event) => {
    record("unhandledrejection", event?.reason ?? "Unhandled rejection");
  };

  return {
    start() {
      if (started) return;
      started = true;
      target?.addEventListener?.("error", onError);
      target?.addEventListener?.("unhandledrejection", onRejection);
    },
    stop() {
      if (!started) return;
      started = false;
      target?.removeEventListener?.("error", onError);
      target?.removeEventListener?.("unhandledrejection", onRejection);
    },
    record,
    getEntries: () => entries.slice(),
    clear() {
      entries = [];
      notify();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    isStarted: () => started,
  };
}

/** Process-wide collector. `main.jsx` starts it once before rendering. */
export const globalErrorCollector = createGlobalErrorCollector();

const APP_VERSION =
  (typeof import.meta !== "undefined" && import.meta.env?.VITE_APP_VERSION) || "0.1.0";

/**
 * Build a copyable diagnostic bundle. Every string is redacted and the result
 * is plain data, so rendering it cannot execute anything.
 *
 * @param {object} input
 * @param {string} [input.componentName]
 * @param {unknown} [input.error]
 * @param {string|null} [input.networkId]
 * @param {Array<object>} [input.globalErrors]
 * @param {string} [input.userAgent]
 * @param {string} [input.url]
 * @param {Function} [input.now]
 */
export function buildDiagnosticBundle({
  componentName = "Kitewell",
  error = null,
  networkId = null,
  globalErrors = [],
  userAgent = typeof navigator !== "undefined" ? navigator.userAgent : "",
  url = typeof location !== "undefined" ? location.href : "",
  now = Date.now,
} = {}) {
  return redactValue({
    app: "Kitewell",
    version: APP_VERSION,
    generatedAt: new Date(now()).toISOString(),
    networkId,
    component: componentName,
    browser: userAgent,
    url,
    error,
    globalErrors: Array.isArray(globalErrors) ? globalErrors : [],
  });
}

/** Serialise a bundle for display and copying. */
export function formatDiagnosticBundle(bundle) {
  try {
    return JSON.stringify(redactValue(bundle), null, 2);
  } catch {
    return JSON.stringify({ app: "Kitewell", error: "Diagnostics unavailable" });
  }
}
