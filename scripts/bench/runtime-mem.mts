/**
 * WP-6: memory and build time of the static map runtimes a game host keeps (docs/HEX_BENCH.md §2,
 * HW §5.4: "~50 ms and ~14 MB per tile — measure"). For every tile of the layout: generateMap (the memo
 * the rooms share) + mapRuntime (collision index, walls index, 32 px walk grid, region graph, bush
 * index) — exactly what warmMap does at host boot before listen. Heap is read after a full GC, so the
 * deltas are what stays resident. Then the parts of one runtime separately, the Steppe for scale, and
 * (if the sim already accepts a hex map id) one room with its garrison on a T4 tile.
 *
 * Run from apps/game-server (its tsx and tsconfig; --expose-gc is required):
 *   cd apps/game-server && node --expose-gc --import tsx ../../scripts/bench/runtime-mem.mts [--json out.json] [--tiles 27]
 */
import { writeFileSync } from "node:fs";
import os from "node:os";
import v8 from "node:v8";
import {
  buildBushIndex,
  generateMap,
  getCollisionIndex,
  getWalkGrid,
  getWallIndex,
  installLockOverlay,
  generateTile,
  mulberry32,
  tileDefOfMapId,
  worldMetaFile,
  type MapId,
} from "../../packages/shared/dist/index.js"; // = @extract/shared of the game server (symlink, same module)
import { mapRuntime } from "../../apps/game-server/src/sim/nav.js";
import { RegionGraph } from "../../apps/game-server/src/sim/regions.js";

const gc = (globalThis as { gc?: () => void }).gc;
if (!gc) {
  console.error("runtime-mem: run with node --expose-gc");
  process.exit(2);
}
const args = process.argv.slice(2);
const arg = (name: string, def: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1]! : def;
};

interface Mem {
  heap: number;
  external: number;
  arrayBuffers: number;
  rss: number;
}
function settle(): Mem {
  for (let i = 0; i < 3; i++) gc!();
  const m = process.memoryUsage();
  return { heap: v8.getHeapStatistics().used_heap_size, external: m.external, arrayBuffers: m.arrayBuffers, rss: m.rss };
}
const MB = (b: number) => Math.round((b / 1048576) * 10) / 10;
function delta(a: Mem, b: Mem) {
  // heap + external = what this process holds for the object (typed arrays live in external/arrayBuffers).
  return { heapMb: MB(b.heap - a.heap), externalMb: MB(b.external - a.external), totalMb: MB(b.heap - a.heap + b.external - a.external), rssMb: MB(b.rss - a.rss) };
}

const meta = worldMetaFile("s1a")!;
const tiles = meta.tiles.slice(0, Number(arg("tiles", String(meta.tiles.length))));

// 1. Host boot: all tiles, generateMap + mapRuntime, in order, no GC in between (a cold process: the
//    first tiles pay the JIT) — the time a host needs before listen. Memory: after a full GC at the end.
const base = settle();
const perTile: Array<{ mapId: string; tier: number; genMs: number; runtimeMs: number }> = [];
const boot0 = performance.now();
const keep: unknown[] = [];
for (const t of tiles) {
  const g0 = performance.now();
  const map = generateMap(t.mapId as MapId);
  const g1 = performance.now();
  keep.push(mapRuntime(map));
  perTile.push({ mapId: t.mapId, tier: t.tier, genMs: Math.round(g1 - g0), runtimeMs: Math.round(performance.now() - g1) });
}
const bootMs = performance.now() - boot0;
const all = delta(base, settle());

// 2. One runtime part by part (fresh MapData objects: the WeakMap caches start empty), two tiles per tier;
//    the memory of each part after a full GC. Generation without validation here (validation builds the
//    walk grid, shown as its own part).
const partsOf = (mapId: string) => {
  const def = tileDefOfMapId(mapId)!;
  const out: Record<string, { ms: number; mb: number }> = {};
  let m0 = settle();
  const step = (name: string, f: () => unknown) => {
    const t0 = performance.now();
    const v = f();
    const ms = performance.now() - t0;
    const m1 = settle();
    out[name] = { ms: Math.round(ms * 10) / 10, mb: delta(m0, m1).totalMb };
    m0 = m1;
    return v;
  };
  const map = step("MapData (generateTile, no validation)", () => generateTile(def, { validate: "none" }).map) as ReturnType<typeof generateTile>["map"];
  step("lock + yard overlay, collision index", () => {
    installLockOverlay(map);
    return getCollisionIndex(map);
  });
  step("walls index", () => getWallIndex(map));
  const walk = step("walk grid (32 px)", () => getWalkGrid(map)) as ReturnType<typeof getWalkGrid>;
  const regions = step("region graph", () => new RegionGraph(walk));
  const bush = step("bush index", () => buildBushIndex(map.bushes, map.width, map.height));
  return { out, hold: [map, walk, regions, bush] };
};
const partIds = [1, 2, 3, 4].flatMap((tier) => tiles.filter((t) => t.tier === tier).slice(0, 2)).map((t) => t.mapId);
const partsAvg: Record<string, { ms: number; mb: number }> = {};
const memByTier: Record<string, number[]> = {};
for (const id of partIds) {
  const { out, hold } = partsOf(id);
  let sum = 0;
  for (const [k, v] of Object.entries(out)) {
    const a = (partsAvg[k] ??= { ms: 0, mb: 0 });
    a.ms += v.ms / partIds.length;
    a.mb += v.mb / partIds.length;
    sum += v.mb;
  }
  (memByTier[`T${tileDefOfMapId(id)!.tier}`] ??= []).push(Math.round(sum * 10) / 10);
  hold.length = 0;
}
for (const v of Object.values(partsAvg)) {
  v.ms = Math.round(v.ms * 10) / 10;
  v.mb = Math.round(v.mb * 10) / 10;
}

