#!/usr/bin/env node
// WP-6 bench bundles (docs/HEX_BENCH.md): the phone tile bench, its worker and the hop prototype, built
// with the esbuild that tsx already ships (no new dependency). Output: scripts/bench/dist/ (git-ignored).
// Needs `pnpm shared:build` first (@extract/shared resolves to its dist, as in the web build).
//
//   node scripts/bench/build.mjs            # minified, NODE_ENV=production (like the shipped client)
//   node scripts/bench/build.mjs --dev      # readable bundles
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");

/** esbuild from tsx's dependency tree (apps/game-server has tsx as a devDependency). */
export function loadEsbuild() {
  const req = createRequire(resolve(root, "apps/game-server/package.json"));
  const tsxPkg = req.resolve("tsx/package.json");
  return createRequire(tsxPkg)("esbuild");
}

export const BENCH_DIST = resolve(here, "dist");

export async function buildBench({ dev = false } = {}) {
  if (!existsSync(resolve(root, "packages/shared/dist/index.js"))) {
    throw new Error("packages/shared/dist is missing — run `pnpm shared:build` first");
  }
  const esbuild = loadEsbuild();
  const common = {
    bundle: true,
    format: "iife",
    platform: "browser",
    // Old Android WebViews in a TWA and iOS 15 Safari in the iDos iframe: nothing newer than ES2020.
    target: ["es2020", "safari15", "chrome90"],
    minify: !dev,
    sourcemap: dev ? "inline" : false,
    define: { "process.env.NODE_ENV": JSON.stringify(dev ? "development" : "production") },
    logLevel: "warning",
    legalComments: "none",
  };
  const entries = [
    { in: resolve(here, "tile-gen-entry.ts"), out: "tile-gen.js" },
    { in: resolve(root, "apps/web/src/lib/dev/hex-bench-worker.ts"), out: "hex-bench-worker.js" },
    { in: resolve(here, "hop-proto/entry.ts"), out: "hop-proto.js" },
  ];
  const sizes = {};
  for (const e of entries) {
    const r = await esbuild.build({ ...common, entryPoints: [e.in], outfile: resolve(BENCH_DIST, e.out), metafile: true });
    sizes[e.out] = Object.values(r.metafile.outputs)[0].bytes;
  }
  return sizes;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const sizes = await buildBench({ dev: process.argv.includes("--dev") });
  for (const [f, b] of Object.entries(sizes)) console.log(`${f.padEnd(22)} ${(b / 1024).toFixed(0)} KB`);
}
