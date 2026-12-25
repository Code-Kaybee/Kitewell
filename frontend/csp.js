import { NETWORKS } from "./src/networkPresets.js";

/**
 * The page's Content-Security-Policy, added to the built `index.html` as a meta
 * tag because the static host cannot send headers. A meta tag cannot carry
 * `frame-ancestors`, `report-uri` or `sandbox`.
 */

/** Same default as `src/config.js`. */
const DEFAULT_API_BASE = "http://localhost:8787";
/** WalletConnect talks to its relay over a WebSocket, which `https:` does not cover. */
const WALLETCONNECT_RELAYS = ["wss://relay.walletconnect.com", "wss://relay.walletconnect.org"];

/**
 * @param {object} [options]
 * @param {string} [options.apiBase] Backend URL (`VITE_API_BASE`).
 * @param {boolean} [options.anyHttps] Also allow every other HTTPS host.
 *   Custom networks, federation and stellar.toml lookups use hosts that are not
 *   known at build time and stop working without it.
 * @param {boolean} [options.walletConnect] Allow the WalletConnect relay (the
 *   build has a project id).
 */
export function buildPolicy({ apiBase, anyHttps = true, walletConnect = false } = {}) {
  const presets = Object.values(NETWORKS).flatMap(({ horizonUrl, rpcUrl, friendbotUrl }) => [
    horizonUrl,
    rpcUrl,
    friendbotUrl,
  ]);
  const hosts = [apiBase || DEFAULT_API_BASE, ...presets]
    .filter(Boolean)
    .map((url) => new URL(url).origin);
  if (walletConnect) hosts.push(...WALLETCONNECT_RELAYS);
  return [
    "default-src 'none'",
    "script-src 'self'",
    // React sets style props through the DOM, which needs no 'unsafe-inline'.
    "style-src 'self'",
    "font-src 'self'",
    "img-src 'self' data:", // the address QR code is a data URL
    "manifest-src 'self'",
    "worker-src 'self'", // the offline service worker; without it `default-src 'none'` blocks it
    `connect-src 'self' ${[...new Set(hosts)].join(" ")}${anyHttps ? " https:" : ""}`,
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
  ].join("; ");
}

/** Adds the policy to built pages. The dev server is left alone: hot reload
 * needs inline scripts and a WebSocket. */
export function contentSecurityPolicy(options) {
  return {
    name: "kitewell-csp",
    apply: "build",
    transformIndexHtml: () => [
      {
        tag: "meta",
        attrs: { "http-equiv": "Content-Security-Policy", content: buildPolicy(options) },
        injectTo: "head-prepend", // it only covers what comes after it
      },
    ],
  };
}
