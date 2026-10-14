/**
 * WP-6: memory and build time of the static map runtimes a game host keeps (docs/HEX_BENCH.md §2,
 * HW §5.4: "~50 ms and ~14 MB per tile — measure"). For every tile of the layout: generateMap (the memo
 * the rooms share) + mapRuntime (collision index, walls index, 32 px walk grid, region graph, bush
 * index) — exactly what warmMap does at host boot before listen. Heap is read after a full GC, so the
 * deltas are what stays resident. Then the parts of one runtime separately, the Steppe for scale, and
 * (if the sim already accepts a hex map id) one room with its garrison on a T4 tile.
 *
 * Boot time is taken two ways, both in main-thread CPU time (process.threadCpuUsage: what blocks
 * `listen`; neighbours on a shared machine inflate it far less than wall time) and in wall time:
 *   - in this process, together with the memory (one sample);
 *   - in `--boot-runs N` fresh processes (default 5), each only building the 27 tiles. Before each one the
 *     script waits for the 1-minute load average to drop below `--quiet` (default 8 of 12 cores, at most
 *     10 min, then goes on and records it). The report gives p50 / min / max over the runs.
 *
 * Run from apps/game-server (its tsx and tsconfig; --expose-gc is required):
 *   cd apps/game-server && node --expose-gc --import tsx ../../scripts/bench/runtime-mem.mts [--json out.json] [--tiles 27] [--boot-runs 5] [--quiet 8]
 */
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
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

/** Main-thread CPU time, ms (process.threadCpuUsage, Node ≥ 23.9; else the whole process). */
const threadCpu = (process as unknown as { threadCpuUsage?: () => NodeJS.CpuUsage }).threadCpuUsage;
const CPU_CLOCK = threadCpu ? "main thread" : "process";
const cpuNow = () => {
  const c = threadCpu ? threadCpu.call(process) : process.cpuUsage();
  return (c.user + c.system) / 1e3;
};
const load1 = () => Math.round(os.loadavg()[0]! * 10) / 10;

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

interface TileBoot {
  mapId: string;
  tier: number;
  genMs: number;
  runtimeMs: number;
  genCpuMs: number;
  runtimeCpuMs: number;
}
/**
 * Host boot: all tiles, generateMap + mapRuntime, in order, no GC in between (a cold process: the first
 * tiles pay the JIT) — the time a host needs before listen.
 */
function boot(keep: unknown[]): { wallMs: number; cpuMs: number; perTile: TileBoot[] } {
  const perTile: TileBoot[] = [];
  const w0 = performance.now();
  const c0 = cpuNow();
  for (const t of tiles) {
    const g0 = performance.now();
    const gc0 = cpuNow();
    const map = generateMap(t.mapId as MapId);
    const g1 = performance.now();
    const gc1 = cpuNow();
    keep.push(mapRuntime(map));
    perTile.push({ mapId: t.mapId, tier: t.tier, genMs: Math.round(g1 - g0), runtimeMs: Math.round(performance.now() - g1), genCpuMs: Math.round(gc1 - gc0), runtimeCpuMs: Math.round(cpuNow() - gc1) });
  }
  return { wallMs: Math.round(performance.now() - w0), cpuMs: Math.round(cpuNow() - c0), perTile };
}

if (args.includes("--boot-child")) {
  // One fresh process: only the boot, its numbers on stdout.
  const l0 = load1();
  const b = boot([]);
  process.stdout.write(JSON.stringify({ wallMs: b.wallMs, cpuMs: b.cpuMs, firstTile: b.perTile[0], load1: l0, loadAfter: load1() }));
  process.exit(0);
}

// 0. Boot in fresh processes, each after the machine calmed down.
const QUIET = Number(arg("quiet", "8"));
async function waitQuiet(): Promise<number> {
  const t0 = Date.now();
  while (os.loadavg()[0]! >= QUIET && Date.now() - t0 < 10 * 60_000) await new Promise((r) => setTimeout(r, 10_000));
  return load1();
}
const bootRuns: Array<{ wallMs: number; cpuMs: number; firstTile: TileBoot; load1: number; loadAfter: number }> = [];
const self = fileURLToPath(import.meta.url);
for (let i = 0; i < Number(arg("boot-runs", "5")); i++) {
  await waitQuiet();
  const out = spawnSync(process.execPath, [...process.execArgv, self, "--boot-child", "--tiles", String(tiles.length)], { encoding: "utf8" });
  if (out.status !== 0) throw new Error(`boot child failed: ${out.stderr}`);
  bootRuns.push(JSON.parse(out.stdout));
  const r = bootRuns[bootRuns.length - 1]!;
  console.log(`boot run ${i + 1}: cpu ${r.cpuMs} ms, wall ${r.wallMs} ms (load ${r.load1} → ${r.loadAfter})`);
}
const spread = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? { n: s.length, p50: s[Math.floor((s.length - 1) / 2)]!, min: s[0]!, max: s[s.length - 1]! } : null;
};

