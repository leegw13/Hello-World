const CACHE = "helloworld-static-v41";
const ASSETS = [
  "./", "./index.html", "./app.html", "./manifest.webmanifest", "./sw.js",
  "./css/style.css", "./live/index.html", "./live/live.css", "./live/live.js",
  "./live/microphone.js", "./live/pcm-worklet.js", "./live/inference-queue.js", "./live/offline-host.js",
  "./live/offline.css",
  "./live/captions.js", "./live/captions.css", "./js/live-view-controls.js",
  "./js/app.js", "./js/config.js",
  "./js/languages/kiosk.js",
  "./js/generated/app.bundle.js?v=15", "./data/generated/id.js?v=13", "./data/generated/vi.js?v=13",
  "./js/services/data-loader.js", "./js/services/history.js", "./js/services/translator.js",
  "./data/indonesia.json", "./data/vietnam.json", "./icons/icon-192.png", "./icons/icon-512.png",
  "./indonesia/index.html", "./vietnam/index.html"
].map(path => /^\.\/live\/.*\.(js|css)$/.test(path) ? `${path}?v=35` : path);
self.addEventListener("install", event => { event.waitUntil(caches.open(CACHE).then(async c => { for (const asset of ASSETS) { try { await c.add(asset); } catch (e) { if (e.name !== 'QuotaExceededError') throw e; } } }).then(() => self.skipWaiting())); });
self.addEventListener("activate", event => { event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener("fetch", event => {
  if (new URL(event.request.url).pathname.includes('/api/')) return;
  if (event.request.method !== "GET" || new URL(event.request.url).origin !== self.location.origin) return;
  event.respondWith(caches.match(event.request).then(cached => cached || fetch(event.request).then(response => {
    if (response.ok) {
      const copy = response.clone();
      caches.open(CACHE).then(cache => cache.put(event.request, copy));
    }
    return response;
  }).catch(() => event.request.mode === "navigate" ? caches.match("./index.html") : Response.error())));
});
