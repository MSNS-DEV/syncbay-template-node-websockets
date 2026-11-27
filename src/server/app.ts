import { readFileSync } from "node:fs";
import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import type { Redis } from "ioredis";
import type { Config } from "./config.ts";
import type { Logger } from "./logger.ts";
import { fixedWindowHit } from "./rate-limit.ts";
import {
  COOKIE_NAME,
  csrfToken,
  isSameOrigin,
  newUserId,
  parseCookies,
  signUserId,
  verifyCsrf,
  verifyUserCookie,
} from "./session.ts";
import { type ChatStore, RoomExistsError } from "./store.ts";
import { createRoomSchema, firstError, setNameSchema } from "./validation.ts";

declare module "express-serve-static-core" {
  interface Request {
    userId: string;
  }
}

export interface AppDeps {
  config: Config;
  redis: Redis;
  store: ChatStore;
  log: Logger;
  publicDir: string;
  onRoomsChanged: () => void;
  isShuttingDown: () => boolean;
}

const COOKIE_MAX_AGE_S = 30 * 24 * 60 * 60;

export function escapeHtml(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string,
  );
}

/** `index.html` with the brand name and logo filled in (escaped). */
export function renderIndex(template: string, config: Pick<Config, "BRAND_NAME" | "BRAND_LOGO_URL">): string {
  const logo = config.BRAND_LOGO_URL
    ? `<img class="brand-logo" src="${escapeHtml(config.BRAND_LOGO_URL)}" alt="" width="28" height="28">`
    : `<span class="brand-mark" aria-hidden="true"></span>`;
  return template.replaceAll("%BRAND_NAME%", escapeHtml(config.BRAND_NAME)).replace("%BRAND_LOGO%", logo);
}

export function brandCss(config: Pick<Config, "BRAND_NAME" | "BRAND_PRIMARY">): string {
  return `:root{--brand-primary:${config.BRAND_PRIMARY};--brand-name:${JSON.stringify(config.BRAND_NAME)};}\n`;
}

export function securityHeaders(logoUrl: string | undefined) {
  const imgSrc = ["'self'", "data:"];
  if (logoUrl) imgSrc.push(new URL(logoUrl).origin);
  const csp = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    `img-src ${imgSrc.join(" ")}`,
    "connect-src 'self'",
    "font-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
  return (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Content-Security-Policy", csp);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    next();
  };
}

