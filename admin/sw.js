/* Aplicația panoului: ecranul se deschide rapid; datele vin mereu proaspete de la server */
const CACHE = 'fr-admin-v11';
const SHELL = ['./', './index.html', './admin.css', './admin.js', './manifest.webmanifest', './icon-192.png', './icon-512.png'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.pathname.startsWith('/api/')) return; // never cache data or logins
  // network first, cache as fallback (works with a weak signal)
  e.respondWith(fetch(e.request).then((r) => {
    if (r.ok && url.origin === location.origin && url.pathname.includes('/admin/')) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
    return r;
  }).catch(() => caches.match(e.request)));
});

// notifications sent by the site (a new order, a problem): shown even when the app is closed
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (x) { try { d = { body: e.data.text() }; } catch (y) {} }
  e.waitUntil(self.registration.showNotification(d.title || 'Florin Roșca · Administrare', {
    body: d.body || '', icon: './icon-192.png', badge: './icon-192.png', tag: d.tag || undefined, data: { url: d.url || './' }
  }));
});
// a tap opens the panel at the right section
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || './', self.registration.scope);
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    const open = list.find((c) => c.url.startsWith(self.registration.scope));
    if (open) { open.postMessage({ go: url.hash.slice(1) }); return open.focus(); }
    return self.clients.openWindow(url.href);
  }));
});
