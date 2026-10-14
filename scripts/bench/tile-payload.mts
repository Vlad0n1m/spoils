/**
 * WP-6: payload of plan B and B′ (docs/HEX_BENCH.md §1.5, plan §5 HB-1). Plan B serves a tile as a file
 * (`GET /api/world/tile/<mapId>.bin` from a CDN) instead of generating it on the phone; B′ ships all 27 in
 * the client build. The format is not chosen yet; this measures the plain one: the generator's MapData
 * as JSON with the terrain bytes in base64 (everything else in MapData is already plain JSON).
 *
 * Per tile and for the world (27 files, and one file with all of them): raw, gzip (levels 6 and 9),
 * brotli (quality 5 — what a CDN does on the fly — and 11 — precompressed). KB = 1 024 bytes.
 * The tiles are generated without validation (the client path, HB-2) and checked against world-s1a.ts.
 *
 *   pnpm shared:build
 *   apps/game-server/node_modules/.bin/tsx scripts/bench/tile-payload.mts [--json scripts/bench/out/tile-payload.json]
 */
import { writeFileSync } from "node:fs";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { generateTile, mapHash, tileDefOfMapId, worldMetaFile, type MapData } from "../../packages/shared/dist/index.js";

const args = process.argv.slice(2);
const arg = (name: string, def: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1]! : def;
};

/** MapData → the plan B body: JSON, terrain as base64. */
export function tileJson(map: MapData): string {
  return JSON.stringify({ ...map, terrain: Buffer.from(map.terrain.buffer, map.terrain.byteOffset, map.terrain.byteLength).toString("base64") });
}

interface Sizes {
  raw: number;
  gzip6: number;
  gzip9: number;
  br5: number;
  br11: number;
}
function sizes(text: string): Sizes {
  const buf = Buffer.from(text, "utf8");
  const br = (q: number) => brotliCompressSync(buf, { params: { [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT, [constants.BROTLI_PARAM_QUALITY]: q, [constants.BROTLI_PARAM_SIZE_HINT]: buf.length } }).length;
  return { raw: buf.length, gzip6: gzipSync(buf, { level: 6 }).length, gzip9: gzipSync(buf, { level: 9 }).length, br5: br(5), br11: br(11) };
}
const KB = (b: number) => Math.round((b / 1024) * 10) / 10;
const kbAll = (s: Sizes) => ({ raw: KB(s.raw), gzip6: KB(s.gzip6), gzip9: KB(s.gzip9), br5: KB(s.br5), br11: KB(s.br11) });

const meta = worldMetaFile("s1a")!;
const per: Array<{ mapId: string; tier: number; terrainBytes: number; hashOk: boolean } & Sizes> = [];
const bodies: string[] = [];
for (const t of meta.tiles) {
  const map = generateTile(tileDefOfMapId(t.mapId)!, { validate: "none" }).map;
  const body = tileJson(map);
  bodies.push(body);
  per.push({ mapId: t.mapId, tier: t.tier, terrainBytes: map.terrain.byteLength, hashOk: mapHash(map) === t.hash, ...sizes(body) });
}

const keys: Array<keyof Sizes> = ["raw", "gzip6", "gzip9", "br5", "br11"];
const stat = (k: keyof Sizes) => {
  const xs = per.map((p) => p[k]).sort((a, b) => a - b);
  return { p50: KB(xs[Math.floor(xs.length / 2)]!), max: KB(xs[xs.length - 1]!), sum: KB(xs.reduce((a, b) => a + b, 0)) };
};
const perTileKb = Object.fromEntries(keys.map((k) => [k, stat(k)]));
const bundle = kbAll(sizes(`[${bodies.join(",")}]`));
const report = {
  at: new Date().toISOString(),
  node: process.version,
  format: "MapData as JSON, terrain base64",
  tiles: per.length,
  hashOk: per.every((p) => p.hashOk),
  terrainBytes: per[0]?.terrainBytes ?? 0,
  /** One tile, KB: p50 / max over the 27; `sum` = the world as 27 separate files. */
  perTileKb,
  /** The world as one file (an array of the 27 bodies), KB. */
  bundleKb: bundle,
  perTile: per.map((p) => ({ mapId: p.mapId, tier: p.tier, hashOk: p.hashOk, ...kbAll(p) })),
};
const out = arg("json", "");
if (out) writeFileSync(out, JSON.stringify(report, null, 2));
console.log(`${report.tiles} tiles, ${report.format}; hash ok: ${report.hashOk}; terrain ${report.terrainBytes} bytes per tile`);
for (const k of keys) console.log(`  ${k.padEnd(5)} tile p50 ${perTileKb[k]!.p50} KB, max ${perTileKb[k]!.max} KB; world as 27 files ${perTileKb[k]!.sum} KB; as one file ${bundle[k]} KB`);
