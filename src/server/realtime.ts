import type { Server as HttpServer } from "node:http";
import { createAdapter } from "@socket.io/redis-adapter";
import type { Redis } from "ioredis";
import { Server, type Socket } from "socket.io";
import type { ClientToServerEvents, ServerToClientEvents } from "../shared/events.ts";
import { LIMITS } from "../shared/events.ts";
import type { Logger } from "./logger.ts";
import { SlidingWindowLimiter } from "./rate-limit.ts";
import { COOKIE_NAME, isSameOrigin, parseCookies, verifyUserCookie } from "./session.ts";
import type { ChatStore } from "./store.ts";
import { firstError, joinSchema, sendSchema, typingSchema } from "./validation.ts";

export const HEARTBEAT_MS = 15_000;
/** Open sockets one user may hold on one instance (tabs, reconnects). */
export const MAX_SOCKETS_PER_USER = 5;

/**
 * Limits belong to the user, not the socket: per-socket limiters let one cookie open many
 * connections and multiply its message rate. Entries outlive the user's last socket by
 * IDLE_LIMITS_MS, so reconnecting does not reset the window.
 */
interface UserLimits {
  messages: SlidingWindowLimiter;
  joins: SlidingWindowLimiter;
  typing: SlidingWindowLimiter;
  sockets: number;
  lastSeen: number;
}
const IDLE_LIMITS_MS = 60_000;

interface SocketData {
  userId: string;
  name: string;
  roomId: string | null;
  limits: UserLimits;
}

export type ChatServer = Server<
  ClientToServerEvents,
  ServerToClientEvents,
  Record<string, never>,
  SocketData
>;
type ChatSocket = Socket<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;

const channel = (roomId: string) => `room:${roomId}`;

export interface RealtimeOptions {
  httpServer: HttpServer;
  pub: Redis;
  sub: Redis;
  store: ChatStore;
  secret: string;
  log: Logger;
}

export interface Realtime {
  io: ChatServer;
  notifyRoomsChanged(): void;
  /** Removes this instance's connections from presence and closes every socket and the HTTP server. */
  close(): Promise<void>;
}

