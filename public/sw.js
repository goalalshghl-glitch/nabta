// Offline shell. Page loads are network-first, so a new version is picked up
// on the next online visit; files are served from cache only when offline.
// Paths are relative so the app also works under a sub-path (e.g. GitHub Pages).
const CACHE = "nabta-shell-0.6.0";
const SHELL = ["./", "./index.html", "./manifest.webmanifest", "./icon.svg", "./icon-192.png"];
self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(SHELL)));
  self.skipWaiting();
});
self.addEventListener("activate", event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener("fetch", event => {
  const req = event.request;
  if (req.method !== "GET" || new URL(req.url).origin !== self.location.origin) return;
  const save = response => {
    if (response.ok) { const copy = response.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
    return response;
  };
  if (req.mode === "navigate") {
    event.respondWith(fetch(req).then(save).catch(() => caches.match(req).then(r => r || caches.match("./index.html"))));
    return;
  }
  // Hashed build assets never change: cache first.
  event.respondWith(caches.match(req).then(cached => cached || fetch(req).then(save)));
});
