import express, { type Express, type NextFunction, type Request, type Response } from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import pinoHttp from "pino-http";
import router from "./routes";
import { logger } from "./lib/logger";
import { invalidateAiCatalogCache } from "./lib/ai-cache";
import { antiScrapeMiddleware } from "./middlewares/anti-scrape";

const app: Express = express();
app.set("trust proxy", 1);

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);

// Security headers (OWASP Recommended)
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("X-XSS-Protection", "1; mode=block");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  if (process.env.NODE_ENV === "production") {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  next();
});

// Admin sessions rely on a cookie, so CORS must allow credentials. That means
// the wildcard "*" origin (the default) can't be used — the origin has to be
// echoed back explicitly for each allowed origin. CORS_ORIGIN accepts a
// comma-separated allow-list (e.g. the deployed frontend URL); in
// development, any origin is reflected so the Vite dev server (on its own
// port) can be used without extra configuration.
const configuredOrigins = (process.env["CORS_ORIGIN"] ?? "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

app.use(
  cors({
    credentials: true,
    origin(origin, callback) {
      if (!origin) {
        // Same-origin requests, curl, healthchecks, etc. have no Origin header.
        callback(null, true);
        return;
      }
      if (process.env.NODE_ENV !== "production" || configuredOrigins.includes(origin)) {
        callback(null, true);
        return;
      }
      callback(new Error("Not allowed by CORS"));
    },
  }),
);
app.use(cookieParser());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Automatically invalidate the AI assistant's catalog cache whenever any
// site content is created, updated, or deleted via the API.
app.use("/api", (req: Request, res: Response, next: NextFunction) => {
  if (req.method === "POST" || req.method === "PUT" || req.method === "PATCH" || req.method === "DELETE") {
    const p = req.path || "";
    if (!p.startsWith("/ai") && !p.startsWith("/analytics") && !p.startsWith("/auth") && !p.startsWith("/payments")) {
      res.on("finish", () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          invalidateAiCatalogCache();
        }
      });
    }
  }
  next();
});

app.use("/api", antiScrapeMiddleware);
app.use("/api", router);

app.use((req: Request, res: Response) => {
  res.status(404).json({ error: "not_found", message: `No route for ${req.method} ${req.path}` });
});

// eslint-disable-next-line @typescript-eslint/no-unused-vars
app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
  logger.error({ err }, "Unhandled error");
  res.status(500).json({ error: "internal_error", message: "Something went wrong." });
});

export default app;