export function createApp(deps: AppDeps): express.Express {
  const { config, redis, store, log } = deps;
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", config.TRUST_PROXY);

  const indexHtml = renderIndex(readFileSync(path.join(deps.publicDir, "index.html"), "utf8"), config);
  const css = brandCss(config);

  // One JSON log line per request (health checks at debug level to keep logs readable).
  app.use((req, res, next) => {
    const start = process.hrtime.bigint();
    res.on("finish", () => {
      const durationMs = Math.round(Number(process.hrtime.bigint() - start) / 1e5) / 10;
      const reqPath = req.originalUrl.split("?")[0] ?? "/";
      const fields = { method: req.method, path: reqPath, status: res.statusCode, durationMs };
      if (reqPath === "/health") log.debug("request", fields);
      else log.info("request", fields);
    });
    next();
  });

  app.use(securityHeaders(config.BRAND_LOGO_URL));

  app.get("/health", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    let redisCheck = "ok";
    try {
      const pong = await Promise.race([
        redis.ping(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 2000).unref()),
      ]);
      if (pong !== "PONG") redisCheck = "unexpected reply";
    } catch (err) {
      redisCheck = err instanceof Error ? err.message : "error";
    }
    const ok = redisCheck === "ok" && !deps.isShuttingDown();
    res.status(ok ? 200 : 503).json({
      status: ok ? "ok" : "error",
      checks: { redis: redisCheck, ...(deps.isShuttingDown() ? { server: "shutting down" } : {}) },
    });
  });

  // Signed cookie with a random user id (no accounts).
  app.use((req, res, next) => {
    const existing = verifyUserCookie(config.SESSION_SECRET, parseCookies(req.headers.cookie)[COOKIE_NAME]);
    req.userId = existing ?? newUserId();
    if (!existing) {
      const secure = config.COOKIE_SECURE === "true" || (config.COOKIE_SECURE === "auto" && req.secure);
      res.cookie(COOKIE_NAME, signUserId(config.SESSION_SECRET, req.userId), {
        httpOnly: true,
        sameSite: "lax",
        secure,
        path: "/",
        maxAge: COOKIE_MAX_AGE_S * 1000,
        encode: (v) => v,
      });
    }
    next();
  });

  app.get(["/", "/index.html"], (_req, res) => {
    res.setHeader("Cache-Control", "no-cache");
    res.type("html").send(indexHtml);
  });
  app.get("/brand.css", (_req, res) => {
    res.setHeader("Cache-Control", "no-cache");
    res.type("css").send(css);
  });
  app.use(express.static(deps.publicDir, { index: false, maxAge: "1h", fallthrough: true }));

  const api = express.Router();
  api.use(express.json({ limit: "4kb" }));
  api.use((req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "GET" || req.method === "HEAD") return next();
    const sameOrigin = isSameOrigin(req.headers.origin, [
      req.headers.host,
      req.headers["x-forwarded-host"] as string,
    ]);
    if (!sameOrigin || !verifyCsrf(config.SESSION_SECRET, req.userId, req.get("x-csrf-token"))) {
      return res.status(403).json({ error: "Invalid or missing CSRF token" });
    }
    next();
  });

  const limit =
    (scope: string, max: number, key: (req: Request) => string) =>
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const wait = await fixedWindowHit(redis, `chat:rl:${scope}:${key(req)}`, max, 60_000);
        if (wait > 0) {
          res.setHeader("Retry-After", String(Math.ceil(wait / 1000)));
          return res.status(429).json({ error: "Too many requests, try again shortly", retryAfterMs: wait });
        }
        next();
      } catch (err) {
        next(err);
      }
    };

  api.get("/session", async (req, res) => {
    const name = await store.getUserName(req.userId);
    res.json({ userId: req.userId, name, csrfToken: csrfToken(config.SESSION_SECRET, req.userId) });
  });

  api.post(
    "/session",
    limit("session", 20, (req) => req.ip ?? "unknown"),
    async (req, res) => {
      const parsed = setNameSchema.safeParse(req.body ?? {});
      if (!parsed.success) return res.status(400).json({ error: firstError(parsed.error) });
      await store.setUserName(req.userId, parsed.data.name);
      res.json({ userId: req.userId, name: parsed.data.name });
    },
  );

  api.get("/rooms", async (_req, res) => {
    const rooms = await store.listRooms();
    const online = await store.onlineCounts(rooms.map((r) => r.id));
    res.json({
      rooms: rooms.map((r) => ({
        id: r.id,
        name: r.name,
        lastActivity: r.lastActivity,
        online: online.get(r.id) ?? 0,
      })),
    });
  });

  api.post(
    "/rooms",
    limit("rooms", 5, (req) => req.userId),
    async (req, res) => {
      const parsed = createRoomSchema.safeParse(req.body ?? {});
      if (!parsed.success) return res.status(400).json({ error: firstError(parsed.error) });
      if (!(await store.getUserName(req.userId)))
        return res.status(400).json({ error: "Choose a display name first" });
      try {
        const room = await store.createRoom(parsed.data.name, req.userId);
        log.info("room created", { roomId: room.id });
        deps.onRoomsChanged();
        res.status(201).json({ room });
      } catch (err) {
        if (err instanceof RoomExistsError) {
          return res
            .status(409)
            .json({ error: `A room named "${err.room.name}" already exists`, room: err.room });
        }
        throw err;
      }
    },
  );

  api.use((_req, res) => {
    res.status(404).json({ error: "Not found" });
  });
  app.use("/api", api);

  app.use((_req, res) => {
    res.status(404).type("text").send("Not found");
  });

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const status =
      typeof err === "object" && err && "status" in err ? Number((err as { status: number }).status) : 500;
    if (status >= 500) log.error("request failed", { method: req.method, path: req.path, err });
    if (res.headersSent) return;
    res
      .status(status >= 400 && status < 600 ? status : 500)
      .json({ error: status >= 500 ? "Internal server error" : "Bad request" });
  });

  return app;
}