// 3. The Steppe for scale (20 × 20 blocks, the current map).
const s0 = settle();
const st0 = performance.now();
const steppe = mapRuntime(generateMap("steppe"));
const steppeMs = performance.now() - st0;
const steppeMem = delta(s0, settle());
keep.push(steppe);

// 4. One room with its garrison on a T4 tile, if the sim already takes a hex map id (WP-7 wires it up).
let room: Record<string, unknown> = { skipped: "Match on a hex map id failed" };
try {
  const { Match } = await import("../../apps/game-server/src/sim/match.js");
  const t4 = tiles.find((t) => t.tier === 4) ?? tiles[0]!;
  const m0 = settle();
  const t0 = performance.now();
  let uid = 0;
  const match = new Match({ mapId: t4.mapId as MapId, roster: [], rng: mulberry32(7), newUid: () => `u${++uid}` });
  const ms = performance.now() - t0;
  const d = delta(m0, settle());
  room = { mapId: t4.mapId, createMs: Math.round(ms), npcs: match.npcs.runtimes().length, ...d };
  keep.push(match);
} catch (err) {
  room = { skipped: `Match on a hex map id: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}` };
}

const byTier: Record<string, { n: number; genMs: number; runtimeMs: number; partsMb: number[] }> = {};
for (const p of perTile) {
  const b = (byTier[`T${p.tier}`] ??= { n: 0, genMs: 0, runtimeMs: 0, partsMb: memByTier[`T${p.tier}`] ?? [] });
  b.n++;
  b.genMs += p.genMs;
  b.runtimeMs += p.runtimeMs;
}
for (const b of Object.values(byTier)) {
  b.genMs = Math.round(b.genMs / b.n);
  b.runtimeMs = Math.round(b.runtimeMs / b.n);
}
const sorted = [...perTile].sort((a, b) => a.genMs + a.runtimeMs - (b.genMs + b.runtimeMs) || a.mapId.localeCompare(b.mapId));
const report = {
  at: new Date().toISOString(),
  node: process.version,
  cpu: os.cpus()[0]?.model,
  loadavg: os.loadavg().map((l) => Math.round(l * 10) / 10),
  tiles: tiles.length,
  boot: {
    ms: Math.round(bootMs),
    perTileMs: Math.round(bootMs / tiles.length),
    firstTileMs: perTile[0] ? perTile[0].genMs + perTile[0].runtimeMs : 0,
    p50TileMs: sorted[Math.floor(sorted.length / 2)] ? sorted[Math.floor(sorted.length / 2)]!.genMs + sorted[Math.floor(sorted.length / 2)]!.runtimeMs : 0,
    maxTileMs: sorted.length ? sorted[sorted.length - 1]!.genMs + sorted[sorted.length - 1]!.runtimeMs : 0,
  },
  memory: { ...all, perTileMb: Math.round((all.totalMb / tiles.length) * 10) / 10, baseRssMb: MB(base.rss), endRssMb: MB(settle().rss) },
  byTier,
  parts: partsAvg,
  steppe: { ms: Math.round(steppeMs), ...steppeMem },
  room,
  perTile,
};
const out = arg("json", "");
if (out) writeFileSync(out, JSON.stringify(report, null, 2));
console.log(`boot ${report.tiles} tiles: ${report.boot.ms} ms (${report.boot.perTileMs}/tile, first ${report.boot.firstTileMs}, p50 ${report.boot.p50TileMs}, max ${report.boot.maxTileMs})`);
console.log(`memory: +${all.totalMb} MB heap+external (${report.memory.perTileMb}/tile; heap ${all.heapMb}, external ${all.externalMb}); rss ${report.memory.baseRssMb} → ${report.memory.endRssMb} MB`);
for (const [t, b] of Object.entries(byTier)) console.log(`  ${t} ×${b.n}: gen ${b.genMs} ms + runtime ${b.runtimeMs} ms; parts sum ${b.partsMb.join(" / ")} MB`);
for (const [k, v] of Object.entries(partsAvg)) console.log(`  part ${k}: ${v.ms} ms, ${v.mb} MB`);
console.log(`steppe: ${report.steppe.ms} ms, ${report.steppe.totalMb} MB`);
console.log(`room: ${JSON.stringify(room)}`);
console.log(`loadavg ${report.loadavg.join(" ")}`);
