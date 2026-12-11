const CACHE = 'shell-v1';
const SHELL = ['/', '/style.css', '/app.js', '/manifest.webmanifest', '/editor-icon.svg', '/icon-192.png', '/icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE)
      .then(c => Promise.allSettled(SHELL.map(u => c.add(u))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // Alleen de eigen editor-bestanden; API, preview en live reload nooit cachen
  if (url.origin !== location.origin) return;
  if (/^\/(api|preview|__livereload)/.test(url.pathname)) return;

  // Netwerk eerst, zodat updates direct zichtbaar zijn; cache als terugval
  e.respondWith(
    fetch(req)
      .then(res => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
        return res;
      })
      .catch(() => caches.match(req).then(r => r || caches.match('/')))
  );
});
