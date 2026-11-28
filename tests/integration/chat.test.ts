// Runs against the live stack: APP_URL (instance A) and APP_URL_B (instance B, optional).
import { io, type Socket } from "socket.io-client";
import { afterAll, describe, expect, it } from "vitest";
import type { ClientToServerEvents, ServerToClientEvents } from "../../src/shared/events.ts";

const A = process.env.APP_URL ?? `http://localhost:${process.env.APP_PORT ?? "3000"}`;
const B = process.env.APP_URL_B;
type Client = Socket<ServerToClientEvents, ClientToServerEvents>;

interface Session {
  cookie: string;
  csrf: string;
  userId: string;
}

function post(base: string, path: string, s: Session, body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: s.cookie, "x-csrf-token": s.csrf, ...headers },
    body: JSON.stringify(body),
  });
}

async function session(base: string, name?: string): Promise<Session> {
  const res = await fetch(`${base}/api/session`);
  const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] as string;
  const body = (await res.json()) as { csrfToken: string; userId: string };
  const s = { cookie, csrf: body.csrfToken, userId: body.userId };
  if (name) {
    const r = await post(base, "/api/session", s, { name });
    expect(r.status).toBe(200);
  }
  return s;
}

const sockets: Client[] = [];
function open(base: string, cookie: string, origin?: string): Client {
  const socket: Client = io(base, {
    transports: ["websocket"],
    extraHeaders: origin ? { cookie, origin } : { cookie },
    reconnection: false,
    forceNew: true,
  });
  sockets.push(socket);
  return socket;
}

function connected(socket: Client): Promise<Client> {
  return new Promise((resolve, reject) => {
    socket.once("connect", () => resolve(socket));
    socket.once("connect_error", reject);
  });
}

const connect = (base: string, s: Session) => connected(open(base, s.cookie));

