import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fixedWindowHit } from "../../src/server/rate-limit.ts";
import { ChatStore, PRESENCE_STALE_MS, ROOM_TTL_MS, RoomExistsError } from "../../src/server/store.ts";

const url = process.env.TEST_REDIS_URL;
if (!url)
  throw new Error(
    "TEST_REDIS_URL is required (a Redis database these tests may flush), e.g. redis://localhost:6379/15",
  );

let redis: Redis;
let now = 1_800_000_000_000;
const store = () => new ChatStore(redis, () => now);
const alice = { userId: "aliceaaaaaaaaaaaaaaaaa", name: "Alice" };
const bob = { userId: "bobbbbbbbbbbbbbbbbbbbb", name: "Bob" };

beforeAll(() => {
  redis = new Redis(url, { maxRetriesPerRequest: 1 });
});
afterAll(async () => {
  await redis.flushdb();
  await redis.quit();
});
beforeEach(async () => {
  await redis.flushdb();
  now = 1_800_000_000_000;
});

describe("rooms", () => {
  it("seeds General only when there are no rooms", async () => {
    const s = store();
    expect(await s.seedDefaultRoom()).toBe(true);
    expect(await s.seedDefaultRoom()).toBe(false);
    expect((await s.listRooms()).map((r) => r.id)).toEqual(["general"]);
  });

  it("creates rooms, refuses duplicate slugs and lists by last activity", async () => {
    const s = store();
    await s.createRoom("Alpha", alice.userId);
    now += 1000;
    await s.createRoom("Beta room", alice.userId);
    await expect(s.createRoom("beta  ROOM".replace("  ", " "), bob.userId)).rejects.toBeInstanceOf(
      RoomExistsError,
    );
    expect((await s.listRooms()).map((r) => r.id)).toEqual(["beta-room", "alpha"]);
    now += 1000;
    await s.addMessage("alpha", alice, "bump");
    const rooms = await s.listRooms();
    expect(rooms.map((r) => r.id)).toEqual(["alpha", "beta-room"]);
    expect(rooms[0]).toMatchObject({ name: "Alpha", lastActivity: now });
    expect(await redis.pttl("chat:room:alpha")).toBeGreaterThan(ROOM_TTL_MS - 5000);
  });

  it("prunes rooms idle for more than 7 days and rooms whose hash expired", async () => {
    const s = store();
    await s.createRoom("Old", alice.userId);
    await s.createRoom("Ghost", alice.userId);
    await redis.del("chat:room:ghost"); // as if its TTL fired
    now += ROOM_TTL_MS + 1;
    await s.createRoom("Fresh", alice.userId);
    expect((await s.listRooms()).map((r) => r.id)).toEqual(["fresh"]);
    expect(await redis.zscore("chat:rooms", "old")).toBeNull();
    expect(await redis.zscore("chat:rooms", "ghost")).toBeNull();
  });
});

describe("messages", () => {
  it("keeps the last 100 messages, oldest first, with server timestamps and TTL", async () => {
    const s = store();
    await s.createRoom("General", "system");
    for (let i = 0; i < 105; i++) {
      now += 1;
      await s.addMessage("general", i % 2 ? alice : bob, `m${i}`);
    }
    expect(await redis.llen("chat:room:general:messages")).toBe(100);
    const h = await s.history("general");
    expect(h).toHaveLength(100);
    expect(h[0]?.text).toBe("m5");
    expect(h[99]).toMatchObject({
      text: "m104",
      userId: bob.userId,
      name: "Bob",
      ts: now,
      roomId: "general",
    });
    expect(new Set(h.map((m) => m.id)).size).toBe(100);
    expect(await redis.pttl("chat:room:general:messages")).toBeGreaterThan(ROOM_TTL_MS - 5000);
  });

  it("skips corrupt entries", async () => {
    const s = store();
    await s.addMessage("general", alice, "ok");
    await redis.lpush("chat:room:general:messages", "not json");
    expect((await s.history("general")).map((m) => m.text)).toEqual(["ok"]);
  });
});

describe("presence", () => {
  it("lists distinct users across connections and removes them on leave", async () => {
    const s = store();
    await s.setUserName(alice.userId, alice.name);
    await s.setUserName(bob.userId, bob.name);
    await s.join("general", alice.userId, "sock1");
    await s.join("general", alice.userId, "sock2"); // second tab
    await s.join("general", bob.userId, "sock3");
    expect(await s.presence("general")).toEqual([alice, bob]);
    expect((await s.onlineCounts(["general", "empty"])).get("general")).toBe(2);
    await s.leave("general", alice.userId, "sock1");
    expect(await s.presence("general")).toEqual([alice, bob]); // still has another tab
    await s.leave("general", alice.userId, "sock2");
    expect(await s.presence("general")).toEqual([bob]);
  });

  it("expires connections without a heartbeat and never resurrects removed ones", async () => {
    const s = store();
    await s.setUserName(alice.userId, alice.name);
    await s.setUserName(bob.userId, bob.name);
    await s.join("general", alice.userId, "a");
    await s.join("general", bob.userId, "b");
    now += PRESENCE_STALE_MS - 1000;
    await s.heartbeat([{ roomId: "general", userId: alice.userId, socketId: "a" }]);
    now += 2000; // bob is now stale, alice was refreshed
    expect(await s.onlineCounts(["general"])).toEqual(new Map([["general", 1]]));
    expect(await s.pruneStalePresence("general")).toBe(1);
    expect(await s.presence("general")).toEqual([alice]);
    await s.heartbeat([{ roomId: "general", userId: bob.userId, socketId: "b" }]);
    expect(await s.presence("general")).toEqual([alice]);
  });

  it("stores display names with a TTL", async () => {
    const s = store();
    expect(await s.getUserName(alice.userId)).toBeNull();
    await s.setUserName(alice.userId, "Alice");
    expect(await s.getUserName(alice.userId)).toBe("Alice");
    expect(await redis.ttl(`chat:user:${alice.userId}`)).toBeGreaterThan(29 * 24 * 3600);
  });
});

describe("shared rate limit counter", () => {
  it("limits per window with INCR + PEXPIRE", async () => {
    for (let i = 0; i < 3; i++)
      expect(await fixedWindowHit(redis, "chat:rl:test", 3, 60_000, 60_000)).toBe(0);
    expect(await fixedWindowHit(redis, "chat:rl:test", 3, 60_000, 90_000)).toBe(30_000);
    expect(await redis.pttl("chat:rl:test:1")).toBeGreaterThan(0);
  });
});
