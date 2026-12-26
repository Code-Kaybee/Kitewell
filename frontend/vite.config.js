import path from "node:path";
import { createRequire } from "node:module";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

import { contentSecurityPolicy } from "./csp.js";
import { offlineShell } from "./pwa.js";

const require = createRequire(import.meta.url);
const bufferPath = path.dirname(require.resolve("buffer/"));

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, import.meta.dirname, "VITE_");
  const csp = {
    apiBase: env.VITE_API_BASE,
    // A production build without VITE_API_BASE has backend features disabled,
    // so its policy does not allow the dev localhost backend either.
    fallbackApiBase: mode === "production" ? null : "http://localhost:8787",
    anyHttps: env.VITE_CSP_PRESET_HOSTS_ONLY !== "true",
    walletConnect: Boolean(env.VITE_WALLETCONNECT_PROJECT_ID),
  };
  return {
    base: '/kitewell/',
    plugins: [react(), contentSecurityPolicy(csp), offlineShell()],
    build: {
      rolldownOptions: {
        output: {
          // The Stellar SDK changes rarely and is shared by every panel. A
          // stable vendor chunk keeps it out of the entry chunk (#833).
          codeSplitting: {
            groups: [
              {
                name: "stellar-sdk",
                test: /node_modules[\\/]@stellar[\\/]/,
              },
            ],
          },
        },
      },
    },
    resolve: {
      alias: {
        buffer: bufferPath,
      },
    },
    define: {
      global: "globalThis",
    },
    optimizeDeps: {
      include: ["buffer"],
    },
    server: {
      proxy: {
        "/api": "http://localhost:8787",
        "/health": "http://localhost:8787",
      },
    },
  };
});
