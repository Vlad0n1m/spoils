#!/usr/bin/env node
// World meta of a hex layout (docs/HEX_WORLD.md §5.4, §6.9): every tile generated once, its map hash,
// zones, gates, yard, boss points and extracts, and the worldDigest over all tile hashes. The web never
// calls generateMap: it reads packages/shared/src/map/hex/world-<layout>.json; a host sends the digest
// at boot and W refuses raids/open on a mismatch (layout_mismatch). hex-tile.test.ts compares the file
// with a fresh generation, so a generator change without a regenerated file fails CI.
//
//   pnpm shared:build                          # the script reads the built package
//   node scripts/gen-world-meta.mjs            # writes packages/shared/src/map/hex/world-s1a.json
//   node scripts/gen-world-meta.mjs --check    # exit 1 when the file is stale
//   node scripts/gen-world-meta.mjs --layout s1a --stdout
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dist = resolve(here, "../packages/shared/dist/index.js");
if (!existsSync(dist)) {
  console.error("gen-world-meta: packages/shared/dist is missing — run `pnpm shared:build` first.");
  process.exit(1);
}
const shared = await import(pathToFileURL(dist).href);
const args = process.argv.slice(2);
const li = args.indexOf("--layout");
const layoutId = li >= 0 ? args[li + 1] : shared.TILE.LAYOUT_ID;
const t0 = Date.now();
const meta = shared.worldMeta(layoutId);
// Two-space JSON with number arrays (rects) on one line: readable diffs, a smaller file.
const text = JSON.stringify(meta, null, 2).replace(/\[\s+([-\d.,\s]+?)\s+\]/g, (_, inner) => `[${inner.split(/,\s*/).join(", ")}]`) + "\n";
const out = resolve(here, `../packages/shared/src/map/hex/world-${layoutId}.json`);
if (args.includes("--stdout")) {
  process.stdout.write(text);
} else if (args.includes("--check")) {
  const cur = existsSync(out) ? readFileSync(out, "utf8") : "";
  if (cur !== text) {
    console.error(`gen-world-meta: ${out} is stale (digest ${meta.worldDigest}); run node scripts/gen-world-meta.mjs`);
    process.exit(1);
  }
  console.log(`gen-world-meta: ${layoutId} up to date (digest ${meta.worldDigest})`);
} else {
  writeFileSync(out, text);
  console.log(`gen-world-meta: ${layoutId} — ${meta.tiles.length} tiles, digest ${meta.worldDigest}, ${Date.now() - t0} ms → ${out}`);
}
