import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";
import { HISTORY_LIMIT, slugify } from "./validation.ts";

export const ROOM_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const USER_TTL_S = 30 * 24 * 60 * 60;
export const PRESENCE_STALE_MS = 45_000;
const PRESENCE_KEY_TTL_S = 24 * 60 * 60;

export interface Room {
  id: string;
  name: string;
  createdAt: number;
  lastActivity: number;
}

export interface Message {
  id: string;
  roomId: string;
  userId: string;
  name: string;
  text: string;
  ts: number;
}

export interface PresenceUser {
  userId: string;
  name: string;
}

export class RoomExistsError extends Error {
  constructor(readonly room: Room) {
    super(`Room "${room.name}" already exists`);
  }
}

const K = {
  rooms: "chat:rooms",
  room: (id: string) => `chat:room:${id}`,
  messages: (id: string) => `chat:room:${id}:messages`,
  presence: (id: string) => `chat:room:${id}:presence`,
  user: (id: string) => `chat:user:${id}`,
};

function parseMessage(raw: string): Message | null {
  try {
    const m = JSON.parse(raw) as Message;
    return typeof m.id === "string" && typeof m.text === "string" ? m : null;
  } catch {
    return null;
  }
}

/** All chat state lives in Redis, so every app instance sees the same rooms, history and presence. */
export class ChatStore {
  constructor(
    private readonly redis: Redis,
    private readonly now: () => number = Date.now,
  ) {}

  // ---- users -------------------------------------------------------------

  async setUserName(userId: string, name: string): Promise<void> {
    await this.redis.set(K.user(userId), name, "EX", USER_TTL_S);
  }

  async getUserName(userId: string): Promise<string | null> {
    return this.redis.get(K.user(userId));
  }

  // ---- rooms -------------------------------------------------------------

  /** Drops rooms whose last activity is older than the room TTL (their keys have expired already). */
  async pruneRooms(): Promise<number> {
    return this.redis.zremrangebyscore(K.rooms, "-inf", this.now() - ROOM_TTL_MS);
  }

  async listRooms(limit = 100): Promise<Room[]> {
    await this.pruneRooms();
    const flat = await this.redis.zrevrange(K.rooms, 0, limit - 1, "WITHSCORES");
    const ids: string[] = [];
    const scores: number[] = [];
    for (let i = 0; i < flat.length; i += 2) {
      ids.push(flat[i] as string);
      scores.push(Number(flat[i + 1]));
    }
    if (ids.length === 0) return [];
    const pipe = this.redis.pipeline();
    for (const id of ids) pipe.hgetall(K.room(id));
    const res = (await pipe.exec()) ?? [];
    const rooms: Room[] = [];
    const missing: string[] = [];
    ids.forEach((id, i) => {
      const h = res[i]?.[1] as Record<string, string> | undefined;
      if (!h || !h.name) {
        missing.push(id);
        return;
      }
      rooms.push({ id, name: h.name, createdAt: Number(h.createdAt), lastActivity: scores[i] as number });
    });
    if (missing.length > 0) await this.redis.zrem(K.rooms, ...missing);
    return rooms;
  }

  async getRoom(id: string): Promise<Room | null> {
    const [h, score] = await Promise.all([this.redis.hgetall(K.room(id)), this.redis.zscore(K.rooms, id)]);
    if (!h.name) return null;
    return { id, name: h.name, createdAt: Number(h.createdAt), lastActivity: Number(score ?? h.createdAt) };
  }

  /** Creates a room; throws RoomExistsError when the slug is taken. */
  async createRoom(name: string, createdBy: string): Promise<Room> {
    const id = slugify(name);
    const t = this.now();
    const created = await this.redis.hsetnx(K.room(id), "name", name);
    if (created === 0) {
      const existing = await this.getRoom(id);
      if (existing) throw new RoomExistsError(existing);
    }
    await this.redis
      .multi()
      .hset(K.room(id), { name, createdAt: String(t), createdBy })
      .pexpire(K.room(id), ROOM_TTL_MS)
      .zadd(K.rooms, t, id)
      .exec();
    return { id, name, createdAt: t, lastActivity: t };
  }

