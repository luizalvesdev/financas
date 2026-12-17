// Service worker of the installed web app. scripts/build-pwa.mjs fills in the placeholders and
// writes the result to dist/client/sw.js.
//
// Pages always come from the network first, so opening the app shows the latest deploy. The cache is
// only used when offline, and to keep the JS chunks of an open session available after a new deploy
// removes them from the server. API responses are never cached.

const VERSION = '__APP_VERSION__'; // a new version changes this file, which makes the browser install it
const CHUNKS = __CHUNKS__;
const CACHE = 'financas-static';
const SHELL = '/';
const NETWORK_TIMEOUT_MS = 5000;

// EAS Hosting answers 429 to bursts of requests, so the install downloads one file at a time and
// waits before trying again.
async function download(cache, request) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await cache.add(request);
    } catch (error) {
      if (attempt === 4) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 3000));
    }
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      for (const url of CHUNKS) {
        if (!(await cache.match(url))) await download(cache, url);
      }
      // Last, so the stored page never points at chunks that failed to download.
      await download(cache, new Request(SHELL, { cache: 'no-cache' }));
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      const current = new Set(CHUNKS.map((url) => new URL(url, self.location.origin).href));
      for (const request of await cache.keys()) {
        if (new URL(request.url).pathname.startsWith('/_expo/') && !current.has(request.url)) await cache.delete(request);
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});

async function page(request) {
  const network = fetch(request, { cache: 'no-cache' });
  const shell = () => caches.match(SHELL);
  const timeout = new Promise((resolve) => setTimeout(resolve, NETWORK_TIMEOUT_MS));
  try {
    return (await Promise.race([network, timeout.then(shell)])) ?? (await network);
  } catch (error) {
    const cached = await shell();
    if (cached) return cached;
    throw error;
  }
}

// File names carry a content hash, so a cached copy is never stale.
async function asset(request) {
  const cached = await caches.match(request, { ignoreVary: true });
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok) {
    const cache = await caches.open(CACHE);
    await cache.put(request, response.clone());
  }
  return response;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  if (request.mode === 'navigate') event.respondWith(page(request));
  else if (url.pathname.startsWith('/_expo/static/') || url.pathname.startsWith('/assets/')) event.respondWith(asset(request));
});
