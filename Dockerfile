# syntax=docker/dockerfile:1
# Node.js realtime chat. The build stage bundles server and client with esbuild, so the runtime
# image is plain Alpine + the Node.js binary + one JS file and static assets (no node_modules, no npm).

ARG NODE_IMAGE=node:22-alpine3.22
ARG RUNTIME_IMAGE=alpine:3.22

# ---- build ----------------------------------------------------------------
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund --cache /tmp/npm-cache && rm -rf /tmp/npm-cache
COPY tsconfig.json ./
COPY scripts ./scripts
COPY src ./src
COPY public ./public
RUN node scripts/build.mjs
# The official binary keeps its symbol table; stripping it saves ~15 MB in the runtime image.
RUN apk add --no-cache binutils && cp /usr/local/bin/node /tmp/node && strip --strip-all /tmp/node \
 && /tmp/node -e "process.exit(0)"

# ---- runtime --------------------------------------------------------------
FROM ${RUNTIME_IMAGE} AS runtime
COPY --from=build /tmp/node /usr/local/bin/node
COPY --from=build /usr/lib/libstdc++.so.6 /usr/lib/libgcc_s.so.1 /usr/lib/
RUN addgroup -g 1000 -S node && adduser -u 1000 -S -G node -h /app node
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000
COPY --from=build --chown=node:node /app/dist ./dist
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/health" || exit 1
CMD ["node", "dist/server.js"]
