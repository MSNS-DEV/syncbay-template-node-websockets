# Contributing to Node.js Realtime Chat

Thanks for helping improve `syncbay-template-node-websockets`. This guide covers the local setup, the test
suites, the commit style and what a pull request needs.

- **Questions:** ask in [Discussions Q&A](https://github.com/MSNS-DEV/syncbay-template-node-websockets/discussions/categories/q-a).
- **Bugs and ideas:** [open an issue](https://github.com/MSNS-DEV/syncbay-template-node-websockets/issues/new/choose). Issues labelled
  [good first issue](https://github.com/MSNS-DEV/syncbay-template-node-websockets/labels/good%20first%20issue) are small and well described.
- **Security problems:** never in public. See [SECURITY.md](SECURITY.md).
- Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

Before you start on a larger change, open an issue or a discussion first, so that we can agree on the
approach. Templates stay small on purpose.

## Development setup

### With Docker

```bash
docker compose up
```

Open <http://localhost:3000>. Migrations run when the app starts. The README's
[Quick start](README.md#quick-start) lists the demo data, logins and host ports.

### Without Docker

Requirements: Node.js 22.12+ and a Redis 7 server (or Valkey).

```bash
npm install
cp .env.example .env            # then set REDIS_URL=redis://localhost:6379
npm run dev                     # rebuilds dist/ on change (esbuild watch)
node --env-file=.env dist/server.js
```

`npm run build` produces `dist/server.js` (the server bundle) and `dist/public/` (static files and the browser bundle).

## Running the tests

```bash
npm run lint && npm run format:check && npm run typecheck
npm test                                                   # unit tests
TEST_REDIS_URL=redis://localhost:6379/15 npm run test:redis  # store tests (flushes that database)

docker compose -f compose.yaml -f compose.scale.yaml up -d --wait
APP_URL_B=http://localhost:3001 npm run test:integration    # Socket.IO client against both instances
npm run test:e2e                                           # Playwright (Chromium)
```

The end-to-end suite covers health, two browsers chatting with presence and typing, a message crossing from instance A to instance B, the rate limit, literal HTML, the length limit, dark mode, reconnect after an instance restart and the 360 px layout. It restarts the `app2` container with `docker compose`, so run it from the repository root against the scale stack.

CI (`.github/workflows/ci.yml`, job `ci`) runs these suites on every push and pull request, and `main`
only accepts changes that pass it.

## Conventions

- **Configuration comes only from environment variables.** Add every new variable to `.env.example`
  (with a comment), to the README's variable table and, if people set it when deploying, to
  `syncbay.json`. A missing required variable must stop the app at start-up with a clear message.
- **Migrations** run at start-up and must be idempotent.
- **Security:** validate every input, use parameterised queries, never log secrets, tokens or
  personal data, and keep the container non-root.
- **Footprint:** keep dependencies few, pinned to exact versions, with the lockfile committed. If you
  change the `Dockerfile` or dependencies, measure again as described in the README's "Measured
  footprint" section and update `docs/metrics.json`.
- **UI:** semantic HTML with labels and visible focus, AA contrast, usable from 360 px wide, and dark
  mode. The end-to-end suite refreshes `docs/screenshots/`; commit them when the UI changes.
- **Docs:** `docs/spec.md` describes the behaviour; update it together with the code. Add user-visible
  changes to `CHANGELOG.md` under `## [Unreleased]`.

## Commit style

Commits follow [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/):
`type(optional scope): summary`, in the imperative mood and at most 72 characters, for example

```text
fix(security): socket rate limits per user, at most 5 sockets per user
```

Types used in this repository: `feat`, `fix`, `docs`, `test`, `build`, `ci`, `chore`, `refactor` and
`perf`. Security fixes use `fix(security):`. Explain the reason for the change in the body. Mark a
breaking change with `!` after the type and a `BREAKING CHANGE:` footer.

## Pull request checklist

- [ ] `npm run lint && npm run format:check && npm run typecheck && npm test` pass.
- [ ] `npm run test:integration` and `npm run test:e2e` pass against the scale stack (realtime changes).
- [ ] New or changed env vars are in `.env.example`, the README table and `syncbay.json` (if people set them).
- [ ] `docs/spec.md`, the README and `CHANGELOG.md` (`## [Unreleased]`) are up to date.
- [ ] No secrets, tokens or personal data in code, logs, fixtures or screenshots.
- [ ] One topic per pull request, with commits in the style above.

Draft pull requests are welcome if you want early feedback.

## Licence

By contributing, you agree that your contributions are licensed under the [MIT licence](LICENSE)
of this repository.
