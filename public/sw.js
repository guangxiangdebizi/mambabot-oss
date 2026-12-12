// Minimal Service Worker for MambaBot:
// 1. Enables reliable Android/desktop system notifications via registration.showNotification().
// 2. Deep-links notification clicks straight to the target conversation (/#<convId>).
// 3. Safely avoids intercepting /api/ or SSE traffic so live streams stay untouched.

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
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