// 1. The boot in this process, then the memory after a full GC at the end.
await waitQuiet();
const base = settle();
const keep: unknown[] = [];
const bootLoad = load1();
const here = boot(keep);
const perTile = here.perTile;
const bootMs = here.wallMs;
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

const byTier: Record<string, { n: number; genMs: number; runtimeMs: number; genCpuMs: number; runtimeCpuMs: number; partsMb: number[] }> = {};
for (const p of perTile) {
  const b = (byTier[`T${p.tier}`] ??= { n: 0, genMs: 0, runtimeMs: 0, genCpuMs: 0, runtimeCpuMs: 0, partsMb: memByTier[`T${p.tier}`] ?? [] });
  b.n++;
  b.genMs += p.genMs;
  b.runtimeMs += p.runtimeMs;
  b.genCpuMs += p.genCpuMs;
  b.runtimeCpuMs += p.runtimeCpuMs;
}
for (const b of Object.values(byTier)) {
  b.genMs = Math.round(b.genMs / b.n);
  b.runtimeMs = Math.round(b.runtimeMs / b.n);
  b.genCpuMs = Math.round(b.genCpuMs / b.n);
  b.runtimeCpuMs = Math.round(b.runtimeCpuMs / b.n);
}
const tileStats = (f: (p: TileBoot) => number) => {
  const xs = perTile.map(f).sort((a, b) => a - b);
  return { first: perTile[0] ? f(perTile[0]) : 0, p50: xs[Math.floor(xs.length / 2)] ?? 0, max: xs[xs.length - 1] ?? 0 };
};
const wallT = tileStats((p) => p.genMs + p.runtimeMs);
const cpuT = tileStats((p) => p.genCpuMs + p.runtimeCpuMs);
const runsCpu = spread(bootRuns.map((r) => r.cpuMs));
const runsWall = spread(bootRuns.map((r) => r.wallMs));
const report = {
  at: new Date().toISOString(),
  node: process.version,
  cpu: os.cpus()[0]?.model,
  cpuClock: CPU_CLOCK,
  loadavg: os.loadavg().map((l) => Math.round(l * 10) / 10),
  tiles: tiles.length,
  boot: {
    load1: bootLoad,
    ms: Math.round(bootMs),
    perTileMs: Math.round(bootMs / tiles.length),
    firstTileMs: wallT.first,
    p50TileMs: wallT.p50,
    maxTileMs: wallT.max,
    cpuMs: here.cpuMs,
    perTileCpuMs: Math.round(here.cpuMs / tiles.length),
    firstTileCpuMs: cpuT.first,
    p50TileCpuMs: cpuT.p50,
    maxTileCpuMs: cpuT.max,
  },
  /** Fresh processes, boot only: main-thread CPU and wall, ms, over the runs. */
  bootRuns: {
    quiet: QUIET,
    cpuMs: runsCpu,
    wallMs: runsWall,
    perTileCpuMs: runsCpu ? { p50: Math.round(runsCpu.p50 / tiles.length), min: Math.round(runsCpu.min / tiles.length), max: Math.round(runsCpu.max / tiles.length) } : null,
    perTileWallMs: runsWall ? { p50: Math.round(runsWall.p50 / tiles.length), min: Math.round(runsWall.min / tiles.length), max: Math.round(runsWall.max / tiles.length) } : null,
    runs: bootRuns,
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
console.log(`boot ${report.tiles} tiles here: cpu ${report.boot.cpuMs} ms (${report.boot.perTileCpuMs}/tile, first ${report.boot.firstTileCpuMs}, p50 ${report.boot.p50TileCpuMs}, max ${report.boot.maxTileCpuMs}); wall ${report.boot.ms} ms (${report.boot.perTileMs}/tile) at load ${bootLoad}`);
if (runsCpu && runsWall) console.log(`boot in ${runsCpu.n} fresh processes: cpu p50 ${runsCpu.p50} (${runsCpu.min}–${runsCpu.max}) ms, wall p50 ${runsWall.p50} (${runsWall.min}–${runsWall.max}) ms`);
console.log(`memory: +${all.totalMb} MB heap+external (${report.memory.perTileMb}/tile; heap ${all.heapMb}, external ${all.externalMb}); rss ${report.memory.baseRssMb} → ${report.memory.endRssMb} MB`);
for (const [t, b] of Object.entries(byTier)) console.log(`  ${t} ×${b.n}: cpu gen ${b.genCpuMs} + runtime ${b.runtimeCpuMs} ms (wall ${b.genMs} + ${b.runtimeMs}); parts sum ${b.partsMb.join(" / ")} MB`);
for (const [k, v] of Object.entries(partsAvg)) console.log(`  part ${k}: ${v.ms} ms, ${v.mb} MB`);
console.log(`steppe: ${report.steppe.ms} ms, ${report.steppe.totalMb} MB`);
console.log(`room: ${JSON.stringify(room)}`);
console.log(`loadavg ${report.loadavg.join(" ")}`);
