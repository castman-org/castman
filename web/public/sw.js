// NIO Cast App-Shell Service Worker
// Caches the SPA HTML shell and immutable hashed Vite assets locally so car
// head-unit browsers open instantly even over slow cross-border connections,
// while updating the shell atomically in the background.

const CACHE_NAME = "niocast-shell-v2";
const SHELL_KEY = "/";

const ASSET_REF_RE = /(?:src|href)=["'](\/assets\/[^"']+)["']/g;

function extractAssetUrls(html) {
  const urls = new Set();
  let match;
  ASSET_REF_RE.lastIndex = 0;
  while ((match = ASSET_REF_RE.exec(html)) !== null) {
    if (match[1]) urls.add(match[1]);
  }
  return Array.from(urls);
}

function shouldBypass(url) {
  return (
    url.pathname.startsWith("/api/") ||
    url.pathname.startsWith("/ws/") ||
    url.pathname.startsWith("/download/") ||
    url.pathname === "/sw.js" ||
    url.pathname === "/version.json"
  );
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => revalidateShellAndAssets(cache))
      .catch(() => {})
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

async function notifyClientsShellUpdated() {
  try {
    const clients = await self.clients.matchAll({
      type: "window",
      includeUncontrolled: false,
    });
    for (const client of clients) {
      client.postMessage({ type: "NIOCAST_SHELL_UPDATED" });
    }
  } catch {
    // ignore client messaging errors
  }
}

async function revalidateShellAndAssets(cache, options) {
  const prevCached = await cache.match(SHELL_KEY);
  const prevHtml = prevCached ? await prevCached.clone().text().catch(() => "") : "";

  const resp = await fetch(new Request(SHELL_KEY, { cache: "no-cache" }));
  if (!resp || !resp.ok) return resp;

  const htmlClone = resp.clone();
  const htmlText = await htmlClone.text();
  const assetUrls = extractAssetUrls(htmlText);

  // Pre-cache all referenced hashed JS/CSS bundles BEFORE swapping cached HTML
  // so an offline/slow reload never serves HTML pointing to uncached assets.
  if (assetUrls.length > 0) {
    const results = await Promise.all(
      assetUrls.map(async (assetUrl) => {
        const existing = await cache.match(assetUrl);
        if (existing) return true;
        try {
          const assetResp = await fetch(assetUrl);
          if (assetResp && assetResp.ok) {
            await cache.put(assetUrl, assetResp);
            return true;
          }
        } catch {
          // ignore individual asset fetch errors
        }
        return false;
      }),
    );
    if (!results.every(Boolean)) {
      return resp;
    }
  }

  await cache.put(SHELL_KEY, resp.clone());
  if (
    prevHtml &&
    htmlText &&
    prevHtml !== htmlText &&
    !(options && options.silent)
  ) {
    void notifyClientsShellUpdated();
  }
  return resp;
}

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || data.type !== "NIOCAST_PREPARE_RELOAD") return;
  const replyPort = event.ports && event.ports[0];

  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then(async (cache) => {
        try {
          const resp = await revalidateShellAndAssets(cache, { silent: true });
          if (!resp || !resp.ok) {
            await cache.delete(SHELL_KEY);
          }
        } catch {
          await cache.delete(SHELL_KEY).catch(() => {});
        }
      })
      .finally(() => {
        if (replyPort) {
          replyPort.postMessage({ ok: true });
        }
      }),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin || shouldBypass(url)) {
    return;
  }

  // Immutable content-hashed Vite assets: Cache-First
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(request);
        if (cached) return cached;
        const networkResp = await fetch(request);
        if (networkResp && networkResp.ok) {
          cache.put(request, networkResp.clone()).catch(() => {});
        }
        return networkResp;
      }),
    );
    return;
  }

  // Navigation / SPA shell (including /?room=xxx bookmarks): Stale-While-Revalidate
  if (
    request.mode === "navigate" ||
    url.pathname === "/" ||
    url.pathname === "/index.html"
  ) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(SHELL_KEY);
        const networkUpdate = revalidateShellAndAssets(cache).catch(() => null);
        if (cached) {
          event.waitUntil(networkUpdate);
          return cached;
        }
        const fresh = await networkUpdate;
        if (fresh) return fresh;
        return fetch(request);
      }),
    );
    return;
  }

  // Other small static files (e.g. manifest.webmanifest): Stale-While-Revalidate
  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const cached = await cache.match(request);
      const fetchPromise = fetch(request)
        .then((resp) => {
          if (resp && resp.ok) {
            cache.put(request, resp.clone()).catch(() => {});
          }
          return resp;
        })
        .catch(() => null);
      if (cached) {
        event.waitUntil(fetchPromise);
        return cached;
      }
      const fresh = await fetchPromise;
      return fresh || fetch(request);
    }),
  );
});
