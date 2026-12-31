import type { NextFunction, Request, Response } from "express";

/**
 * Known automated scraping tools, HTTP libraries, headless browsers, and AI dataset
 * harvesters that should not bulk-extract content from /api endpoints.
 */
const BLOCKED_SCRAPER_UA_PATTERNS = [
  /\bscrapy\b/i,
  /\bpython-requests\b/i,
  /\bpython-urllib\b/i,
  /\baiohttp\b/i,
  /\bhttpx\b/i,
  /\bgo-http-client\b/i,
  /\blibwww-perl\b/i,
  /\bwget\b/i,
  /\bhttrack\b/i,
  /\bnutch\b/i,
  /\bmasscan\b/i,
  /\bzgrab\b/i,
  /\bsqlmap\b/i,
  /\bnikto\b/i,
  /\bdirbuster\b/i,
  /\bheadlesschrome\b/i,
  /\bphantomjs\b/i,
  /\bpuppeteer\b/i,
  /\bplaywright\b/i,
  /\bselenium\b/i,
  /\bgptbot\b/i,
  /\bccbot\b/i,
  /\banthropic-ai\b/i,
  /\bclaude-web\b/i,
  /\bclaudebot\b/i,
  /\bbytespider\b/i,
  /\bperplexitybot\b/i,
  /\bpetalbot\b/i,
  /\bsemrushbot\b/i,
  /\bahrefsbot\b/i,
  /\bmj12bot\b/i,
  /\bdotbot\b/i,
  /\bdataforseobot\b/i,
  /\bmegaindex\b/i,
];

const CATALOG_DUMP_PREFIXES = [
  "/resources",
  "/semester-qps",
  "/subjects",
  "/branches",
  "/marketplace",
];

interface RateBucket {
  count: number;
  resetAt: number;
}

const WINDOW_MS = 60 * 1000; // 1 minute sliding reset window
const GENERAL_LIMIT_PER_MIN = 120;
const CATALOG_LIMIT_PER_MIN = 45;

const generalBuckets = new Map<string, RateBucket>();
const catalogBuckets = new Map<string, RateBucket>();

// Periodically prune expired IP buckets to keep memory bounded
setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of generalBuckets) {
    if (bucket.resetAt <= now) generalBuckets.delete(key);
  }
  for (const [key, bucket] of catalogBuckets) {
    if (bucket.resetAt <= now) catalogBuckets.delete(key);
  }
}, 5 * 60 * 1000).unref();

function getClientIp(req: Request): string {
  const cfIp = req.headers["cf-connecting-ip"];
  if (typeof cfIp === "string" && cfIp.trim()) return cfIp.trim();
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim();
  }
  return req.ip || req.socket.remoteAddress || "unknown";
}

function consumeBucket(store: Map<string, RateBucket>, key: string, limit: number): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  let bucket = store.get(key);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + WINDOW_MS };
    store.set(key, bucket);
  }
  bucket.count += 1;
  if (bucket.count > limit) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
    };
  }
  return { allowed: true, retryAfterSec: 0 };
}

/**
 * Blocks automated scrapers and applies per-IP rate limiting on /api endpoints
 * without affecting normal student browsing, PWA usage, or health checks.
 */
export function antiScrapeMiddleware(req: Request, res: Response, next: NextFunction): void {
  // Never index raw JSON API endpoints
  res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");

  const path = req.path || "";
  if (path === "/healthz" || path === "/health") {
    next();
    return;
  }

  // Block known scraper/harvester User-Agents
  const ua = String(req.headers["user-agent"] || "");
  if (BLOCKED_SCRAPER_UA_PATTERNS.some((pattern) => pattern.test(ua))) {
    res.status(403).json({
      error: "forbidden",
      message: "Automated scraping is not allowed on Nexora.",
    });
    return;
  }

  // Rate limit per client IP (skip admin endpoints so batch review/scan workflows never stall)
  if (!path.startsWith("/admin/")) {
    const ip = getClientIp(req);

    const isCatalogRead =
      req.method === "GET" &&
      CATALOG_DUMP_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));

    if (isCatalogRead) {
      const cat = consumeBucket(catalogBuckets, ip, CATALOG_LIMIT_PER_MIN);
      if (!cat.allowed) {
        res.setHeader("Retry-After", String(cat.retryAfterSec));
        res.status(429).json({
          error: "rate_limited",
          message: "Too many requests. Please slow down and try again shortly.",
        });
        return;
      }
    }

    const gen = consumeBucket(generalBuckets, ip, GENERAL_LIMIT_PER_MIN);
    if (!gen.allowed) {
      res.setHeader("Retry-After", String(gen.retryAfterSec));
      res.status(429).json({
        error: "rate_limited",
        message: "Too many requests. Please wait a moment and try again.",
      });
      return;
    }
  }

  next();
}
