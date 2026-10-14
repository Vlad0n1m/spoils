/**
 * WP-6: hex tile generation in Node (docs/HEX_BENCH.md §1). Every tile of the layout, fresh each time
 * (generateTile, not the generateMap memo), per validate mode; wall time and CPU time of the process
 * (on a busy machine CPU time is the robust number). Plus cold samples: the first tile of a fresh
 * process (JIT not warmed), which is what a phone pays on its first crossing.
 *
 *   apps/game-server/node_modules/.bin/tsx scripts/bench/tile-gen-node.mts [--rounds 3] [--cold 6]
 *       [--validate none,basic,full] [--json out.json]
 */
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import {
  layoutMapIds,
  roundSummary,
  summarize,
  timeTile,
  type GenValidate,
  type Summary,
} from "../../apps/web/src/lib/dev/hex-bench.ts";

const args = process.argv.slice(2);
const arg = (name: string, def: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1]! : def;
};

/**
 * CPU time of the main thread when Node has process.threadCpuUsage (≥ 23.9), else of the process (which
 * also counts V8's background compiler and GC threads, so it can exceed wall time).
 */
const threadCpu = (process as unknown as { threadCpuUsage?: () => NodeJS.CpuUsage }).threadCpuUsage;
const CPU_CLOCK = threadCpu ? "main thread" : "process";
const cpuNow = () => {
  const c = threadCpu ? threadCpu.call(process) : process.cpuUsage();
  return (c.user + c.system) / 1e3;
};

if (args.includes("--cold-child")) {
  // One fresh process, one tile: the cold path.
  const mapId = arg("map", "hex/s1a/1/0");
  const validate = arg("validate", "basic") as GenValidate;
  const w0 = performance.now();
  const c0 = cpuNow();
  const { sample } = timeTile(mapId, validate);
  process.stdout.write(JSON.stringify({ mapId, wallMs: performance.now() - w0, cpuMs: cpuNow() - c0, sample }));
  process.exit(0);
}

const rounds = Number(arg("rounds", "3"));
const coldN = Number(arg("cold", "6"));
const modes = arg("validate", "none,basic").split(",") as GenValidate[];
const ids = layoutMapIds();

interface ModeResult {
  validate: GenValidate;
  wall: Summary;
  cpu: Summary;
  gen: Summary;
  hash: Summary;
  finish: Summary;
  byTier: Record<string, { wall: Summary; cpu: Summary }>;
  slowest: Array<{ mapId: string; wallMs: number; cpuMs: number }>;
  hashOk: boolean;
}

const results: ModeResult[] = [];
// Warm-up: one tile of each mode before any sample.
for (const v of modes) timeTile(ids[0]!, v);
for (const validate of modes) {
  const wall: number[] = [];
  const cpu: number[] = [];
  const gen: number[] = [];
  const hash: number[] = [];
  const finish: number[] = [];
  const tierWall = new Map<number, number[]>();
  const tierCpu = new Map<number, number[]>();
  const per: Array<{ mapId: string; wallMs: number; cpuMs: number }> = [];
  let hashOk = true;
  for (let r = 0; r < rounds; r++) {
    for (const mapId of ids) {
      const w0 = performance.now();
      const c0 = cpuNow();
      const { sample } = timeTile(mapId, validate);
      const w = performance.now() - w0;
      const c = cpuNow() - c0;
      wall.push(w);
      cpu.push(c);
      gen.push(sample.genMs);
      hash.push(sample.hashMs);
      finish.push(sample.finishMs);
      hashOk &&= sample.hashOk;
      (tierWall.get(sample.tier) ?? tierWall.set(sample.tier, []).get(sample.tier)!).push(w);
      (tierCpu.get(sample.tier) ?? tierCpu.set(sample.tier, []).get(sample.tier)!).push(c);
      per.push({ mapId, wallMs: Math.round(w), cpuMs: Math.round(c) });
    }
  }
  const byTier: ModeResult["byTier"] = {};
  for (const [t, xs] of [...tierWall].sort((a, b) => a[0] - b[0])) {
    byTier[`T${t}`] = { wall: roundSummary(summarize(xs)), cpu: roundSummary(summarize(tierCpu.get(t)!)) };
  }
  results.push({
    validate,
    wall: roundSummary(summarize(wall)),
    cpu: roundSummary(summarize(cpu)),
    gen: roundSummary(summarize(gen)),
    hash: roundSummary(summarize(hash)),
    finish: roundSummary(summarize(finish)),
    byTier,
    slowest: per.sort((a, b) => b.cpuMs - a.cpuMs || a.mapId.localeCompare(b.mapId)).slice(0, 3),
    hashOk,
  });
}

// Cold: a fresh process per sample, different tiles.
const cold: Array<{ mapId: string; validate: string; wallMs: number; cpuMs: number }> = [];
const self = fileURLToPath(import.meta.url);
for (let i = 0; i < coldN; i++) {
  const mapId = ids[(i * 5) % ids.length]!;
  for (const validate of modes) {
    const out = spawnSync(process.execPath, [...process.execArgv, self, "--cold-child", "--map", mapId, "--validate", validate], { encoding: "utf8" });
    if (out.status !== 0) throw new Error(`cold child failed: ${out.stderr}`);
    const j = JSON.parse(out.stdout);
    cold.push({ mapId, validate, wallMs: Math.round(j.wallMs), cpuMs: Math.round(j.cpuMs) });
  }
}
const coldBy: Record<string, { wall: Summary; cpu: Summary }> = {};
for (const v of modes) {
  const xs = cold.filter((c) => c.validate === v);
  coldBy[v] = { wall: roundSummary(summarize(xs.map((c) => c.wallMs))), cpu: roundSummary(summarize(xs.map((c) => c.cpuMs))) };
}

const report = {
  at: new Date().toISOString(),
  node: process.version,
  cpu: os.cpus()[0]?.model,
  cores: os.cpus().length,
  loadavg: os.loadavg().map((l) => Math.round(l * 10) / 10),
  cpuClock: CPU_CLOCK,
  tiles: ids.length,
  rounds,
  warm: results,
  cold: coldBy,
  coldSamples: cold,
};
const jsonOut = arg("json", "");
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(report, null, 2));
for (const r of results) {
  console.log(
    `${r.validate.padEnd(5)} wall p50 ${r.wall.p50} p95 ${r.wall.p95} max ${r.wall.max} | cpu p50 ${r.cpu.p50} p95 ${r.cpu.p95} max ${r.cpu.max}` +
      ` | gen p95 ${r.gen.p95} hash p95 ${r.hash.p95} finish p95 ${r.finish.p95} | hashOk ${r.hashOk}`,
  );
  for (const [t, s] of Object.entries(r.byTier)) console.log(`   ${t} cpu p50 ${s.cpu.p50} p95 ${s.cpu.p95} max ${s.cpu.max}`);
}
for (const [v, s] of Object.entries(coldBy)) console.log(`cold ${v.padEnd(5)} wall p50 ${s.wall.p50} max ${s.wall.max} | cpu p50 ${s.cpu.p50} max ${s.cpu.max}`);
console.log(`loadavg ${report.loadavg.join(" ")}; cpu = ${CPU_CLOCK} time`);
