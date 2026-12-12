const CACHE = 'ledger-workout-v19-mineral';
const LEGACY_CACHES = new Set([
  'workout-v8-daylight',
  'workout-v7-debug-fixes',
  'workout-v7',
]);
const SCOPE_URL = new URL(self.registration.scope);
const INDEX_URL = new URL('index.html', SCOPE_URL).href;
const PRECACHE_URLS = [
  INDEX_URL,
  new URL('app.js', SCOPE_URL).href,
  new URL('manifest.json', SCOPE_URL).href,
  new URL('icon.png', SCOPE_URL).href,
  new URL('icon-192.png', SCOPE_URL).href,
  new URL('fonts/source-serif-4.woff2', SCOPE_URL).href,
  new URL('fonts/geist.woff2', SCOPE_URL).href,
  new URL('fonts/geist-mono.woff2', SCOPE_URL).href,
];

function isCanonicalDocument(url) {
  return url.origin === SCOPE_URL.origin &&
    (url.pathname === SCOPE_URL.pathname || url.pathname === new URL(INDEX_URL).pathname);
}

async function matchCached(request) {
  try { return await (await caches.open(CACHE)).match(request); }
  catch { return undefined; }
}

async function cacheResponse(request, response) {
  try { await (await caches.open(CACHE)).put(request, response.clone()); }
  catch { /* La risposta di rete resta utilizzabile anche con cache piena. */ }
}

async function fetchFreshShell() {
  const response = await fetch(new Request(INDEX_URL, {
    cache: 'no-cache',
    credentials: 'same-origin',
  }));
  const finalUrl = new URL(response.url);
  if (!response.ok || response.type !== 'basic' || response.redirected || !isCanonicalDocument(finalUrl)) {
    throw new Error('Risposta shell non valida');
  }
  await cacheResponse(INDEX_URL, response);
  return response;
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(PRECACHE_URLS.map(url => new Request(url, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter(key => key !== CACHE && (LEGACY_CACHES.has(key) || key.startsWith('ledger-workout-')))
      .map(key => caches.delete(key)));
  })());
  // Niente clients.claim(): l'apertura corrente non viene ricaricata a meta' input.
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  const isDocument = request.mode === 'navigate' || request.destination === 'document';

  if (isDocument) {
    // Solo la root dell'app e index.html sono la shell. Audit, archivi o pagine
    // legacy non possono piu' avvelenare il fallback offline.
    if (!isCanonicalDocument(url)) return;

    event.respondWith((async () => {
      const cached = await matchCached(INDEX_URL);
      if (cached) return cached;
      try {
        return await fetchFreshShell();
      } catch {
        return new Response('Ledger non e ancora disponibile offline.', {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }
    })());
    return;
  }

  if (url.origin !== SCOPE_URL.origin) return;
  event.respondWith((async () => {
    const cached = await matchCached(request);
    if (cached) return cached;
    try {
      const response = await fetch(request);
      if (response.ok || response.type === 'opaque') {
        await cacheResponse(request, response);
      }
      return response;
    } catch {
      return Response.error();
    }
  })());
});
