// Bump this number whenever you change the app files, so phones fetch the new version.
const CACHE = "food-logistics-v130";
const FILES = ["./", "index.html", "sync.js", "manifest.json", "icons/icon-192.png", "icons/icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)));
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

// Online: always try the newest files first. Offline: use the saved copy.
// Only our own files (and Google's script host for the sync library) go through here.
// Database traffic is left alone.
self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  const url = new URL(e.request.url);
  if (url.origin !== location.origin && url.hostname !== "www.gstatic.com") return;
  // A slow or failing network (a weak signal, the site down) never leaves the app blank: after a few seconds,
  // or on an error page, the saved copy is used. The newest files still replace the copy whenever they arrive.
  const page = e.request.mode === "navigate";
  const net = fetch(e.request, { cache: "no-cache" }).then((res) => {
    if (res.ok) {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(e.request, copy));
    }
    return res;
  });
  const cached = () => caches.match(e.request, { ignoreSearch: page }).then((r) => r || (page ? caches.match("index.html") : null));
  e.respondWith(new Promise((resolve) => {
    let done = false;
    const give = (r) => { if (!done && r) { done = true; resolve(r); } };
    const timer = setTimeout(() => cached().then(give), page ? 4000 : 6000);
    net.then((res) => {
      if (res.ok) { clearTimeout(timer); give(res); return; }
      cached().then((c) => { clearTimeout(timer); give(c || res); });
    }).catch(() => cached().then((c) => { clearTimeout(timer); give(c || Response.error()); }));
  }));
});
