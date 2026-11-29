# Node.js Realtime Chat

**Multi-room chat with presence and typing indicators on Express, Socket.IO and Redis. Run one instance or twenty: they share rooms through Redis pub/sub.**

![Chat room in light mode](docs/screenshots/home-light.png)

[![Deploy to Syncbay](https://syncbay.app/button.svg)](https://syncbay.app/new?template=MSNS-DEV/syncbay-template-node-websockets)

## Features

- **Rooms:** list, create (validated names, unique slugs) and join. Rooms are ordered by last activity and expire after 7 days without messages. A `General` room is created on first start.
- **Live messages** with server-side ids and timestamps; the last 100 messages per room are kept in Redis.
- **Presence:** who is in the room right now, across every instance, kept fresh by heartbeats and cleaned up on disconnect or when an instance dies.
- **Typing indicator** that clears itself.
- **No accounts:** visitors pick a display name; a signed, httpOnly cookie keeps a random user id.
- **Horizontal scaling:** `@socket.io/redis-adapter` forwards room events between instances. `compose.scale.yaml` runs two instances so you can watch it work.
- **Safe by default:** 10 messages per 10 s per user (at most 5 sockets per user), 2000 characters per message, control characters stripped, text-only rendering (HTML is shown literally), CSRF tokens and Origin checks, CSP and other security headers, Redis-backed rate limits on HTTP writes.
- **Resilient client:** connection status, automatic reconnect, re-join and catch-up of missed messages.
- **Operations:** `GET /health` (Redis `PING`), one JSON log line per request, graceful shutdown on SIGTERM.
- **Small:** the image is Alpine + Node.js + one bundled JS file (no `node_modules`), about 28 MB of RAM at idle.
- Accessible, responsive (360 px and up), dark mode with a toggle, brandable through env vars.

| Dark mode                                    | Instance B receiving messages sent through instance A     |
| -------------------------------------------- | --------------------------------------------------------- |
| ![Dark mode](docs/screenshots/home-dark.png) | ![Second instance](docs/screenshots/scale-instance-b.png) |

## Quick start

```bash
docker compose up
```

Open http://localhost:3000. To see horizontal scaling, start a second instance on port 3001 that shares the same Redis:

```bash
docker compose -f compose.yaml -f compose.scale.yaml up
```

Open http://localhost:3000 in one browser and http://localhost:3001 in another (or a private window), join the same room and chat.

## Local development without Docker

Requirements: Node.js 22.12+ and a Redis 7 server (or Valkey).

```bash
npm install
cp .env.example .env            # then set REDIS_URL=redis://localhost:6379
npm run dev                     # rebuilds dist/ on change (esbuild watch)
node --env-file=.env dist/server.js
```

`npm run build` produces `dist/server.js` (the server bundle) and `dist/public/` (static files and the browser bundle).

## Environment variables

| Variable         | Required | Default   | Description                                                                                     |
| ---------------- | -------- | --------- | ----------------------------------------------------------------------------------------------- |
| `REDIS_URL`      | yes      | —         | Redis connection URL (data and pub/sub)                                                         |
| `SESSION_SECRET` | yes      | —         | At least 32 characters; signs the session cookie and CSRF tokens. Same value on every instance. |
| `PORT`           | no       | `3000`    | Listening port                                                                                  |
| `COOKIE_SECURE`  | no       | `auto`    | `true`, `false` or `auto` (secure when the request is HTTPS)                                    |
| `TRUST_PROXY`    | no       | `1`       | Number of reverse proxies in front of the app                                                   |
| `SEED_DEMO_DATA` | no       | `true`    | Create a `General` room when there are no rooms                                                 |
| `LOG_LEVEL`      | no       | `info`    | `debug`, `info`, `warn` or `error` (`/health` requests log at `debug`)                          |
| `BRAND_NAME`     | no       | `Syncbay` | Name shown in the header                                                                        |
| `BRAND_LOGO_URL` | no       | —         | Logo URL (http/https)                                                                           |
| `BRAND_PRIMARY`  | no       | `#06b6d4` | Primary colour (hex), exposed as `--brand-primary`                                              |

The app exits with a clear message when a required variable is missing or invalid.

## Architecture

```mermaid
flowchart LR
  B1[Browser] -- WebSocket --> A1[App instance A]
  B2[Browser] -- WebSocket --> A2[App instance B]
  A1 -- commands --> R[(Redis)]
  A2 -- commands --> R
  A1 <-- pub/sub: room events --> R
  A2 <-- pub/sub: room events --> R
```

- `src/server/app.ts`: Express (UI, `/health`, `/api/session`, `/api/rooms`, security headers, CSRF).
- `src/server/realtime.ts`: Socket.IO events (`room:join`, `room:leave`, `message:send`, `typing`), presence heartbeat.
- `src/server/store.ts`: all state in Redis: `chat:rooms` (sorted set by activity), `chat:room:<id>` (hash), `chat:room:<id>:messages` (list, `LTRIM` to 100, 7-day TTL), `chat:room:<id>:presence` (sorted set of connections by heartbeat), `chat:user:<id>` (display name).
- `src/client/app.ts`: the browser client (vanilla TypeScript, bundled with the Socket.IO client).
- `src/shared/events.ts`: the typed event contract used by both sides.

The client connects over WebSocket first. If your load balancer forces HTTP long-polling, enable sticky sessions for it. See [docs/spec.md](docs/spec.md) for the full spec.

## Tests

```bash
npm run lint && npm run format:check && npm run typecheck
npm test                                                   # unit tests
TEST_REDIS_URL=redis://localhost:6379/15 npm run test:redis  # store tests (flushes that database)

docker compose -f compose.yaml -f compose.scale.yaml up -d --wait
APP_URL_B=http://localhost:3001 npm run test:integration    # Socket.IO client against both instances
npm run test:e2e                                           # Playwright (Chromium)
```

The end-to-end suite covers health, two browsers chatting with presence and typing, a message crossing from instance A to instance B, the rate limit, literal HTML, the length limit, dark mode, reconnect after an instance restart and the 360 px layout. It restarts the `app2` container with `docker compose`, so run it from the repository root against the scale stack.

## Measured footprint

Measured on 2026-11-27 with Docker 29 on Linux; the raw numbers are in [`docs/metrics.json`](docs/metrics.json). Your hardware will give different numbers.

| Metric                                 | Value                                                 |
| -------------------------------------- | ----------------------------------------------------- |
| Image size (`docker image inspect`)    | 175.4 MB                                              |
| Idle memory, app container             | 27.6 MB                                               |
| Cold start until `/health` answers 200 | 1,180 ms (1.2 s)                                      |
| Base images                            | `node:22-alpine3.22`, `alpine:3.22`, `redis:7-alpine` |

Image size is `docker image inspect --format '{{.Size}}'` divided by 10⁶. Idle memory is `docker stats --no-stream` for the app container after the stack is healthy, five requests and 60 s of idle time. Cold start is the time from `docker compose up -d app`, with the database services already healthy, until `/health` answers 200.

## Deploy on Syncbay

Click **Deploy to Syncbay** above. Syncbay reads [`syncbay.json`](syncbay.json), provisions Redis (`REDIS_URL`), generates `SESSION_SECRET`, builds the Dockerfile and checks `/health`. Add instances whenever you like: they share rooms through Redis.

## Community

- **Questions and ideas:** [Discussions](https://github.com/MSNS-DEV/syncbay-template-node-websockets/discussions). Ask in Q&A, and share what you built in Show and tell.
- **Bugs and feature requests:** [open an issue](https://github.com/MSNS-DEV/syncbay-template-node-websockets/issues/new/choose). New here? Try a [good first issue](https://github.com/MSNS-DEV/syncbay-template-node-websockets/labels/good%20first%20issue).
- **Contributing:** read [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md).
- **Security:** report vulnerabilities privately, as described in [SECURITY.md](SECURITY.md).

## Licence

[MIT](LICENSE)

---

Built by [MSNS-DEV](https://github.com/MSNS-DEV) · Deploy on [Syncbay](https://syncbay.app)
