/* eslint-disable no-restricted-globals */
// WebPulse Service Worker (WP 3B)
// Registered ONLY on Reactive PWA (:4002) and WebPulse Predictive (:4003),
// never on Naive Baseline (:4001). Protects app shell, route navigation,
// prefetched workflow bundles, and tiered media assets across OFFLINE_FIRST reloads.

const SHELL_CACHE = 'webpulse-shell-v1';
const PREFETCH_CACHE = 'webpulse-prefetch-v1';
const MEDIA_CACHE = 'webpulse-media-v1';
const KNOWN_CACHES = new Set([SHELL_CACHE, PREFETCH_CACHE, MEDIA_CACHE]);

const PREFETCH_MAX_BYTES = 15 * 1024 * 1024;
const NAV_NETWORK_TIMEOUT_MS = 1500;
const MEDIA_TIER_ORDER = ['high', 'medium', 'thumbnail', 'text-only'];

let currentFsmState = 'OPTIMAL';
let currentClientTier = 'predictive';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(['/', '/index.html'])).catch(() => undefined),
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => !KNOWN_CACHES.has(k)).map((k) => caches.delete(k))),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'WEBPULSE_STATE') {
    if (typeof msg.state === 'string') currentFsmState = msg.state;
    if (typeof msg.tier === 'string') currentClientTier = msg.tier;
  } else if (msg.type === 'WEBPULSE_CLEAR_CACHES') {
    event.waitUntil(
      Promise.all([...KNOWN_CACHES].map((name) => caches.delete(name))).then(() => {
        if (event.ports && event.ports[0]) {
          event.ports[0].postMessage({ cleared: true });
        }
      }),
    );
  }
});

function isOfflineOrCritical() {
  return (
    currentClientTier === 'predictive' &&
    (currentFsmState === 'CRITICAL_PREEMPT' || currentFsmState === 'OFFLINE_FIRST')
  );
}

async function fetchWithTimeout(request, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(request, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function trimPrefetchCache(cache) {
  const keys = await cache.keys();
  let totalBytes = 0;
  const sized = [];
  for (const req of keys) {
    const res = await cache.match(req);
    const len = Number(res?.headers.get('content-length') || res?.headers.get('x-asset-bytes') || 2048);
    totalBytes += len;
    sized.push({ req, len });
  }
  while (totalBytes > PREFETCH_MAX_BYTES && sized.length > 0) {
    const oldest = sized.shift();
    await cache.delete(oldest.req);
    totalBytes -= oldest.len;
  }
}

async function matchBestCachedMedia(urlObj) {
  const cache = await caches.open(MEDIA_CACHE);
  const prefetchCache = await caches.open(PREFETCH_CACHE);

  // Try exact URL first across both caches
  const exact = (await cache.match(urlObj.href)) || (await prefetchCache.match(urlObj.href));
  if (exact) return exact;

  // Fall back across available tiers from highest quality down to text-only
  for (const tier of MEDIA_TIER_ORDER) {
    const candidate = new URL(urlObj.href);
    candidate.searchParams.set('tier', tier);
    const hit =
      (await cache.match(candidate.href)) || (await prefetchCache.match(candidate.href));
    if (hit) return hit;
  }
  return null;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') {
    return;
  }

  const url = new URL(request.url);

  // 1. Navigation requests: guarantee zero browser offline dinosaur screen on reload/route nav
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const shellCache = await caches.open(SHELL_CACHE);
        if (isOfflineOrCritical()) {
          const cachedShell = (await shellCache.match('/index.html')) || (await shellCache.match('/'));
          if (cachedShell) return cachedShell;
        }
        try {
          const fresh = await fetchWithTimeout(request, NAV_NETWORK_TIMEOUT_MS);
          if (fresh && fresh.ok) {
            shellCache.put('/index.html', fresh.clone()).catch(() => undefined);
          }
          return fresh;
        } catch {
          const fallback = (await shellCache.match('/index.html')) || (await shellCache.match('/'));
          return fallback || new Response('Offline shell unavailable', { status: 503 });
        }
      })(),
    );
    return;
  }

  // 2. Same-origin static assets (JS/CSS/fonts/workers): stale-while-revalidate / cache-first
  if (url.origin === self.location.origin && !url.pathname.startsWith('/api/')) {
    event.respondWith(
      (async () => {
        const shellCache = await caches.open(SHELL_CACHE);
        const cached = await shellCache.match(request);
        if (cached && isOfflineOrCritical()) {
          return cached;
        }
        const netPromise = fetch(request)
          .then((res) => {
            if (res && res.ok) {
              shellCache.put(request, res.clone()).catch(() => undefined);
            }
            return res;
          })
          .catch(() => null);

        if (cached) {
          event.waitUntil(netPromise);
          return cached;
        }
        const fresh = await netPromise;
        return fresh || new Response('Asset offline', { status: 503 });
      })(),
    );
    return;
  }

  // 3. Tiered media assets (/api/media/:assetId)
  if (url.pathname.startsWith('/api/media/')) {
    event.respondWith(
      (async () => {
        if (isOfflineOrCritical()) {
          const best = await matchBestCachedMedia(url);
          if (best) return best;
        }
        try {
          const res = await fetch(request);
          if (res && res.ok) {
            const mediaCache = await caches.open(MEDIA_CACHE);
            const tier = res.headers.get('x-webpulse-media-tier') || url.searchParams.get('tier') || 'high';
            const keyedUrl = new URL(url.href);
            keyedUrl.searchParams.set('tier', tier);
            await mediaCache.put(keyedUrl.href, res.clone());
          }
          return res;
        } catch {
          const best = await matchBestCachedMedia(url);
          return best || new Response(JSON.stringify({ offline: true }), { status: 503 });
        }
      })(),
    );
    return;
  }

  // 4. Prefetched next-step workflow bundles (/api/incidents/:id/next-bundle)
  if (url.pathname.includes('/next-bundle')) {
    event.respondWith(
      (async () => {
        const prefetchCache = await caches.open(PREFETCH_CACHE);
        const cached = await prefetchCache.match(url.href);
        if (cached && isOfflineOrCritical()) {
          return cached;
        }
        try {
          const res = await fetch(request);
          if (res && res.ok) {
            await prefetchCache.put(url.href, res.clone());
            event.waitUntil(trimPrefetchCache(prefetchCache));
          }
          return res;
        } catch {
          return cached || new Response(JSON.stringify({ offline: true }), { status: 503 });
        }
      })(),
    );
  }
});
