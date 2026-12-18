// Network-first: a same-origin GET 200 of any type, up to 12 MB, is stored so a later offline reload can boot.
// Install fetches precache.json (cache:'reload') and stores that boot set with bounded concurrency. One miss never
// fails install. skipWaiting() runs immediately. Activate copies older nbd2-app-* caches forward (entries already in
// this cache win), deletes them, then claims clients. Navigations fall back to ./, then index.html.
// Audio (.mp3 .wav .ogg) with a Range header is sliced from the cached full file (206 or 416). A miss falls through
// to the network, and while online the full file is cached in the background without a Range header. Non-audio
// Range requests are still left to the browser.
const CACHE = 'nbd2-app-v29';
const V = CACHE.search(/-v\d+/);
const PREFIX = V >= 0 ? CACHE.slice(0, V + 1) : CACHE;
const MAX_BYTES = 12 * 1024 * 1024;
const SHELL = ['./', 'index.html', 'app.webmanifest'];
const PRECACHE_CONCURRENCY = 6;
const AUDIO_EXT = /\.(mp3|wav|ogg|m4a|aac)$/i;
const inflightFull = new Map();

function tooBig(res) {
  const n = Number(res.headers.get('content-length'));
  return Number.isFinite(n) && n > MAX_BYTES;
}

function storable(res) {
  return !!(res && res.status === 200 && res.type !== 'opaque' && !tooBig(res));
}

function canonical(input) {
  const url = new URL(input, self.registration.scope);
  url.hash = '';
  url.search = '';
  return url;
}

function isAudioPath(url) {
  return AUDIO_EXT.test(url.pathname);
}

function contentType(res, url) {
  const path = (url.pathname || '').toLowerCase();
  const fallback = path.endsWith('.mp3') ? 'audio/mpeg'
    : path.endsWith('.wav') ? 'audio/wav'
    : path.endsWith('.ogg') ? 'audio/ogg'
    : 'application/octet-stream';
  const raw = res && res.headers ? (res.headers.get('content-type') || '') : '';
  const base = raw.split(';')[0].trim().toLowerCase();
  if (!base || base === 'application/octet-stream' || base === 'audio/x-wav') return fallback;
  return base;
}

self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(precacheAll());
});

async function precacheAll() {
  try {
    const cache = await caches.open(CACHE);
    const paths = dedupe(await loadPrecacheList());
    await runPool(paths, PRECACHE_CONCURRENCY, (path) => putFresh(cache, path));
    // One retry pass for files a transient network error skipped, so a first visit ends with a full cache.
    const missing = [];
    for (const path of paths) {
      try { if (!(await cache.match(canonical(path), { ignoreSearch: true }))) missing.push(path); } catch (err) {}
    }
    await runPool(missing, PRECACHE_CONCURRENCY, (path) => putFresh(cache, path));
  } catch (err) {
    console.warn('precache failed', err);
  }
}

async function loadPrecacheList() {
  const list = SHELL.slice();
  const url = new URL('precache.json', self.registration.scope);
  try {
    const res = await fetch(url, { cache: 'reload' });
    if (!res.ok) {
      console.warn('precache.json failed', res.status);
      return list;
    }
    const data = await res.json();
    const urls = Array.isArray(data) ? data : (data && Array.isArray(data.urls) ? data.urls : null);
    if (!urls) {
      console.warn('precache.json failed', 'missing urls');
      return list;
    }
    for (const entry of urls) list.push(entry);
  } catch (err) {
    console.warn('precache.json failed', err);
  }
  return list;
}

function dedupe(paths) {
  const seen = new Set();
  const out = [];
  for (const path of paths) {
    let href;
    try {
      href = canonical(path).href;
    } catch (err) {
      console.warn('precache bad url', path, err);
      continue;
    }
    if (seen.has(href)) continue;
    seen.add(href);
    out.push(path);
  }
  return out;
}

async function runPool(items, limit, worker) {
  if (!items.length) return;
  let cursor = 0;
  const n = Math.max(1, Math.min(limit, items.length));
  async function next() {
    while (cursor < items.length) {
      const path = items[cursor++];
      try {
        await worker(path);
      } catch (err) {
        console.warn('precache failed', path, err);
      }
    }
  }
  await Promise.all(Array.from({ length: n }, next));
}