function next<E extends keyof ServerToClientEvents>(
  socket: Client,
  event: E,
  match: (...args: Parameters<ServerToClientEvents[E]>) => boolean = () => true,
  timeoutMs = 5000,
): Promise<Parameters<ServerToClientEvents[E]>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${event}`)), timeoutMs);
    const handler = (...args: Parameters<ServerToClientEvents[E]>) => {
      if (!match(...args)) return;
      clearTimeout(timer);
      socket.off(event, handler as never);
      resolve(args);
    };
    socket.on(event, handler as never);
  });
}

async function newRoom(base: string, s: Session): Promise<{ id: string; name: string }> {
  const name = `it ${Date.now().toString(36)} ${Math.random().toString(36).slice(2, 6)}`;
  const res = await post(base, "/api/rooms", s, { name });
  expect(res.status).toBe(201);
  return ((await res.json()) as { room: { id: string; name: string } }).room;
}

afterAll(() => {
  for (const s of sockets) s.disconnect();
});

describe("HTTP API", () => {
  it("health checks Redis", async () => {
    const res = await fetch(`${A}/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ status: "ok", checks: { redis: "ok" } });
  });

  it("serves the UI with security headers and a signed httpOnly cookie", async () => {
    const res = await fetch(`${A}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(res.headers.get("set-cookie")).toMatch(/sb_chat=[\w-]{22}\.[\w-]+;.*HttpOnly; SameSite=Lax/);
    expect(await res.text()).toContain("<title>");
  });

  it("requires a CSRF token and a same-origin Origin for writes", async () => {
    const s = await session(A);
    expect((await post(A, "/api/session", { ...s, csrf: "nope" }, { name: "Mallory" })).status).toBe(403);
    expect(
      (await post(A, "/api/session", s, { name: "Mallory" }, { origin: "https://evil.example" })).status,
    ).toBe(403);
  });

  it("validates names and rooms", async () => {
    const s = await session(A);
    const bad = await post(A, "/api/session", s, { name: "" });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toBe("Name is required");
    expect((await post(A, "/api/rooms", s, { name: "Room" })).status).toBe(400); // no display name yet
    await post(A, "/api/session", s, { name: "Validator" });
    expect((await post(A, "/api/rooms", s, { name: "<b>x</b>" })).status).toBe(400);
    const room = await newRoom(A, s);
    const list = (await (await fetch(`${A}/api/rooms`)).json()) as { rooms: Array<{ id: string }> };
    expect(list.rooms.some((r) => r.id === room.id)).toBe(true);
    const dup = await post(A, "/api/rooms", s, { name: room.name.toUpperCase() });
    expect(dup.status).toBe(409);
  });

  it("rate limits room creation per user", async () => {
    const s = await session(A, "Creator");
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      statuses.push((await post(A, "/api/rooms", s, { name: `rl ${Date.now().toString(36)} ${i}` })).status);
    }
    expect(statuses).toEqual([201, 201, 201, 201, 201, 429]);
  });
});

describe("Socket.IO", () => {
  it("refuses sockets without a name or from another origin", async () => {
    const anon = await session(A);
    await expect(connect(A, anon)).rejects.toThrow("name_required");
    const named = await session(A, "Origin Test");
    await expect(connected(open(A, named.cookie, "https://evil.example"))).rejects.toThrow();
    await expect(connected(open(A, "sb_chat=forged.value"))).rejects.toThrow("unauthorized");
  });

  it("delivers messages, history, presence and typing in a room", async () => {
    const sa = await session(A, "Ada");
    const sb = await session(A, "Brian");
    const { id: roomId } = await newRoom(A, sa);
    const ca = await connect(A, sa);
    const cb = await connect(A, sb);

    const ja = await ca.emitWithAck("room:join", { roomId });
    expect(ja).toMatchObject({ ok: true, messages: [], users: [{ name: "Ada" }] });
    const presence = next(ca, "presence", (p) => p.users.length === 2);
    const jb = await cb.emitWithAck("room:join", { roomId });
    expect(jb.ok && jb.users.map((u) => u.name)).toEqual(["Ada", "Brian"]);
    expect((await presence)[0].users.map((u) => u.name)).toEqual(["Ada", "Brian"]);

    const typing = next(cb, "typing");
    ca.emit("typing", { roomId, typing: true });
    expect((await typing)[0]).toMatchObject({ roomId, name: "Ada", typing: true, userId: sa.userId });

    const received = next(cb, "message");
    const sent = await ca.emitWithAck("message:send", { roomId, text: "  <b>hello</b>\u0000  " });
    expect(sent.ok).toBe(true);
    const [msg] = await received;
    expect(msg).toMatchObject({ roomId, name: "Ada", userId: sa.userId, text: "<b>hello</b>" });
    expect(Math.abs(msg.ts - Date.now())).toBeLessThan(5000);

    const again = await cb.emitWithAck("room:join", { roomId });
    expect(again.ok && again.messages.map((m) => m.id)).toEqual([msg.id]);

    const left = next(ca, "presence", (p) => p.users.length === 1);
    cb.disconnect();
    expect((await left)[0].users.map((u) => u.name)).toEqual(["Ada"]);
  });

  it("validates messages and rate limits to 10 per 10 s per user", async () => {
    const s = await session(A, "Spammer");
    const { id: roomId } = await newRoom(A, s);
    const c = await connect(A, s);
    expect(await c.emitWithAck("message:send", { roomId, text: "not joined" })).toEqual({
      ok: false,
      error: "Join the room first",
    });
    await c.emitWithAck("room:join", { roomId });
    expect(await c.emitWithAck("message:send", { roomId, text: "   " })).toMatchObject({
      ok: false,
      error: "Message is empty",
    });
    expect(await c.emitWithAck("message:send", { roomId, text: "x".repeat(2001) })).toMatchObject({
      ok: false,
    });
    expect(await c.emitWithAck("room:join", { roomId: "../etc" })).toMatchObject({
      ok: false,
      error: "Unknown room",
    });
    const results = [];
    for (let i = 0; i < 11; i++) results.push(await c.emitWithAck("message:send", { roomId, text: `m${i}` }));
    expect(results.slice(0, 10).every((r) => r.ok)).toBe(true);
    expect(results[10]).toMatchObject({ ok: false, error: "rate_limited" });
    const r = results[10] as { retryAfterMs: number };
    expect(r.retryAfterMs).toBeGreaterThan(0);
    expect(r.retryAfterMs).toBeLessThanOrEqual(10_000);
  });

  it("shares the message limit across a user's sockets and caps them at 5", async () => {
    // Own client IP (TRUST_PROXY=1), so this test does not use up the shared 20 names/min budget.
    const s = await session(A);
    const named = await post(
      A,
      "/api/session",
      s,
      { name: "Multi Tab" },
      { "x-forwarded-for": "198.51.100.77" },
    );
    expect(named.status).toBe(200);
    const { id: roomId } = await newRoom(A, s);
    const tabs = await Promise.all([connect(A, s), connect(A, s)]);
    for (const tab of tabs) await tab.emitWithAck("room:join", { roomId });
    const results = [];
    for (let i = 0; i < 12; i++) {
      const tab = tabs[i % 2] as Client;
      results.push(await tab.emitWithAck("message:send", { roomId, text: `t${i}` }));
    }
    expect(results.filter((r) => r.ok)).toHaveLength(10);
    expect(results[10]).toMatchObject({ ok: false, error: "rate_limited" });
    for (let i = 0; i < 3; i++) await connect(A, s);
    await expect(connect(A, s)).rejects.toThrow("too_many_connections");
  });

  it.skipIf(!B)("shares rooms across instances through the Redis adapter", async () => {
    const base = B as string;
    const sa = await session(A, "Instance A");
    const sb = await session(base, "Instance B");
    const { id: roomId } = await newRoom(A, sa);
    const ca = await connect(A, sa);
    const cb = await connect(base, sb);
    await ca.emitWithAck("room:join", { roomId });
    const presence = next(ca, "presence", (p) => p.users.length === 2);
    await cb.emitWithAck("room:join", { roomId });
    await presence;
    const atB = next(cb, "message");
    await ca.emitWithAck("message:send", { roomId, text: "from A" });
    expect((await atB)[0].text).toBe("from A");
    const atA = next(ca, "message");
    await cb.emitWithAck("message:send", { roomId, text: "from B" });
    expect((await atA)[0].text).toBe("from B");
    const changed = next(cb, "rooms:changed");
    await newRoom(A, sa);
    await changed;
  });
});
