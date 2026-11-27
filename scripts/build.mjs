// Bundles the server (Node 22, ESM) and the browser client with esbuild and copies static files.
// Output: dist/server.js and dist/public/. The production image needs no node_modules.
import { cp, mkdir, rm } from "node:fs/promises";
import * as esbuild from "esbuild";

const watch = process.argv.includes("--watch");

await rm("dist", { recursive: true, force: true });
await mkdir("dist/public", { recursive: true });
await cp("public", "dist/public", { recursive: true });

/** @type {import('esbuild').BuildOptions} */
const server = {
  entryPoints: ["src/server/index.ts"],
  outfile: "dist/server.js",
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  minifySyntax: true,
  legalComments: "none",
  // Optional native accelerators of `ws` / `engine.io`; they are loaded inside try/catch.
  external: ["bufferutil", "utf-8-validate", "uWebSockets.js", "supports-color"],
  // CommonJS dependencies (express, ioredis) call require() for Node built-ins.
  banner: {
    js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
  },
  logLevel: "info",
};

/** @type {import('esbuild').BuildOptions} */
const client = {
  entryPoints: ["src/client/app.ts"],
  outfile: "dist/public/app.js",
  bundle: true,
  platform: "browser",
  target: ["es2020"],
  format: "iife",
  minify: true,
  sourcemap: false,
  legalComments: "none",
  logLevel: "info",
};

if (watch) {
  const [s, c] = await Promise.all([esbuild.context(server), esbuild.context(client)]);
  await Promise.all([s.watch(), c.watch()]);
  console.log("watching src/ for changes (run `npm start` in another terminal)");
} else {
  await Promise.all([esbuild.build(server), esbuild.build(client)]);
}
