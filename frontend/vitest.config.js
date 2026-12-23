import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    globals: false,
    // JSX files can opt into jsdom with @vitest-environment jsdom.
    include: ["src/**/*.test.{js,jsx}", "pwa/**/*.test.js"],
    setupFiles: ["src/sequenceCoordinator.setup.js"],
    coverage: {
      provider: "v8",
      reporter: ["json-summary", "lcov"],
      reportsDirectory: "coverage",
      include: ["src/**/*.{js,jsx}", "pwa/**/*.js"],
      exclude: ["src/**/*.test.{js,jsx}", "src/test-harness/**", "src/**/*.d.ts", "pwa/**/*.test.js"],
      all: true,
    },
  },
});
