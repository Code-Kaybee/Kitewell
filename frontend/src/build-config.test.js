import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (file) => readFileSync(path.join(here, file), "utf8");

describe("bundle configuration", () => {
  it("keeps the /kitewell/ base path and a stable Stellar SDK chunk", () => {
    const config = read("../vite.config.js");
    expect(config).toContain("base: '/kitewell/'");
    expect(config).toContain('name: "stellar-sdk"');
    expect(config).toContain("@stellar");
  });

  it("initialises the Buffer polyfill before the SDK is imported", () => {
    const main = read("main.jsx");
    const polyfill = main.indexOf('import "./bufferPolyfill"');
    expect(polyfill).toBeGreaterThanOrEqual(0);
    expect(polyfill).toBeLessThan(main.indexOf('import App from "./App.jsx"'));
    expect(read("bufferPolyfill.js")).toContain("globalThis.Buffer = Buffer");
  });

  it("loads the QR module and the storage page on demand", () => {
    const qr = read("addressQr.js");
    expect(qr).toContain('await import("qrcode")');
    expect(qr).not.toMatch(/^import .*"qrcode"/m);
    expect(read("main.jsx")).toContain('lazy(() => import("./BrowserStorageSettings.jsx"))');
  });

  it("loads heavy Lab panels lazily", () => {
    const app = read("App.jsx");
    for (const panel of [
      "LabAdminPanel",
      "LabContractState",
      "ContractInspector",
      "CommitRevealPanel",
      "AccountPortfolio",
      "AccountOperationExport",
      "MultisigCosignPanel",
      "TransactionHashLookup",
      "ComposePanel",
    ]) {
      expect(app).toContain(`lazy(() => import("./${panel}"))`);
      expect(app).not.toMatch(new RegExp(`^import ${panel} from`, "m"));
    }
    expect(app).toContain('await import("./envelopeDecoder")');
  });

  it("removed the unreferenced App check file", () => {
    expect(readdirSync(here)).not.toContain("__App_check.jsx");
    const files = readdirSync(here).filter((file) => (file.endsWith(".jsx") || file.endsWith(".js")) && !file.includes(".test."));
    expect(files.some((file) => read(file).includes("__App_check"))).toBe(false);
  });

  it("ships a bundle report script, a budget file and a CI budget check", () => {
    const pkg = JSON.parse(read("../package.json"));
    expect(pkg.scripts["bundle:report"]).toContain("bundle-report.mjs");
    const budget = JSON.parse(read("../bundle-budget.json"));
    expect(budget.regressionMarginPercent).toBeGreaterThan(0);
    expect(budget.baseline.entryGzipBytes).toBeGreaterThan(0);
    expect(budget.baseline.totalGzipBytes).toBeGreaterThan(0);
    expect(existsSync(path.join(here, "../scripts/bundle-report.mjs"))).toBe(true);
    const ci = readFileSync(path.join(here, "../../.github/workflows/ci.yml"), "utf8");
    expect(ci).toContain("bundle:report");
    expect(ci).toContain("frontend-bundle-report");
  });
});