  /** Creates `general` when there are no rooms at all. */
  async seedDefaultRoom(): Promise<boolean> {
    await this.pruneRooms();
    if ((await this.redis.zcard(K.rooms)) > 0) return false;
    try {
      await this.createRoom("General", "system");
      return true;
    } catch (err) {
      if (err instanceof RoomExistsError) return false;
      throw err;
    }
  }

  // ---- messages ----------------------------------------------------------

  async addMessage(roomId: string, user: PresenceUser, text: string): Promise<Message> {
    const msg: Message = {
      id: randomUUID(),
      roomId,
      userId: user.userId,
      name: user.name,
      text,
      ts: this.now(),
    };
    await this.redis
      .multi()
      .lpush(K.messages(roomId), JSON.stringify(msg))
      .ltrim(K.messages(roomId), 0, HISTORY_LIMIT - 1)
      .pexpire(K.messages(roomId), ROOM_TTL_MS)
      .pexpire(K.room(roomId), ROOM_TTL_MS)
      .zadd(K.rooms, msg.ts, roomId)
      .exec();
    return msg;
  }

  /** Last `limit` messages, oldest first. */
  async history(roomId: string, limit = HISTORY_LIMIT): Promise<Message[]> {
    const raw = await this.redis.lrange(K.messages(roomId), 0, limit - 1);
    return raw
      .map(parseMessage)
      .filter((m): m is Message => m !== null)
      .reverse();
  }

  // ---- presence ----------------------------------------------------------

  /** Marks one connection (`userId:socketId`) as present in a room. */
  async join(roomId: string, userId: string, socketId: string): Promise<void> {
    await this.redis
      .multi()
      .zadd(K.presence(roomId), this.now(), `${userId}:${socketId}`)
      .expire(K.presence(roomId), PRESENCE_KEY_TTL_S)
      .exec();
  }

  async leave(roomId: string, userId: string, socketId: string): Promise<void> {
    await this.redis.zrem(K.presence(roomId), `${userId}:${socketId}`);
  }

  /** Refreshes the heartbeat of many connections at once (`XX`: never resurrects a removed entry). */
  async heartbeat(entries: Array<{ roomId: string; userId: string; socketId: string }>): Promise<void> {
    if (entries.length === 0) return;
    const t = this.now();
    const pipe = this.redis.pipeline();
    for (const e of entries) {
      pipe.zadd(K.presence(e.roomId), "XX", t, `${e.userId}:${e.socketId}`);
      pipe.expire(K.presence(e.roomId), PRESENCE_KEY_TTL_S);
      pipe.expire(K.user(e.userId), USER_TTL_S);
    }
    await pipe.exec();
  }

  /** Removes connections whose heartbeat is older than PRESENCE_STALE_MS. Returns how many were removed. */
  async pruneStalePresence(roomId: string): Promise<number> {
    return this.redis.zremrangebyscore(K.presence(roomId), "-inf", this.now() - PRESENCE_STALE_MS);
  }

  /** Distinct users present in a room, sorted by name. */
  async presence(roomId: string): Promise<PresenceUser[]> {
    await this.pruneStalePresence(roomId);
    const members = await this.redis.zrange(K.presence(roomId), 0, -1);
    const userIds = [...new Set(members.map((m) => m.slice(0, m.lastIndexOf(":"))))];
    if (userIds.length === 0) return [];
    const names = await this.redis.mget(...userIds.map(K.user));
    return userIds
      .map((userId, i) => ({ userId, name: names[i] ?? "Guest" }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.userId.localeCompare(b.userId));
  }

  /** Online user count per room (stale entries ignored). */
  async onlineCounts(roomIds: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (roomIds.length === 0) return out;
    const min = this.now() - PRESENCE_STALE_MS;
    const pipe = this.redis.pipeline();
    for (const id of roomIds) pipe.zrangebyscore(K.presence(id), min, "+inf");
    const res = (await pipe.exec()) ?? [];
    roomIds.forEach((id, i) => {
      const members = (res[i]?.[1] as string[] | undefined) ?? [];
      out.set(id, new Set(members.map((m) => m.slice(0, m.lastIndexOf(":")))).size);
    });
    return out;
  }
}
