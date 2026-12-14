/* Sowft DocuCore service worker — network-first for the UI shell.
 *
 * Caches ONLY same-origin GET requests for static UI assets
 * (/js/, /css/, /icons/, the manifest, /sw.js itself is never cached).
 * API/auth/OCR traffic always hits the network. Bump CACHE_VERSION on
 * UI releases; old caches are deleted on activate.
 */
const CACHE_VERSION = "sowft-ui-v2";
const CACHEABLE_PREFIXES = ["/js/", "/css/", "/icons/"];
const CACHEABLE_FILES = new Set(["/manifest.webmanifest"]);

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  const cacheable = CACHEABLE_FILES.has(url.pathname) || CACHEABLE_PREFIXES.some((p) => url.pathname.startsWith(p));
  if (!cacheable) return;
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response && response.ok) {
          const copy = response.clone();
          caches.open(CACHE_VERSION).then((cache) => cache.put(request, copy));
        }
        return response;
      })
      .catch(() => caches.match(request))
  );
});
