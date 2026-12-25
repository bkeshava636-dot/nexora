const SHELL_CACHE = "nexora-shell-v1";
const API_CACHE = "nexora-api-v1";

const PRECACHE_ASSETS = [
  "/",
  "/index.html",
  "/manifest.webmanifest",
  "/favicon.svg",
  "/icon-192.png",
  "/icon-512.png",
];

// Read-only public catalog endpoints safe for Stale-While-Revalidate caching
const CACHEABLE_API_PREFIXES = [
  "/api/branches",
  "/api/years",
  "/api/semesters",
  "/api/subjects",
  "/api/resources",
  "/api/semester-qps",
  "/api/semester-qp-departments",
  "/api/ia-papers",
  "/api/ia-departments",
  "/api/quick-links",
  "/api/settings/procedures",
  "/api/settings/feature-banner",
  "/api/analytics/total-visits",
];

// Endpoints that must NEVER be cached
const NEVER_CACHE_PREFIXES = [
  "/api/auth",
  "/api/admin",
  "/api/payments",
  "/api/ai",
  "/api/analytics/visit",
  "/api/analytics/daily-breakdown",
  "/api/submissions",
  "/api/feedback",
  "/api/reports",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(PRECACHE_ASSETS))
      .catch(() => {})
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  const validCaches = new Set([SHELL_CACHE, API_CACHE]);
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => !validCaches.has(key))
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

function isCacheablePublicApi(url) {
  const pathname = url.pathname;
  if (NEVER_CACHE_PREFIXES.some((prefix) => pathname.startsWith(prefix))) {
    return false;
  }
  return CACHEABLE_API_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  // Only handle http(s) requests
  if (url.protocol !== "https:" && url.protocol !== "http:") return;

  // 1. Public read-only API GETs -> Stale-While-Revalidate (instant UI + silent refresh)
  if (isCacheablePublicApi(url)) {
    event.respondWith(
      caches.open(API_CACHE).then(async (cache) => {
        const cached = await cache.match(request);
        const networkPromise = fetch(request)
          .then((response) => {
            if (response && response.ok) {
              cache.put(request, response.clone()).catch(() => {});
            }
            return response;
          })
          .catch(() => cached || Response.error());

        return cached || networkPromise;
      })
    );
    return;
  }

  // Never cache other API routes
  if (url.pathname.startsWith("/api/")) return;

  // 2. Navigation requests -> Network-First with cached app-shell fallback
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok && url.origin === self.location.origin) {
            const copy = response.clone();
            caches.open(SHELL_CACHE).then((cache) => cache.put("/index.html", copy)).catch(() => {});
          }
          return response;
        })
        .catch(async () => {
          const cached = await caches.match("/index.html");
          return cached || Response.error();
        })
    );
    return;
  }

  // 3. Static hashed assets & Google Fonts -> Cache-First
  const isSameOriginAsset =
    url.origin === self.location.origin &&
    (url.pathname.startsWith("/assets/") ||
      /\.(?:png|jpg|jpeg|svg|webp|ico|woff2?|css|js)$/i.test(url.pathname));
  const isGoogleFont =
    url.hostname === "fonts.googleapis.com" || url.hostname === "fonts.gstatic.com";

  if (isSameOriginAsset || isGoogleFont) {
    event.respondWith(
      caches.open(SHELL_CACHE).then(async (cache) => {
        const cached = await cache.match(request);
        if (cached) return cached;
        try {
          const response = await fetch(request);
          if (response && (response.ok || response.type === "opaque")) {
            cache.put(request, response.clone()).catch(() => {});
          }
          return response;
        } catch {
          return Response.error();
        }
      })
    );
  }
});