async function putFresh(cache, path) {
  let url;
  try {
    url = canonical(path);
  } catch (err) {
    console.warn('precache failed', path, err);
    return;
  }
  if (url.origin !== self.location.origin) {
    console.warn('precache skip', url.href);
    return;
  }
  try {
    const res = await fetch(url, { cache: 'reload' });
    if (res.status === 206 || !storable(res)) {
      console.warn('precache failed', url.href, res.status);
      return;
    }
    await cache.put(url, res);
  } catch (err) {
    console.warn('precache failed', url.href, err);
  }
}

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
              if (res && res.status === 200) await cache.put(req, res);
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
  let url;
  try { url = new URL(req.url); } catch (err) { return; }
  if (req.method !== 'GET' || url.origin !== location.origin) return;

  const range = req.headers.get('range');
  if (range) {
    if (!isAudioPath(url)) return;
    const key = canonical(url);
    // Full-file fill is independent of this Range request. Skip it offline so a doomed
    // fetch cannot race the playback request.
    if (self.navigator.onLine !== false) e.waitUntil(ensureFullCached(key));
    e.respondWith(audioRange(key, range));
    return;
  }

  // Offline: serve the cache. A network revalidation here can abort the client request
  // (net::ERR_ABORTED / ERR_FAILED) even when the body is already cached.
  if (self.navigator.onLine === false) {
    e.respondWith(cachedNav(req));
    return;
  }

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

// Cache hit: 206 slice or 416. Cache miss: the network Range request, unchanged.
async function audioRange(key, range) {
  try {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(key, { ignoreSearch: true });
    if (hit && hit.status === 200) return await rangedFrom(hit, range, key);
  } catch (err) {}
  try {
    return await fetch(key.href, {
      method: 'GET',
      headers: { Range: range },
      credentials: 'same-origin',
      cache: 'no-store',
    });
  } catch (err) {
    return Response.error();
  }
}

// One full 200 per audio URL, never a 206. Concurrent callers share a single read.
function ensureFullCached(url) {
  const href = url.href;
  const existing = inflightFull.get(href);
  if (existing) return existing;
  const job = (async () => {
    try {
      const cache = await caches.open(CACHE);
      const hit = await cache.match(url, { ignoreSearch: true });
      if (hit && hit.status === 200) return;
      const res = await fetch(url, { cache: 'reload' });
      if (res.status === 206 || !storable(res)) return;
      await cache.put(url, res);
    } catch (err) {}
  })();
  inflightFull.set(href, job);
  job.finally(() => {
    if (inflightFull.get(href) === job) inflightFull.delete(href);
  });
  return job;
}

// bytes=start-end, bytes=start-, bytes=-suffix. End is clamped to size-1.
function parseByteRange(header, size) {
  if (!header || size < 0) return null;
  const match = /^bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(String(header).trim());
  if (!match || size === 0) return null;
  const startText = match[1];
  const endText = match[2];
  if (startText === '' && endText === '') return null;
  if (startText === '') {
    const suffix = parseInt(endText, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    const start = suffix >= size ? 0 : size - suffix;
    return { start: start, end: size - 1 };
  }
  const start = parseInt(startText, 10);
  if (!Number.isFinite(start) || start < 0 || start >= size) return null;
  let end = endText === '' ? size - 1 : parseInt(endText, 10);
  if (!Number.isFinite(end) || end < start) return null;
  if (end > size - 1) end = size - 1;
  return { start: start, end: end };
}

async function rangedFrom(res, rangeHeader, url) {
  const blob = await res.blob();
  const size = blob.size;
  const parsed = parseByteRange(rangeHeader, size);
  if (!parsed) {
    return new Response(null, {
      status: 416,
      statusText: 'Range Not Satisfiable',
      headers: { 'Content-Range': 'bytes */' + size },
    });
  }
  const part = blob.slice(parsed.start, parsed.end + 1);
  const headers = new Headers();
  headers.set('Content-Type', contentType(res, url));
  headers.set('Content-Length', String(part.size));
  headers.set('Content-Range', 'bytes ' + parsed.start + '-' + parsed.end + '/' + size);
  headers.set('Accept-Ranges', 'bytes');
  return new Response(part, { status: 206, statusText: 'Partial Content', headers });
}

self.addEventListener('message', (e) => {
  const data = e.data;
  if (!data || data.type !== 'cache-urls' || !Array.isArray(data.urls)) return;
  e.waitUntil((async () => {
    let cache;
    try { cache = await caches.open(CACHE); } catch (err) { return; }
    await Promise.all(data.urls.map((raw) => (async () => {
      try {
        const url = canonical(raw);
        if (url.origin !== location.origin) return;
        if (await cache.match(url, { ignoreSearch: true })) return;
        if (isAudioPath(url)) {
          await ensureFullCached(url);
          return;
        }
        const res = await fetch(url.href, { cache: 'reload' });
        if (res.status === 206 || !storable(res)) return;
        await cache.put(url, res);
      } catch (err) {}
    })()));
  })());
});
