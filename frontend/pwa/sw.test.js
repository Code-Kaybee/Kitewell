import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { releaseId, renderServiceWorker } from "../pwa.js";

const template = readFileSync(path.join(import.meta.dirname, "sw.js"), "utf8");
const ORIGIN = "https://example.github.io";
const SCOPE = `${ORIGIN}/kitewell/`;
const FILES = ["index.html", "assets/index-abc.js", "assets/index-abc.css", "manifest.webmanifest", "favicon.svg"];

/** Runs the real worker source against an in-memory cache and a scripted network. */
function boot({ release = "r1", files = FILES, network = {}, existing = {} } = {}) {
  const stores = new Map(Object.entries(existing).map(([name, urls]) => [name, new Map(urls.map((u) => [u, `old:${u}`]))]));
  const listeners = {};
  const fetched = [];
  const fetchStub = vi.fn(async (request) => {
    const url = typeof request === "string" ? request : request.url;
    fetched.push(url);
    if (url in network) {
      if (network[url] instanceof Error) throw network[url];
      return network[url];
    }
    return `net:${url}`;
  });
  const strip = (url) => String(url).split("?")[0];
  const caches = {
    async open(name) {
      if (!stores.has(name)) stores.set(name, new Map());
      const store = stores.get(name);
      return {
        async addAll(requests) {
          const staged = [];
          for (const request of requests) staged.push([strip(request.url), await fetchStub(request)]);
          staged.forEach(([url, response]) => store.set(url, response)); // all or nothing
        },
        async match(url) {
          return store.get(strip(url));
        },
      };
    },
    async keys() {
      return [...stores.keys()];
    },
    async delete(name) {
      return stores.delete(name);
    },
  };
  const self = {
    registration: { scope: SCOPE },
    location: { origin: ORIGIN },
    clients: { claim: vi.fn(async () => {}) },
    skipWaiting: vi.fn(),
    addEventListener: (type, fn) => { listeners[type] = fn; },
  };
  const source = renderServiceWorker(template, { release, files });
  new Function("self", "caches", "fetch", "Request", source)(self, caches, fetchStub, class {
    constructor(url, init) { this.url = url; this.init = init; }
  });

  const run = async (type, event = {}) => {
    let pending = Promise.resolve();
    await listeners[type]({ ...event, waitUntil: (p) => { pending = p; } });
    await pending;
  };
  const request = (url, init = {}) => {
    let answer;
    let handled = false;
    listeners.fetch({
      request: { url, method: "GET", mode: "cors", ...init },
      respondWith: (p) => { handled = true; answer = Promise.resolve(p); },
    });
    return { handled, answer };
  };
  return { self, stores, run, request, fetched, fetchStub };
}

describe("service worker build", () => {
  it("fills in the release and the file list", () => {
    const source = renderServiceWorker(template, { release: "abc123", files: FILES });
    expect(source).toContain('const RELEASE = "abc123"');
    expect(source).toContain('"./"'); // index.html is cached as the scope's own page
    expect(source).not.toContain("__RELEASE__");
    expect(source).not.toContain("__PRECACHE__");
  });

  it("gives a release a new id whenever any file changes", () => {
    const a = releaseId([["a.js", Buffer.from("1")], ["b.js", Buffer.from("2")]]);
    expect(releaseId([["a.js", Buffer.from("1")], ["b.js", Buffer.from("2")]])).toBe(a);
    expect(releaseId([["a.js", Buffer.from("1")], ["b.js", Buffer.from("3")]])).not.toBe(a);
    expect(releaseId([["a.js", Buffer.from("1")], ["c.js", Buffer.from("2")]])).not.toBe(a);
  });
});

describe("service worker", () => {
  it("precaches the whole release, skipping the HTTP cache", async () => {
    const { run, stores, fetchStub } = boot();
    await run("install");
    expect([...stores.get("kitewell-shell-r1").keys()].sort()).toEqual([
      `${SCOPE}`, `${SCOPE}assets/index-abc.css`, `${SCOPE}assets/index-abc.js`, `${SCOPE}favicon.svg`, `${SCOPE}manifest.webmanifest`,
    ].sort());
    expect(fetchStub.mock.calls.every(([request]) => request.init?.cache === "reload")).toBe(true);
  });

  it("does not install a partly cached release", async () => {
    const { run, stores } = boot({ network: { [`${SCOPE}assets/index-abc.js`]: new Error("offline") } });
    await expect(run("install")).rejects.toThrow("offline");
    expect(stores.get("kitewell-shell-r1")?.size ?? 0).toBe(0);
  });

  it("does not take over until the page asks", async () => {
    const { run, self } = boot();
    await run("install");
    expect(self.skipWaiting).not.toHaveBeenCalled();
    await run("message", { data: { type: "SKIP_WAITING" } });
    expect(self.skipWaiting).toHaveBeenCalledTimes(1);
    await run("message", { data: { type: "other" } });
    expect(self.skipWaiting).toHaveBeenCalledTimes(1);
  });

  it("replaces an older release's cache but leaves other caches alone", async () => {
    const { run, stores, self } = boot({ release: "r2", existing: { "kitewell-shell-r1": ["x"], "someone-else": ["y"] } });
    await run("install");
    await run("activate");
    expect([...stores.keys()].sort()).toEqual(["kitewell-shell-r2", "someone-else"]);
    expect(self.clients.claim).toHaveBeenCalled();
  });

  it("loads the shell for a reload while offline, on any route in scope", async () => {
    const { run, request, fetched } = boot();
    await run("install");
    fetched.length = 0;
    for (const url of [SCOPE, `${SCOPE}?network=TESTNET`, `${SCOPE}some/route`]) {
      const result = request(url, { mode: "navigate" });
      expect(result.handled).toBe(true);
      expect(await result.answer).toBe(`net:${SCOPE}`); // the cached shell, not a network response
    }
    expect(fetched).toEqual([]);
  });

  it("serves precached assets from the cache, even with a cache-busting query", async () => {
    const { run, request, fetched } = boot();
    await run("install");
    fetched.length = 0;
    const result = request(`${SCOPE}assets/index-abc.js?v=1`);
    expect(result.handled).toBe(true);
    expect(await result.answer).toBe(`net:${SCOPE}assets/index-abc.js`);
    expect(fetched).toEqual([]);
  });

  it("never touches API, Horizon or RPC traffic, other origins or non-GET requests", async () => {
    const { run, request } = boot();
    await run("install");
    for (const url of [
      "https://horizon-testnet.stellar.org/accounts/GABC",
      "https://soroban-testnet.stellar.org/",
      "http://localhost:8787/api/registry",
      `${ORIGIN}/api/registry`, // same origin, but not part of the release
      `${SCOPE}api/network`,
      `${SCOPE}not-in-the-release.js`,
    ]) {
      expect(request(url).handled, url).toBe(false);
    }
    expect(request(`${SCOPE}assets/index-abc.js`, { method: "POST" }).handled).toBe(false);
    expect(request("https://horizon-testnet.stellar.org/", { mode: "navigate" }).handled).toBe(false);
  });

  it("caches nothing but the release", async () => {
    const { run, request, stores } = boot();
    await run("install");
    const before = [...stores.get("kitewell-shell-r1").keys()].sort();
    request("https://horizon-testnet.stellar.org/accounts/GABC");
    request(`${SCOPE}api/network`);
    expect([...stores.get("kitewell-shell-r1").keys()].sort()).toEqual(before);
  });
});
