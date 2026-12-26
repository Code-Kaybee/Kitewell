import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildPolicy } from "../csp.js";

const root = path.resolve(import.meta.dirname, "..");
const directives = (policy) =>
  Object.fromEntries(policy.split("; ").map((part) => {
    const [name, ...sources] = part.split(" ");
    return [name, sources];
  }));

describe("page policy", () => {
  it("lists the backend and every preset host", () => {
    const connect = directives(buildPolicy({ apiBase: "https://api.example/base" }))["connect-src"];
    expect(connect).toEqual([
      "'self'",
      "https://api.example",
      "https://horizon-testnet.stellar.org",
      "https://soroban-testnet.stellar.org",
      "https://friendbot.stellar.org",
      "https://horizon-futurenet.stellar.org",
      "https://rpc-futurenet.stellar.org",
      "https:",
    ]);
  });

  it("allows the WalletConnect relay only for builds with a project id", () => {
    expect(directives(buildPolicy())["connect-src"]).not.toContain("wss://relay.walletconnect.com");
    expect(directives(buildPolicy({ walletConnect: true }))["connect-src"]).toContain("wss://relay.walletconnect.com");
  });

  it("can be limited to those hosts", () => {
    const connect = directives(buildPolicy({ anyHttps: false, fallbackApiBase: "http://localhost:8787" }))["connect-src"];
    expect(connect).not.toContain("https:");
    expect(connect).toContain("http://localhost:8787");
  });
});

describe("built page", () => {
  let outDir;
  let html;

  beforeAll(async () => {
    outDir = await mkdtemp(path.join(tmpdir(), "kitewell-csp-"));
    await build({ root, logLevel: "silent", build: { outDir, emptyOutDir: true, minify: false } });
    html = await readFile(path.join(outDir, "index.html"), "utf8");
  }, 60_000);
  afterAll(() => rm(outDir, { recursive: true, force: true }));

  it("carries the exact policy before anything it must cover", () => {
    const [meta, content] = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]*)">/);
    expect(content.replaceAll("&#39;", "'")).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; " +
        "manifest-src 'self'; worker-src 'self'; " +
        "connect-src 'self' https://horizon-testnet.stellar.org " +
        "https://soroban-testnet.stellar.org https://friendbot.stellar.org " +
        "https://horizon-futurenet.stellar.org https://rpc-futurenet.stellar.org https:; " +
        "base-uri 'none'; form-action 'self'; object-src 'none'",
    );
    expect(html.indexOf(meta)).toBeLessThan(html.search(/<(script|link|style)\b/));
  });

  it("has no inline script, inline style or third-party resource", () => {
    expect(html).not.toMatch(/<script(?![^>]*\ssrc=)/);
    expect(html).not.toMatch(/<style|\sstyle=|\son[a-z]+=/);
    expect(html).not.toMatch(/(src|href)="(https?:)?\/\//);
  });

  it("serves its own fonts", async () => {
    const files = await readdir(path.join(outDir, "assets"));
    expect(files.some((file) => /^dm-sans.*\.woff2$/.test(file))).toBe(true);
    expect(files.some((file) => /^syne.*\.woff2$/.test(file))).toBe(true);
    const css = await readFile(path.join(outDir, "assets", files.find((file) => file.endsWith(".css"))), "utf8");
    expect(css).not.toMatch(/fonts\.(googleapis|gstatic)\.com/);
  });
});
