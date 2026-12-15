// Garde l'interface en cache ; les recherches passent toujours par le réseau.
const CACHE = "serrecheap-v39";
const SHELL = ["./", "index.html", "style.css?v=39", "app.js?v=39", "config.js", "share.html", "manifest.webmanifest",
  "icons/icon-192.png?v=2", "icons/icon-512.png?v=2"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  if (url.pathname.endsWith("/version.json")) return; // toujours lu sur le serveur, jamais gardé
  // réseau d'abord pour avoir la dernière version, cache si hors ligne
  e.respondWith(
    fetch(url.href, { cache: "no-cache", credentials: "same-origin" }).then((r) => {
      const copy = r.clone();
      caches.open(CACHE).then((c) => c.put(e.request, copy));
      return r;
    }).catch(() => caches.match(e.request).then((m) => m || caches.match("index.html"))),
  );
});

// ---------- notifications (groupes surveillés) ----------
self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: "SerreCheap", body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || "SerreCheap", {
    body: d.body || "", icon: "icons/icon-192.png", badge: "icons/icon-192.png", data: { url: d.url || "./" },
  }));
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(self.clients.openWindow(e.notification.data && e.notification.data.url || "./"));
});
