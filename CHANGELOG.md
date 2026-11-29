# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.0.0] - 2026-11-27

### Added

- Multi-room realtime chat on Express 5 and Socket.IO 4 with the Redis adapter, so any number of
  app instances share rooms, history and presence.
- Display names without accounts (signed httpOnly session cookie with a random user id).
- Rooms stored in Redis, ordered by last activity, expiring after 7 idle days; `General` seeded.
- Message history (last 100 per room), server timestamps, typing indicator and per-room presence
  with heartbeats and expiry.
- Per-user rate limit shared by all of a user's sockets (10 messages / 10 s, at most 5 sockets per
  user per instance), 2000-character limit, server-side sanitisation and text-only rendering; Redis-backed rate limits on HTTP writes; CSRF tokens and Origin checks.
- Accessible, responsive UI with dark mode, connection status and automatic reconnect.
- `/health`, JSON logs, graceful shutdown, Alpine image without `node_modules`.
- `compose.yaml`, `compose.scale.yaml` (two instances), `syncbay.json`, CI with unit, Redis,
  integration and Playwright end-to-end tests.
- Community health files (contributing guide, Contributor Covenant 2.1, security policy, issue
  forms, pull request template) and a `release-announce` workflow that posts release notes to the
  Announcements discussion category.

### Security

- Message, join and typing limits belong to the user and are shared by all of that user's sockets
  (they outlive the last socket by a minute), and a user may hold at most 5 sockets per instance, so
  opening many connections no longer multiplies the rate.
