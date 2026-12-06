/* KinTiew service worker: app shell offline, network-first for the page, API never cached. */
const CACHE = 'la-v1796529694';
const SHELL = ['./', './index.html', './kt-runtime.js', './manifest.webmanifest', './icon-192.png', './icon-512.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return; // API and fonts go to network
  if (u.pathname.endsWith('/version.json')) return; // always live
  const live = e.request.mode === 'navigate' || u.pathname.endsWith('/') || u.pathname.endsWith('.html') ? fetch(e.request, { cache: 'no-store' }) : fetch(e.request);
  e.respondWith(live.then(r => { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); return r; })
    .catch(() => caches.match(e.request).then(m => m || caches.match('./index.html'))));
});
