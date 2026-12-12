// MambaBot Service Worker:
// 1. Reliable Android/desktop system notifications + deep-link click routing (/#<convId>).
// 2. Lightweight static shell cache (network-first for HTML, stale-while-revalidate for icons/CSS/JS).
// 3. Strictly bypasses /api/*, /internal/*, /s/*, and non-GET requests so SSE/live streams stay untouched.

const CACHE = 'mambabot-shell-v0.20';
const PRECACHE = ['/icon.svg', '/icon-192.png', '/icon-512.png', '/manifest.webmanifest'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(PRECACHE)).catch(() => {}));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/internal/') || url.pathname.startsWith('/s/')) return;

  // Navigation requests: network-first with cached fallback so updates always land cleanly.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).then((res) => {
        if (res.ok) {
          const clone = res.clone();
          caches.open(CACHE).then((c) => c.put(req, clone)).catch(() => {});
        }
        return res;
      }).catch(() => caches.match(req).then((hit) => hit || caches.match('/'))),
    );
    return;
  }

  // Static assets: stale-while-revalidate for fast PWA cold starts.
  if (/\.(?:js|css|svg|png|webmanifest)$/i.test(url.pathname)) {
    event.respondWith(
      caches.open(CACHE).then(async (cache) => {
        const hit = await cache.match(req);
        const fresh = fetch(req).then((res) => {
          if (res.ok) cache.put(req, res.clone()).catch(() => {});
          return res;
        }).catch(() => hit);
        return hit || fresh;
      }),
    );
  }
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const targetUrl = data.convId ? `/#${encodeURIComponent(data.convId)}` : (data.url || '/');
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of all) {
      if (new URL(client.url).origin === self.location.origin) {
        await client.focus();
        client.postMessage({ type: 'mambabot:open-conv', convId: data.convId || null, url: targetUrl });
        return;
      }
    }
    await self.clients.openWindow(targetUrl);
  })());
});
