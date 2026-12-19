/* Pouch service worker: network-first for the app shell and API reads so
   updates show up immediately when online, with an offline fallback.

   Article text (full entry JSON), list pages, tags/state and headline
   thumbnails are cached in a separate bounded cache. Article-body images are
   never cached. The offline cache is capped at 10 MiB and evicts
   least-recently-used entries whenever adding something would exceed it. */
const CACHE = "pouch-v4";
const OFFLINE_CACHE = "pouch-offline-v1";
const SHELL = ["/", "/style.css", "/app.js", "/manifest.webmanifest", "/icons/icon.svg"];

const MAX_OFFLINE_BYTES = 10 * 1024 * 1024;
// Opaque (no-cors) image responses hide their size. Charge them a conservative
// estimate so the 10 MiB budget still bounds the cache.
const OPAQUE_SIZE_ESTIMATE = 128 * 1024;
const META_DB = "pouch-offline-meta";
const META_STORE = "items";

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k !== CACHE && k !== OFFLINE_CACHE).map((k) => caches.delete(k))
      ))
      .then(() => reconcileOfflineMeta())
      .catch(() => {})
      .then(() => self.clients.claim())
  );
});

/* ---------- Offline cache metadata (IndexedDB) ---------- */

let opQueue = Promise.resolve();
function serialize(fn) {
  const next = opQueue.then(fn, fn);
  opQueue = next.then(() => {}, () => {});
  return next;
}

function openMetaDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(META_DB, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE, { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbResult(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function metaAll() {
  const db = await openMetaDB();
  try {
    const tx = db.transaction(META_STORE, "readonly");
    return (await idbResult(tx.objectStore(META_STORE).getAll())) || [];
  } finally {
    db.close();
  }
}

async function metaGet(key) {
  const db = await openMetaDB();
  try {
    const tx = db.transaction(META_STORE, "readonly");
    return await idbResult(tx.objectStore(META_STORE).get(key));
  } finally {
    db.close();
  }
}

async function metaPut(record) {
  const db = await openMetaDB();
  try {
    const tx = db.transaction(META_STORE, "readwrite");
    await idbResult(tx.objectStore(META_STORE).put(record));
  } finally {
    db.close();
  }
}

async function metaDelete(key) {
  const db = await openMetaDB();
  try {
    const tx = db.transaction(META_STORE, "readwrite");
    await idbResult(tx.objectStore(META_STORE).delete(key));
  } finally {
    db.close();
  }
}

async function measureResponse(response) {
  if (response.type === "opaque") return OPAQUE_SIZE_ESTIMATE;
  try {
    return (await response.clone().arrayBuffer()).byteLength;
  } catch {
    return OPAQUE_SIZE_ESTIMATE;
  }
}

async function putResponse(key, kind, response) {
  let size = await measureResponse(response);
  size += new TextEncoder().encode(key).length;

  return serialize(async () => {
    const cache = await caches.open(OFFLINE_CACHE);
    if (size > MAX_OFFLINE_BYTES) {
      await cache.delete(key);
      await metaDelete(key);
      return;
    }
    const records = await metaAll();
    const existing = records.find((r) => r.key === key);
    let total = records.reduce((sum, r) => sum + (r.size || 0), 0) - (existing?.size || 0);
    const victims = records
      .filter((r) => r.key !== key)
      .sort((a, b) => (a.lastUsed || 0) - (b.lastUsed || 0));
    let i = 0;
    while (total + size > MAX_OFFLINE_BYTES && i < victims.length) {
      const victim = victims[i++];
      await cache.delete(victim.key);
      await metaDelete(victim.key);
      total -= victim.size || 0;
    }
    if (total + size > MAX_OFFLINE_BYTES) return;
    await cache.put(key, response);
    await metaPut({ key, kind, size, lastUsed: Date.now() });
  });
}

function touch(key) {
  return serialize(async () => {
    const record = await metaGet(key);
    if (!record) return;
    record.lastUsed = Date.now();
    await metaPut(record);
  }).catch(() => {});
}

async function cacheMatch(key) {
  const cache = await caches.open(OFFLINE_CACHE);
  const response = await cache.match(key, { ignoreVary: true });
  if (response) touch(key);
  return response;
}

/* Keep metadata in step with the offline cache after upgrades or partial
   deletions so unknown/stale entries can still be evicted inside the budget. */
async function reconcileOfflineMeta() {
  return serialize(async () => {
    const cache = await caches.open(OFFLINE_CACHE);
    const requests = await cache.keys();
    const present = new Set(requests.map((r) => r.url));
    const records = await metaAll();
    const known = new Set(records.map((r) => r.key));
    for (const record of records) {
      if (!present.has(record.key)) await metaDelete(record.key);
    }
    for (const request of requests) {
      if (known.has(request.url)) continue;
      const response = await cache.match(request, { ignoreVary: true });
      if (!response) continue;
      const size = (await measureResponse(response)) + new TextEncoder().encode(request.url).length;
      await metaPut({ key: request.url, kind: "unknown", size, lastUsed: Date.now() });
    }
  }).catch(() => {});
}

/* ---------- Caching strategies ---------- */

function apiKind(url) {
  const p = url.pathname;
  if (p === "/api/entries") return "list";
  if (/^\/api\/entries\/\d+$/.test(p)) return "entry";
  if (p === "/api/tags") return "tags";
  if (p === "/api/state") return "state";
  return null;
}

async function networkFirstCached(request, kind) {
  try {
    const res = await fetch(request);
    if (res.ok) {
      try { await putResponse(request.url, kind, res.clone()); } catch { /* cache is best-effort */ }
      return res;
    }
    // Upstream unavailable: use the offline copy if we have one.
    if (res.status >= 500) {
      const cached = await cacheMatch(request.url).catch(() => null);
      if (cached) return cached;
    }
    return res;
  } catch {
    const cached = await cacheMatch(request.url).catch(() => null);
    if (cached) return cached;
    if (request.url.includes("/api/")) {
      return new Response(JSON.stringify({ error: "Offline — this content isn’t cached yet." }), {
        status: 503,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    }
    throw new Error("offline");
  }
}

async function shellResponse(request) {
  try {
    const res = await fetch(request);
    if (res.ok) {
      const url = new URL(request.url);
      const cacheable = request.destination !== "image" || url.pathname.startsWith("/icons/");
      if (cacheable) {
        const copy = res.clone();
        try {
          const cache = await caches.open(CACHE);
          await cache.put(request, copy);
        } catch { /* cache is best-effort */ }
      }
    }
    return res;
  } catch {
    const cached = await caches.match(request);
    if (cached) return cached;
    if (request.mode === "navigate") {
      const shell = await caches.match("/");
      if (shell) return shell;
    }
    return Response.error();
  }
}

const thumbFetches = new Set();

async function cacheThumbnail(rawURL) {
  let url;
  try { url = new URL(rawURL); } catch { return; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return;
  const key = url.href;
  if (thumbFetches.has(key)) return;
  thumbFetches.add(key);
  try {
    const cached = await cacheMatch(key).catch(() => null);
    if (cached) return;
    let res;
    try {
      res = await fetch(key, { mode: "cors", credentials: "omit", referrerPolicy: "no-referrer" });
    } catch {
      res = await fetch(key, { mode: "no-cors", credentials: "omit", referrerPolicy: "no-referrer" });
    }
    if (!res || (!res.ok && res.type !== "opaque")) return;
    await putResponse(key, "thumb", res).catch(() => {});
  } catch { /* offline or blocked */ }
  finally { thumbFetches.delete(key); }
}

self.addEventListener("message", (e) => {
  const data = e.data;
  if (!data || data.type !== "cache-thumb") return;
  e.waitUntil(cacheThumbnail(data.url));
});

self.addEventListener("fetch", (e) => {
  const request = e.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);

  if (url.origin === location.origin) {
    if (url.pathname === "/rss.xml") return; // always live
    if (url.pathname.startsWith("/api/")) {
      const kind = apiKind(url);
      if (!kind) return; // mutations, notes, quick-add stay live
      e.respondWith(networkFirstCached(request, kind));
      return;
    }
    e.respondWith(shellResponse(request));
    return;
  }

  // Cross-origin requests are only intercepted when they are images: cached
  // headline thumbnails are served offline, everything else stays live and
  // is never added to the offline cache (so article-body images aren't kept).
  if (request.destination === "image") {
    e.respondWith(
      cacheMatch(request.url)
        .catch(() => null)
        .then((cached) => cached || fetch(request))
    );
  }
});
