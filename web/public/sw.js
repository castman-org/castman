// NIO Cast App-Shell Service Worker
// Caches the SPA HTML shell and immutable hashed Vite assets locally so car
// head-unit browsers open instantly even over slow cross-border connections,
// while updating the shell atomically in the background.

const CACHE_NAME = "niocast-shell-v4";
const SHELL_KEY = "/";
const FORCE_RELOAD_PARAM = "_nc_r";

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

function haveSameAssetSet(a, b) {
  const left = Array.from(new Set(a)).sort();
  const right = Array.from(new Set(b)).sort();
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function shouldBypass(url) {
  return (
    url.pathname.startsWith("/api/") ||
    url.pathname.startsWith("/ws/") ||
    url.pathname.startsWith("/download/") ||
    url.pathname.startsWith("/src/") ||
    url.pathname.startsWith("/@") ||
    url.pathname.startsWith("/node_modules/") ||
    url.pathname === "/sw.js" ||
    url.pathname === "/version.json"
  );
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => revalidateShellAndAssets(cache, { silent: true }))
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

  const fetchUrl =
    options && options.bustCache ? `${SHELL_KEY}?_nc_sw=${Date.now()}` : SHELL_KEY;
  const resp = await fetch(new Request(fetchUrl, { cache: "no-store" }));
  if (
    !resp ||
    !resp.ok ||
    resp.redirected ||
    resp.type === "opaqueredirect"
  ) {
    return { ok: false, updated: false, resp };
  }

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
      return { ok: false, updated: false, resp };
    }
  }

  if (
    options &&
    Array.isArray(options.currentAssets) &&
    options.currentAssets.length > 0 &&
    assetUrls.length > 0 &&
    haveSameAssetSet(assetUrls, options.currentAssets)
  ) {
    return { ok: false, updated: false, resp };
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
  return { ok: true, updated: true, resp };
}

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || data.type !== "NIOCAST_PREPARE_RELOAD") return;
  const replyPort = event.ports && event.ports[0];

  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then(async (cache) => {
        let refreshed = false;
        try {
          const result = await revalidateShellAndAssets(cache, {
            silent: true,
            bustCache: true,
            currentAssets: Array.isArray(data.currentAssets)
              ? data.currentAssets
              : undefined,
          });
          if (result && result.ok && result.updated) {
            refreshed = true;
          } else {
            await cache.delete(SHELL_KEY);
          }
        } catch {
          await cache.delete(SHELL_KEY).catch(() => {});
        }
        return refreshed;
      })
      .then((refreshed) => {
        if (replyPort) {
          replyPort.postMessage({ ok: true, refreshed: Boolean(refreshed) });
        }
      })
      .catch(() => {
        if (replyPort) {
          replyPort.postMessage({ ok: true, refreshed: false });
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

  // Navigation / SPA shell (including /?room=xxx bookmarks):
  // Force-reload requests use Network-First; normal loads use Stale-While-Revalidate.
  if (
    request.mode === "navigate" ||
    url.pathname === "/" ||
    url.pathname === "/index.html"
  ) {
    if (url.searchParams.has(FORCE_RELOAD_PARAM)) {
      event.respondWith(
        caches.open(CACHE_NAME).then(async (cache) => {
          const cached = await cache.match(SHELL_KEY);
          try {
            const result = await revalidateShellAndAssets(cache, {
              silent: true,
              bustCache: true,
            });
            if (result && result.resp && result.resp.ok) {
              return result.resp;
            }
          } catch {
            // fall back below
          }
          if (cached) return cached;
          return fetch(request);
        }),
      );
      return;
    }

    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(SHELL_KEY);
        const networkUpdate = revalidateShellAndAssets(cache).catch(() => null);
        if (cached) {
          event.waitUntil(networkUpdate);
          return cached;
        }
        const fresh = await networkUpdate;
        if (fresh && fresh.resp) return fresh.resp;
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
