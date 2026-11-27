import { createServer } from "node:http";
import path from "node:path";
import { Redis } from "ioredis";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { createLogger } from "./logger.ts";
import { createRealtime } from "./realtime.ts";
import { ChatStore } from "./store.ts";

let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig();
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}

const log = createLogger(config.LOG_LEVEL);
const redisOptions = { maxRetriesPerRequest: 3, enableAutoPipelining: false, connectionName: "chat" };
const redis = new Redis(config.REDIS_URL, redisOptions);
const pub = redis; // commands and adapter publishes share one connection
const sub = new Redis(config.REDIS_URL, { ...redisOptions, connectionName: "chat-sub" });
for (const [name, client] of [
  ["redis", redis],
  ["redis-sub", sub],
] as const) {
  client.on("error", (err) => log.warn("redis error", { client: name, err: err.message }));
}

const store = new ChatStore(redis);
let shuttingDown = false;

const app = createApp({
  config,
  redis,
  store,
  log,
  publicDir: path.join(import.meta.dirname, "public"),
  onRoomsChanged: () => realtime.notifyRoomsChanged(),
  isShuttingDown: () => shuttingDown,
});
// Express must be attached first: Socket.IO wraps the existing request listeners and answers
// /socket.io/ itself, passing every other request through to Express.
const httpServer = createServer(app);
httpServer.keepAliveTimeout = 65_000;
const realtime = createRealtime({ httpServer, pub, sub, store, secret: config.SESSION_SECRET, log });

async function start() {
  await redis.ping();
  if (config.SEED_DEMO_DATA && (await store.seedDefaultRoom()))
    log.info("created default room", { roomId: "general" });
  await new Promise<void>((resolve) => httpServer.listen(config.PORT, "0.0.0.0", resolve));
  log.info("listening", { port: config.PORT, pid: process.pid });
}

async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info("shutting down", { signal });
  const force = setTimeout(() => {
    log.error("shutdown timed out, exiting");
    process.exit(1);
  }, 10_000);
  force.unref();
  try {
    httpServer.closeIdleConnections();
    await realtime.close(); // leaves presence, disconnects sockets, closes the HTTP server
    await Promise.allSettled([sub.quit(), redis.quit()]);
    log.info("shutdown complete");
    process.exit(0);
  } catch (err) {
    log.error("shutdown failed", { err });
    process.exit(1);
  }
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("unhandledRejection", (err) => log.error("unhandled rejection", { err }));

start().catch((err) => {
  log.error("startup failed", { err });
  process.exit(1);
});