export function createRealtime({ httpServer, pub, sub, store, secret, log }: RealtimeOptions): Realtime {
  const userLimits = new Map<string, UserLimits>();
  const limitsFor = (userId: string): UserLimits => {
    let limits = userLimits.get(userId);
    if (!limits) {
      limits = {
        messages: new SlidingWindowLimiter(LIMITS.messagesPerWindow, LIMITS.messageWindowMs),
        joins: new SlidingWindowLimiter(20, 10_000),
        typing: new SlidingWindowLimiter(30, 10_000),
        sockets: 0,
        lastSeen: Date.now(),
      };
      userLimits.set(userId, limits);
    }
    return limits;
  };

  const io: ChatServer = new Server(httpServer, {
    serveClient: false,
    adapter: createAdapter(pub, sub, { key: "chat:sio" }),
    maxHttpBufferSize: 16 * 1024,
    // Cross-site WebSocket hijacking protection: browsers always send Origin on the handshake.
    allowRequest: (req, cb) => {
      const ok = isSameOrigin(req.headers.origin, [
        req.headers.host,
        req.headers["x-forwarded-host"] as string,
      ]);
      cb(ok ? null : "origin not allowed", ok);
    },
  });

  io.use(async (socket, next) => {
    try {
      const cookies = parseCookies(socket.request.headers.cookie);
      const userId = verifyUserCookie(secret, cookies[COOKIE_NAME]);
      if (!userId) return next(new Error("unauthorized"));
      const name = await store.getUserName(userId);
      if (!name) return next(new Error("name_required"));
      const limits = limitsFor(userId);
      if (limits.sockets >= MAX_SOCKETS_PER_USER) return next(new Error("too_many_connections"));
      limits.sockets++;
      limits.lastSeen = Date.now();
      socket.data = { userId, name, roomId: null, limits };
      next();
    } catch (err) {
      log.error("socket auth failed", { err });
      next(new Error("unavailable"));
    }
  });

  async function broadcastPresence(roomId: string): Promise<void> {
    const users = await store.presence(roomId);
    io.to(channel(roomId)).emit("presence", { roomId, users });
  }

  async function leaveCurrent(socket: ChatSocket): Promise<void> {
    const { roomId, userId, name } = socket.data;
    if (!roomId) return;
    socket.data.roomId = null;
    await socket.leave(channel(roomId));
    await store.leave(roomId, userId, socket.id);
    socket.to(channel(roomId)).emit("typing", { roomId, userId, name, typing: false });
    await broadcastPresence(roomId);
  }

  io.on("connection", (socket: ChatSocket) => {
    log.debug("socket connected", { socketId: socket.id, userId: socket.data.userId });

    socket.on("room:join", async (payload, ack) => {
      if (typeof ack !== "function") return;
      try {
        const parsed = joinSchema.safeParse(payload);
        if (!parsed.success) return ack({ ok: false, error: firstError(parsed.error) });
        const wait = socket.data.limits.joins.take();
        if (wait > 0) return ack({ ok: false, error: "rate_limited", retryAfterMs: wait });
        const { roomId } = parsed.data;
        const room = await store.getRoom(roomId);
        if (!room) return ack({ ok: false, error: "Unknown room" });
        if (socket.data.roomId !== roomId) await leaveCurrent(socket);
        socket.data.roomId = roomId;
        await socket.join(channel(roomId));
        await store.join(roomId, socket.data.userId, socket.id);
        const [messages, users] = await Promise.all([store.history(roomId), store.presence(roomId)]);
        ack({ ok: true, room: { id: room.id, name: room.name }, messages, users });
        socket.to(channel(roomId)).emit("presence", { roomId, users });
      } catch (err) {
        log.error("room:join failed", { err });
        ack({ ok: false, error: "Server error" });
      }
    });

    socket.on("room:leave", async (payload, ack) => {
      try {
        const parsed = joinSchema.safeParse(payload);
        if (parsed.success && parsed.data.roomId === socket.data.roomId) await leaveCurrent(socket);
        if (typeof ack === "function") ack({ ok: true });
      } catch (err) {
        log.error("room:leave failed", { err });
        if (typeof ack === "function") ack({ ok: false, error: "Server error" });
      }
    });

    socket.on("message:send", async (payload, ack) => {
      if (typeof ack !== "function") return;
      try {
        const parsed = sendSchema.safeParse(payload);
        if (!parsed.success) return ack({ ok: false, error: firstError(parsed.error) });
        const { roomId, text } = parsed.data;
        if (socket.data.roomId !== roomId) return ack({ ok: false, error: "Join the room first" });
        const wait = socket.data.limits.messages.take();
        if (wait > 0) return ack({ ok: false, error: "rate_limited", retryAfterMs: wait });
        const message = await store.addMessage(
          roomId,
          { userId: socket.data.userId, name: socket.data.name },
          text,
        );
        io.to(channel(roomId)).emit("message", message);
        socket.to(channel(roomId)).emit("typing", {
          roomId,
          userId: socket.data.userId,
          name: socket.data.name,
          typing: false,
        });
        ack({ ok: true, message });
      } catch (err) {
        log.error("message:send failed", { err });
        ack({ ok: false, error: "Server error" });
      }
    });

    socket.on("typing", (payload) => {
      const parsed = typingSchema.safeParse(payload);
      if (!parsed.success || parsed.data.roomId !== socket.data.roomId) return;
      if (socket.data.limits.typing.take() > 0) return;
      socket.to(channel(parsed.data.roomId)).emit("typing", {
        roomId: parsed.data.roomId,
        userId: socket.data.userId,
        name: socket.data.name,
        typing: parsed.data.typing,
      });
    });

    socket.on("disconnect", (reason) => {
      log.debug("socket disconnected", { socketId: socket.id, reason });
      socket.data.limits.sockets--;
      socket.data.limits.lastSeen = Date.now();
      leaveCurrent(socket).catch((err) => log.error("disconnect cleanup failed", { err }));
    });
  });

  // Heartbeat: refresh this instance's presence entries and drop entries left by crashed instances.
  const timer = setInterval(async () => {
    const idleBefore = Date.now() - IDLE_LIMITS_MS;
    for (const [userId, limits] of userLimits) {
      if (limits.sockets <= 0 && limits.lastSeen < idleBefore) userLimits.delete(userId);
    }
    try {
      const entries: Array<{ roomId: string; userId: string; socketId: string }> = [];
      for (const s of io.of("/").sockets.values()) {
        if (s.data.roomId) entries.push({ roomId: s.data.roomId, userId: s.data.userId, socketId: s.id });
      }
      await store.heartbeat(entries);
      for (const roomId of new Set(entries.map((e) => e.roomId))) {
        if ((await store.pruneStalePresence(roomId)) > 0) await broadcastPresence(roomId);
      }
    } catch (err) {
      log.warn("presence heartbeat failed", { err });
    }
  }, HEARTBEAT_MS);
  timer.unref();

  return {
    io,
    notifyRoomsChanged: () => {
      io.emit("rooms:changed");
    },
    async close() {
      clearInterval(timer);
      const sockets = [...io.of("/").sockets.values()];
      await Promise.allSettled(sockets.map((s) => leaveCurrent(s)));
      await new Promise<void>((resolve) => io.close(() => resolve()));
    },
  };
}
