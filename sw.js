// Bump this number whenever you change the app files, so phones fetch the new version.
const CACHE = "food-logistics-v152";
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

// Online: always try the newest files first. Offline, or when the network doesn't answer in 4 seconds: use the saved copy
// (the newer one is still saved when it arrives).
// Only our own files (and Google's script host for the sync library) go through here.
// Database traffic is left alone.
let slowAt = 0;
self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  const url = new URL(e.request.url);
  if (url.origin !== location.origin && url.hostname !== "www.gstatic.com") return;
  const net = fetch(e.request, { cache: "no-cache" }).then((res) => {
    if (res.ok) {
      const copy = res.clone();
      e.waitUntil(caches.open(CACHE).then((c) => c.put(e.request, copy)));
    }
    return res;
  });
  const saved = () => caches.match(e.request);
  e.respondWith(new Promise((resolve, reject) => {
    // once one file has been waited for, the others of the same opening don't wait as long again
    const slow = setTimeout(() => { slowAt = Date.now(); saved().then((c) => { if (c) resolve(c); }); }, Date.now() - slowAt < 30000 ? 300 : 4000);
    net.then(
      (res) => { clearTimeout(slow); if (res.ok) resolve(res); else saved().then((c) => resolve(c || res)); },
      (err) => { clearTimeout(slow); saved().then((c) => { if (c) resolve(c); else reject(err); }); }
    );
  }));
});
