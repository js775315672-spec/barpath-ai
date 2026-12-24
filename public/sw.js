// Source dev Service Worker template — production dist/sw.js is generated with exact hashed JS/CSS & AI assets by Vite.
const CACHE_PREFIX = 'barpath-ai-';
const CORE_CACHE = 'barpath-ai-core-dev';
const AI_CACHE = 'barpath-ai-ai-dev';
const CORE_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './icon-192.svg',
  './icon-512.svg',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CORE_CACHE).then((cache) => cache.addAll(CORE_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith(CACHE_PREFIX) && k !== CORE_CACHE && k !== AI_CACHE)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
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
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  if (url.origin !== self.location.origin) return;
  if (req.headers.has('range') || req.destination === 'video' || req.destination === 'audio') return;

  const isNavigate = req.mode === 'navigate' || (req.headers.get('accept') || '').includes('text/html');
  const isMediaPipe = url.pathname.includes('/mediapipe/') || url.pathname.includes('/mediapipe-chunks/');
  const targetCache = isMediaPipe ? AI_CACHE : CORE_CACHE;

  event.respondWith(
    caches.match(req, { ignoreVary: true }).then((cached) => {
      if (cached) return cached;
      return fetch(req)
        .then(async (res) => {
          if (!res || res.status !== 200 || res.type !== 'basic') return res;
          if (isMediaPipe) {
            const declaredLen = Number(res.headers.get('content-length'));
            const buf = await res.clone().arrayBuffer();
            if (Number.isFinite(declaredLen) && declaredLen > 0 && buf.byteLength !== declaredLen) {
              return new Response('Truncated MediaPipe asset rejected', { status: 502, statusText: 'Bad Gateway' });
            }
          }
          const copy = res.clone();
          caches.open(targetCache).then((cache) => cache.put(req, copy)).catch(() => {});
          return res;
        })
        .catch(() => {
          if (isNavigate) {
            return caches.match('./index.html', { ignoreVary: true });
          }
          return new Response('Offline asset unavailable', { status: 503, statusText: 'Service Unavailable' });
        });
    })
  );
});
