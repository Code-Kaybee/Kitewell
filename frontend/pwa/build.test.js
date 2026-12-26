import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "..");

async function files(dir, prefix = "") {
  const found = [];
  for (const entry of await readdir(path.join(dir, prefix), { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...(await files(dir, relative)));
    else found.push(relative);
  }
  return found;
}

describe("built offline shell", () => {
  let outDir;
  let built;
  let worker;
  let precache;

  beforeAll(async () => {
    outDir = await mkdtemp(path.join(tmpdir(), "kitewell-pwa-"));
    await build({ root, logLevel: "silent", build: { outDir, emptyOutDir: true } });
    built = await files(outDir);
    worker = await readFile(path.join(outDir, "sw.js"), "utf8");
    precache = JSON.parse(worker.match(/const PRECACHE = (\[.*\]);/)[1]);
  }, 120_000);
  afterAll(() => rm(outDir, { recursive: true, force: true }));

  it("writes a worker with a release id and no leftover placeholders", () => {
    expect(worker).toMatch(/const RELEASE = "[0-9a-f]{12}";/);
    // Asset hashes may contain "__", so look for the placeholders themselves.
    expect(worker).not.toMatch(/__(RELEASE|PRECACHE)__/);
  });

  it("precaches the page, every script and style, and the fonts, but not itself", () => {
    expect(precache).toContain("./");
    expect(precache).not.toContain("index.html");
    expect(precache).not.toContain("sw.js");
    const assets = built.filter((file) => file.startsWith("assets/"));
    for (const file of assets.filter((f) => /\.(js|css|woff2)$/.test(f))) expect(precache).toContain(file);
    expect(precache.some((file) => /^assets\/dm-sans.*\.woff2$/.test(file))).toBe(true);
    expect(precache.some((file) => /^assets\/syne.*\.woff2$/.test(file))).toBe(true);
  });

  it("skips the font formats that no worker-capable browser needs", () => {
    expect(precache.filter((file) => file.endsWith(".woff"))).toEqual([]);
  });

  it("lists nothing that is not in the build", () => {
    for (const file of precache) expect(file === "./" ? built.includes("index.html") : built.includes(file), file).toBe(true);
  });

  it("ships an installable manifest under the site scope", async () => {
    const manifest = JSON.parse(await readFile(path.join(outDir, "manifest.webmanifest"), "utf8"));
    expect(manifest).toMatchObject({ short_name: "Kitewell", display: "standalone", start_url: "./", scope: "./" });
    const sizes = manifest.icons.map((icon) => icon.sizes);
    expect(sizes).toContain("192x192");
    expect(sizes).toContain("512x512");
    expect(manifest.icons.some((icon) => icon.purpose === "maskable")).toBe(true);
    for (const icon of manifest.icons) expect(built, icon.src).toContain(icon.src);
    expect(precache).toContain("manifest.webmanifest");
  });

  it("links the manifest from the page", async () => {
    const html = await readFile(path.join(outDir, "index.html"), "utf8");
    expect(html).toMatch(/<link rel="manifest" href="\/kitewell\/manifest\.webmanifest"/);
    expect(html).toMatch(/<meta name="theme-color"/);
  });

  it("has no way to cache anything but the release", () => {
    // Only addAll during install writes to a cache; there is no per-request put.
    expect(worker).not.toMatch(/\.put\(/);
    expect(worker.match(/\.addAll\(/g)).toHaveLength(1);
  });
});
