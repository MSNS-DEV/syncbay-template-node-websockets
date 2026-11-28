# Spec: Node.js Realtime Chat (`node-websockets`)

## Purpose

A production-shaped starting point for realtime apps on Node.js: a multi-room chat with presence and
typing indicators that scales horizontally. Several app instances share rooms, history and presence
through Redis, so it can run behind a load balancer with any number of replicas.

## Stack

- Node.js 22, TypeScript, bundled with esbuild (server and browser code), type-checked with `tsc`.
- Express 5 (HTTP, static files, JSON API), Socket.IO 4 (WebSocket with long-polling fallback).
- `@socket.io/redis-adapter` over Redis pub/sub: an event emitted to a room on one instance reaches
  sockets connected to every other instance.
- ioredis (commands + one pub/sub pair), zod (input validation).
- Frontend: static HTML/CSS and vanilla TypeScript compiled to one JS file (Socket.IO client bundled).

## Features

1. **Display name, no accounts.** The first visit gets a random user id in a signed (HMAC-SHA256)
   httpOnly cookie. The user picks a display name (1–32 chars), stored in Redis for 30 days.
2. **Rooms.** List rooms ordered by last activity; create a room (2–40 chars, letters, digits, space,
   `-`, `_`; the id is the lower-case slug; duplicates are refused with 409). Every instance is told
   to refresh its room list (`rooms:changed`). A room idle for 7 days expires with its history.
   A `general` room is created when there are no rooms (`SEED_DEMO_DATA`, default true).
3. **Join a room.** The join acknowledgement carries the last 100 messages and the presence list.
4. **Live messages** with server-side ids and timestamps, 1–2000 characters after trimming.
   Control characters other than newline/tab are removed. The client renders message text with
   `textContent` only, so HTML is shown literally.
5. **History:** the last 100 messages per room in a Redis list (`LPUSH` + `LTRIM`), with a 7 day TTL
   refreshed by activity.
6. **Typing indicator:** relayed to the other members of the room; it clears after 4 s of silence.
7. **Presence** per room: who is in the room right now, across all instances. Each connection is a
   member of a Redis sorted set scored by its last heartbeat (15 s). Entries are removed on leave and
   disconnect, and entries older than 45 s (crashed instance) are dropped on every read and heartbeat.
8. **Rate limits:** 10 messages per 10 s per user, shared by all of that user's sockets on an
   instance (sliding window, in memory), and at most 5 open sockets per user per instance;
   HTTP writes (`POST /api/session`, `POST /api/rooms`) are limited per user and IP in Redis
   (fixed one-minute window), answered with 429 and `Retry-After`.
9. **Reconnect handling:** the client shows the connection state, re-joins the current room after a
   reconnect and merges the missed history (de-duplicated by message id).

## Data model (Redis keys, prefix `chat:`)

| Key                              | Type    | Content                                     | TTL                                 |
| -------------------------------- | ------- | ------------------------------------------- | ----------------------------------- |
| `chat:rooms`                     | ZSET    | room id → last activity (ms)                | none (stale members pruned on read) |
| `chat:room:<id>`                 | HASH    | `name`, `createdAt`, `createdBy`            | 7 d, refreshed on activity          |
| `chat:room:<id>:messages`        | LIST    | JSON messages, newest first, max 100        | 7 d, refreshed on activity          |
| `chat:room:<id>:presence`        | ZSET    | `<userId>:<socketId>` → last heartbeat (ms) | 1 d                                 |
| `chat:user:<userId>`             | STRING  | display name                                | 30 d                                |
| `chat:rl:<scope>:<key>:<window>` | STRING  | request counter                             | 60 s                                |
| `socket.io#*`                    | pub/sub | Redis adapter channels                      | —                                   |

Message: `{ id, roomId, userId, name, text, ts }`.

## HTTP routes

| Method | Path           | Description                                                            |
| ------ | -------------- | ---------------------------------------------------------------------- |
| GET    | `/`            | Chat UI (static, branding injected)                                    |
| GET    | `/health`      | `200 {"status":"ok","checks":{"redis":"ok"}}` or `503`                 |
| GET    | `/api/session` | `{ userId, name, csrfToken }` (issues the cookie when missing)         |
| POST   | `/api/session` | `{ name }` → sets the display name (CSRF token required)               |
| GET    | `/api/rooms`   | `{ rooms: [{ id, name, lastActivity, online }] }`                      |
| POST   | `/api/rooms`   | `{ name }` → `201 { room }`, `400`, `409`, `429` (CSRF token required) |
| WS     | `/socket.io/`  | Socket.IO, cookie-authenticated, same-origin only                      |

CSRF: every cookie-authenticated write sends `X-CSRF-Token` (an HMAC of the user id) and must have a
same-origin `Origin` when the browser sends one. The Socket.IO handshake also checks `Origin`.

## Socket events

Client → server (each with an acknowledgement `{ ok, ... } | { ok: false, error }`):
`room:join { roomId }`, `room:leave { roomId }`, `message:send { roomId, text }`,
`typing { roomId, typing }` (no ack).

Server → client: `message`, `presence { roomId, users: [{ userId, name }] }`,
`typing { roomId, userId, name, typing }`, `rooms:changed`.

## Env vars

| Var              | Required         | Default   | Purpose                                                      |
| ---------------- | ---------------- | --------- | ------------------------------------------------------------ |
| `PORT`           | no               | `3000`    | Listening port                                               |
| `REDIS_URL`      | yes              | —         | Redis connection URL                                         |
| `SESSION_SECRET` | yes (≥ 32 chars) | —         | Cookie and CSRF signing key                                  |
| `COOKIE_SECURE`  | no               | `auto`    | `true` / `false` / `auto` (secure when the request is HTTPS) |
| `TRUST_PROXY`    | no               | `1`       | Express `trust proxy` hop count                              |
| `SEED_DEMO_DATA` | no               | `true`    | Create `general` when there are no rooms                     |
| `LOG_LEVEL`      | no               | `info`    | `debug` / `info` / `warn` / `error`                          |
| `BRAND_NAME`     | no               | `Syncbay` | Name in the header                                           |
| `BRAND_LOGO_URL` | no               | —         | Logo URL (https)                                             |
| `BRAND_PRIMARY`  | no               | `#06b6d4` | Primary colour                                               |

## Services

- Redis 7 (`redis:7-alpine`): data and pub/sub. Any Redis-compatible server works (Valkey).

## Non-goals

- Accounts, passwords, OAuth, private rooms or direct messages.
- Message editing, deletion, reactions, file uploads, push notifications.
- Durable storage beyond Redis (history is a rolling window of 100 messages per room).
- Moderation tooling.
