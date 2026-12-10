// Network-first: a same-origin GET 200 of any type, up to 12 MB, is stored so a later offline reload can boot.
// Install precaches the shell (cache:'reload', one miss never fails install) and skipWaiting(). Activate copies
// older same-prefix caches forward, deletes them, then claims clients. Navigations fall back to ./, then index.html.
const CACHE = 'nbd2-app-v27';
const V = CACHE.search(/-v\d+/);
const PREFIX = V >= 0 ? CACHE.slice(0, V + 1) : CACHE;
const MAX_BYTES = 12 * 1024 * 1024;
const SHELL = ['./', 'index.html', 'app.webmanifest'];

function tooBig(res) {
  const n = Number(res.headers.get('content-length'));
  return Number.isFinite(n) && n > MAX_BYTES;
}

function storable(res) {
  return !!(res && res.status === 200 && res.type !== 'opaque' && !tooBig(res));
}

self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then((cache) => Promise.all(SHELL.map((path) => {
    const url = new URL(path, self.registration.scope);
    return fetch(url, { cache: 'reload' }).then((res) => {
      if (storable(res)) return cache.put(url.href, res);
    }).catch(() => {});
  }))).catch(() => {}));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    try {
      const cache = await caches.open(CACHE);
      const names = await caches.keys();
      for (let i = 0; i < names.length; i++) {
        const name = names[i];
        if (name === CACHE || name.indexOf(PREFIX) !== 0) continue;
        try {
          const prev = await caches.open(name);
          const reqs = await prev.keys();
          for (let j = 0; j < reqs.length; j++) {
            const req = reqs[j];
            try {
              if (await cache.match(req)) continue;
              const res = await prev.match(req);
              if (res) await cache.put(req, res);
            } catch (err) {}
          }
          await caches.delete(name);
        } catch (err) {}
      }
    } catch (err) {}
    await self.clients.claim();
  })());
});

function cachedNav(req) {
  return caches.match(req, { ignoreSearch: true }).then((hit) => {
    if (hit) return hit;
    if (req.mode !== 'navigate') return Response.error();
    const scope = self.registration.scope;
    return caches.match(new URL('./', scope).href, { ignoreSearch: true }).then((root) => root
      || caches.match(new URL('index.html', scope).href, { ignoreSearch: true })).then((doc) => doc || Response.error());
  }).catch(() => Response.error());
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin || req.headers.has('range')) return;
  let saved = Promise.resolve();
  const responded = fetch(req).then((res) => {
    if (storable(res)) {
      const copy = res.clone();
      const key = req.mode === 'navigate' ? new Request(req.url) : req;
      saved = caches.open(CACHE).then((c) => c.put(key, copy)).catch(() => {});
    }
    return res;
  }).catch(() => cachedNav(req));
  e.respondWith(responded);
  e.waitUntil(responded.then(() => saved).catch(() => {}));
});

self.addEventListener('message', (e) => {
  const data = e.data;
  if (!data || data.type !== 'cache-urls' || !Array.isArray(data.urls)) return;
  e.waitUntil((async () => {
    let cache;
    try { cache = await caches.open(CACHE); } catch (err) { return; }
    await Promise.all(data.urls.map((raw) => (async () => {
      try {
        const url = new URL(raw, self.registration.scope);
        if (url.origin !== location.origin) return;
        if (await cache.match(url.href)) return;
        const res = await fetch(url.href);
        if (storable(res)) await cache.put(url.href, res);
      } catch (err) {}
    })()));
  })());
});
