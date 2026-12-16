'use strict';
// Rohan Claude Control Center service worker: app-shell cache + Web Push.
// Only static UI assets are cached. API responses and user data are never cached.
const CACHE = 'rcc-static-v2';
const ASSETS = ['/', '/style.css', '/app.js', '/icon.svg', '/manifest.webmanifest'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(key => key.startsWith('rcc-static-') && key !== CACHE).map(key => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !ASSETS.includes(url.pathname)) return;
  // Network first for the shell so UI updates land immediately; cache is the fallback.
  event.respondWith(fetch(event.request).catch(() => caches.match(event.request)));
});

// ---- Web Push -------------------------------------------------------------
self.addEventListener('push', event => {
  let payload = {};
  try { payload = event.data ? event.data.json() : {}; } catch { payload = { title: 'RCC', body: '' }; }
  const title = typeof payload.title === 'string' && payload.title ? payload.title : 'Rohan Claude Control Center';
  const options = {
    body: typeof payload.body === 'string' ? payload.body : '',
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    tag: payload.tag || 'rcc',
    renotify: Boolean(payload.tag),
    data: payload.data && typeof payload.data === 'object' ? payload.data : {},
    requireInteraction: Boolean(payload.urgent)
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const data = event.notification.data || {};
  const target = data.url && typeof data.url === 'string' && data.url.startsWith('/') ? data.url : '/?view=' + encodeURIComponent(data.view || 'questions');
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
      for (const client of list) {
        if ('focus' in client) return client.focus().then(() => client.navigate ? client.navigate(target) : undefined);
      }
      return self.clients.openWindow(target);
    })
  );
});
