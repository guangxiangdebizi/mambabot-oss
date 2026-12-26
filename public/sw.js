// MambaBot Service Worker:
// 1. Reliable Android/desktop system notifications + deep-link click routing (/#<convId>, /#~<page>/<…>).
// 2. Web Push from the server (src/webpush.js): shown even with every tab closed or the phone locked.
// 3. Lightweight static shell cache (network-first for HTML, stale-while-revalidate for icons/CSS/JS);
//    the page lists what it loaded ('mambabot:warm') so the very first visit also works offline.
// 4. Strictly bypasses /api/*, /internal/*, /s/*, and non-GET requests so SSE/live streams stay untouched.

const CACHE = 'mambabot-shell-v0.29';
const PRECACHE = ['/icon.svg', '/icon-192.png', '/icon-512.png', '/manifest.webmanifest'];
const NAV_WAIT_MS = 4000; // a stalled network (not an absent one) gets the cached page after this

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
    const net = fetch(req).then((res) => {
      if (res.ok) {
        const clone = res.clone();
        caches.open(CACHE).then((c) => c.put(req, clone)).catch(() => {});
      }
      return res;
    });
    net.catch(() => {});
    const cached = () => caches.match(req).then((hit) => hit || caches.match('/'));
    // The server being down behind a proxy (5xx) is no reason for an error page either.
    const fromNet = net.then((res) => (res.status >= 500 ? cached().then((hit) => hit || res) : res));
    const late = new Promise((resolve) => { setTimeout(resolve, NAV_WAIT_MS); }).then(cached).then((hit) => hit || fromNet);
    event.respondWith(Promise.race([fromNet, late]).catch(() => cached().then((hit) => hit || net)));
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

// The page tells what it loaded; keep those (and only the current version of each file).
self.addEventListener('message', (event) => {
  if (event.data?.type !== 'mambabot:warm' || !Array.isArray(event.data.urls)) return;
  const urls = event.data.urls.map((u) => new URL(u, self.location.origin))
    .filter((u) => u.origin === self.location.origin && (u.pathname === '/' || /\.(?:js|css|svg|png|webmanifest)$/i.test(u.pathname)));
  event.waitUntil(caches.open(CACHE).then(async (cache) => {
    const current = new Map(urls.map((u) => [u.pathname, u.href]));
    for (const key of await cache.keys()) {
      const k = new URL(key.url);
      if (k.pathname !== '/' && current.has(k.pathname) && current.get(k.pathname) !== k.href) await cache.delete(key);
    }
    for (const u of urls) if (!(await cache.match(u.href))) await cache.add(u.href).catch(() => {});
  }).catch(() => {}));
});

self.addEventListener('push', (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch { d = { body: event.data?.text() || '' }; }
  event.waitUntil(self.registration.showNotification(d.title || 'MambaBot', {
    body: d.body || '',
    tag: d.id || undefined,
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    timestamp: Date.parse(d.ts) || Date.now(),
    requireInteraction: d.severity === 'urgent',
    data: { convId: d.convId || null, url: d.url || null },
  }));
});

// The browser renewed the subscription: tell the server the new address in place of the old one.
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    let sub = event.newSubscription;
    if (!sub) {
      let key = event.oldSubscription?.options?.applicationServerKey;
      if (!key) {
        const { publicKey } = await (await fetch('/api/notifications/vapid-key')).json();
        const bin = atob(publicKey.replace(/-/g, '+').replace(/_/g, '/'));
        key = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      }
      sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    }
    await fetch('/api/notifications/push-sub', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription: sub.toJSON(), replaces: event.oldSubscription?.endpoint || '' }),
    });
  })().catch(() => {}));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const targetUrl = data.convId ? `/#${encodeURIComponent(data.convId)}` : (data.url || '/');
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of all) {
      if (new URL(client.url).origin === self.location.origin) {
        await client.focus().catch(() => {}); // refused without a real tap; the message still opens the chat
        client.postMessage({ type: 'mambabot:open-conv', convId: data.convId || null, url: targetUrl });
        return;
      }
    }
    await self.clients.openWindow(targetUrl);
  })());
});
