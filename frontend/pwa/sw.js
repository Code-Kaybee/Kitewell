/*
 * Kitewell service worker. `pwa.js` fills in RELEASE and PRECACHE when it builds.
 *
 * It keeps the app shell and static assets of ONE release in a cache of their
 * own and serves them without the network. It only ever answers same-origin GET
 * requests for those files and for page navigations. Everything else, which
 * includes every API, Horizon and RPC call, is left alone, so no network data
 * is cached here.
 *
 * A new release installs next to the old one and waits. The page asks the user
 * and then sends SKIP_WAITING, so a half-completed flow is never interrupted.
 */
const RELEASE = "__RELEASE__";
const PRECACHE = "__PRECACHE__";
const CACHE_PREFIX = "kitewell-shell-";
const CACHE = CACHE_PREFIX + RELEASE;

const scopeUrl = () => new URL(self.registration.scope);
const shellUrl = () => new URL("./", scopeUrl()).href;
const precachedUrls = () => PRECACHE.map((path) => new URL(path, scopeUrl()).href);
const precachedPaths = () => new Set(precachedUrls().map((url) => new URL(url).pathname));

self.addEventListener("install", (event) => {
  // `reload` skips the HTTP cache so a release never mixes in stale files.
  // addAll fails as a whole: a partly cached release is never activated.
  event.waitUntil(
    caches.open(CACHE).then((cache) =>
      cache.addAll(precachedUrls().map((url) => new Request(url, { cache: "reload" }))),
    ),
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(
          names
            .filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE)
            .map((name) => caches.delete(name)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

async function fromShellCache(url) {
  const cache = await caches.open(CACHE);
  return cache.match(url, { ignoreSearch: true });
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === "navigate") {
    if (!url.pathname.startsWith(scopeUrl().pathname)) return;
    // One page serves every route, so a reload offline lands on the shell.
    event.respondWith(
      fromShellCache(shellUrl()).then((cached) => cached || fetch(request)),
    );
    return;
  }

  if (precachedPaths().has(url.pathname)) {
    event.respondWith(fromShellCache(url.href).then((cached) => cached || fetch(request)));
  }
});
