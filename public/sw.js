/* Red Baron Skies — optional shell SW (static shell only).
 * Never precaches USGS/NAIP/3DEP tiles — tile-budget + IndexedDB own that.
 * Same-origin large media (windsor/models/audio/liveries) is network-only.
 */
const CACHE = 'rbs-shell-v1';
const PRECACHE = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon.png',
];

/** Paths that must never enter the shell cache. */
function isHeavyOrTilePath(pathname) {
  return (
    pathname.startsWith('/windsor/') ||
    pathname.startsWith('/models/') ||
    pathname.startsWith('/audio/') ||
    pathname.startsWith('/liveries/') ||
    pathname.startsWith('/draco/') ||
    /(?:^|\/)(?:tile|tiles|elev|elevation|imagery|naip|3dep|dem)(?:\/|$)/i.test(pathname)
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(PRECACHE))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }

  // Cross-origin (USGS, relays, CDNs): leave alone — never cache tiles here.
  if (url.origin !== self.location.origin) return;

  if (isHeavyOrTilePath(url.pathname)) return;

  // SPA navigations: network first, offline fallback to cached shell.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put('/index.html', copy)).catch(() => {});
          return res;
        })
        .catch(() =>
          caches.match('/index.html').then((hit) => hit || caches.match('/')),
        ),
    );
    return;
  }

  // Shell static only: hashed /assets/*.js|css + icons + manifest.
  const shellAsset =
    url.pathname.startsWith('/assets/') ||
    url.pathname.startsWith('/icons/') ||
    url.pathname === '/manifest.webmanifest' ||
    url.pathname === '/sw.js';

  if (!shellAsset) return;

  event.respondWith(
    caches.match(req).then((cached) => {
      const network = fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => cached);
      return cached || network;
    }),
  );
});
