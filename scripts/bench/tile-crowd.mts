/**
 * WP-6: crowding of a hex tile (HW §2.2: the hexagon is 65 % of the square, the per-tile numbers — seats,
 * garrison, containers — are not cut, so the density per area is ×1.54 of the 16-block square;
 * docs/HEX_BENCH.md §4). Three questions, each against the Steppe of today (20 × 20 blocks, 24 seats,
 * NPC.MAX_PER_RAID) as the reference:
 *
 *  1. static density — playable and walkable area, seats, garrison and containers per area; what one
 *     1600 × 900 view (the client's VIEW_W × VIEW_H at any screen size) holds over walkable view centres:
 *     containers and NPCs at their posts;
 *  2. server — Match.step of one room with the tier's largest seat count (tileSeatCap, event tile) and its
 *     garrison, 20 Hz in simulated time: "tour" (every human stands in view of a different NPC post and is
 *     moved on every `hopMs`, HP topped up — the whole tile fighting at once, the worst case; 10 min) and
 *     "scripted" (econ/human.ts agents with the mixed strategies, HP topped up; 3 min before extraction opens ×
 *     3 seeds, so every seat stays on the tile). Wall and main-thread CPU time per step (CPU is what a busy
 *     machine does not inflate);
 *  3. what a client draws — per living human and sampled tick: the players and NPCs it receives (its row of
 *     the server vision matrix, as the room sends them) inside its view, and the containers there.
 *
 * Not modelled: the event's extra NPCs (eventReserve, WP-10) and gate traffic (WP-8); humans are placed on
 * the tile's lobby spawns / gate arrival points by hand (hex spawn assignment is WP-7's). The Colyseus
 * encode of the views is not in Match.step (PERF_BUDGET.ENCODE_ALL_VIEWS_MS is a separate budget).
 *
 * Run from apps/game-server (its tsx and tsconfig; --expose-gc for a clean heap between runs):
 *   cd apps/game-server && node --expose-gc --import tsx ../../scripts/bench/tile-crowd.mts [--minutes 10]
 *       [--scripted-minutes 3] [--seeds 3] [--drives tour,scripted] [--json ../../scripts/bench/out/tile-crowd.json]
 */
import { writeFileSync } from "node:fs";
import os from "node:os";
import {
  NPC,
  PERF_BUDGET,
  SERVER_TICK_MS,
  WORLD,
  generateMap,
  getWalkGrid,
  mulberry32,
  tileDefOfMapId,
  tileSeatCap,
  type MapData,
  type MapId,
  type TileTier,
} from "../../packages/shared/dist/index.js"; // = @extract/shared of the game server (symlink, same module)
import { HumanAgent, STRATEGIES } from "../../apps/game-server/src/sim/econ/human.js";
import { Match } from "../../apps/game-server/src/sim/match.js";
import { maxNpcFill } from "../../apps/game-server/src/sim/perf.bench.js";
import type { MatchEvent, PlayerRuntime } from "../../apps/game-server/src/sim/types.js";
import { percentile, roundSummary, summarize, type Summary } from "../../apps/web/src/lib/dev/hex-bench.ts";

const args = process.argv.slice(2);
const arg = (name: string, def: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1]! : def;
};
const gc = (globalThis as { gc?: () => void }).gc;

/** The client's world view (renderer.ts VIEW_W × VIEW_H: the zoom keeps this area on every screen). */
const VIEW_W = 1600;
const VIEW_H = 900;
const SEED = 2026;

const threadCpu = (process as unknown as { threadCpuUsage?: () => NodeJS.CpuUsage }).threadCpuUsage;
const cpuNow = () => {
  const c = threadCpu ? threadCpu.call(process) : process.cpuUsage();
  return (c.user + c.system) / 1e3;
};

/** One tile per tier from the hop walk (the same tiles as the hop bench), and the Steppe. */
const SUBJECTS: Array<{ mapId: string; tier: TileTier | 0 }> = [
  { mapId: "steppe", tier: 0 },
  { mapId: "hex/s1a/1/0", tier: 1 },
  { mapId: "hex/s1a/2/0", tier: 2 },
  { mapId: "hex/s1a/3/-1", tier: 3 },
  { mapId: "hex/s1a/3/-2", tier: 4 },
];

function seatsOf(tier: TileTier | 0): number {
  return tier === 0 ? WORLD.CAPACITY : tileSeatCap(tier, true);
}

const inView = (cx: number, cy: number, x: number, y: number) => Math.abs(x - cx) <= VIEW_W / 2 && Math.abs(y - cy) <= VIEW_H / 2;

// ------------------------------------------------------------------ 1. static density

interface Density {
  mapId: string;
  tier: number;
  seats: number;
  npcs: number;
  containers: number;
  /** Square side, the playable area (hexagon or the Steppe inside its border) and the walkable part of it (walk grid). */
  sizePx: number;
  playableMpx2: number;
  walkableMpx2: number;
  /** Per 100 Mpx² (≈ 95 blocks of 1024²) of playable area. */
  per100: { seats: number; npcs: number; containers: number };
  /** Expected other humans in one view if they were spread evenly over the walkable area. */
  humansPerViewUniform: number;
  /** Over walkable view centres on a 256 px grid: containers / NPCs (start positions) in the view. */
  containersInView: Summary;
  npcsInView: Summary;
  viewSamples: number;
}

function density(map: MapData, tier: TileTier | 0, m: Match): Density {
  const walk = getWalkGrid(map);
  let open = 0;
  for (let i = 0; i < walk.blocked.length; i++) if (!walk.blocked[i]) open++;
  const walkable = open * walk.cell * walk.cell;
  // Playable: the hexagon inscribed in the square (HW §2.2, 65 %) or the Steppe inside its border.
  const playable = map.shape ? 1.5 * Math.sqrt(3) * map.shape.r * map.shape.r : (map.width - 2 * WORLD.BORDER) * (map.height - 2 * WORLD.BORDER);
  const seats = seatsOf(tier);
  const npcs = m.npcs.runtimes().map((r) => ({ x: r.pub.x, y: r.pub.y }));
  const cIn: number[] = [];
  const nIn: number[] = [];
  const step = 256;
  for (let y = step / 2; y < map.height; y += step) {
    for (let x = step / 2; x < map.width; x += step) {
      const col = Math.floor(x / walk.cell);
      const row = Math.floor(y / walk.cell);
      if (walk.blocked[row * walk.cols + col]) continue;
      let c = 0;
      for (const k of map.containers) if (inView(x, y, k.x, k.y)) c++;
      let n = 0;
      for (const p of npcs) if (inView(x, y, p.x, p.y)) n++;
      cIn.push(c);
      nIn.push(n);
    }
  }
  const per = (v: number) => Math.round((v / playable) * 1e8 * 10) / 10;
  return {
    mapId: map.id,
    tier,
    seats,
    npcs: npcs.length,
    containers: map.containers.length,
    sizePx: map.width,
    playableMpx2: Math.round(playable / 1e6),
    walkableMpx2: Math.round(walkable / 1e6),
    per100: { seats: per(seats), npcs: per(npcs.length), containers: per(map.containers.length) },
    humansPerViewUniform: Math.round(((seats - 1) * VIEW_W * VIEW_H) / walkable * 100) / 100,
    containersInView: roundSummary(summarize(cIn)),
    npcsInView: roundSummary(summarize(nIn)),
    viewSamples: cIn.length,
  };
}

// ------------------------------------------------------------------ 2–3. one room under load

type Drive = "tour" | "scripted";

interface CrowdRun {
  mapId: string;
  tier: number;
  drive: Drive;
  humans: number;
  npcs: number;
  minutes: number;
  /** One room per seed, samples pooled. */
  seeds: number[];
  ticks: number;
  /** Match.step after 20 warm-up ticks: wall and main-thread CPU, ms. */
  stepWall: Summary & { p99: number };
  stepCpu: Summary & { p99: number };
  npcBrainShare: number;
  awakeAvg: number;
  awakeMax: number;
  humansOnMapAvg: number;
  npcDeaths: number;
  humanDowns: number;
  shots: number;
  /** Per living human and sampled tick: players / NPCs it receives inside its view, and containers there. */
  drawnPlayers: Summary & { p99: number };
  drawnNpcs: Summary & { p99: number };
  drawnTotal: Summary & { p99: number };
  containersInView: Summary;
  errors: string[];
}

function sum99(xs: number[]): Summary & { p99: number } {
  const s = [...xs].sort((a, b) => a - b);
  const r = roundSummary(summarize(s));
  return { ...r, p99: Math.round(percentile(s, 99) * 100) / 100, mean: Math.round(r.mean * 100) / 100 };
}

/** Lobby spawns first (T1 lobby seats), then the gate arrival points, round-robin over the gates. */
function entryPoints(map: MapData, n: number): Array<{ x: number; y: number }> {
  const out: Array<{ x: number; y: number }> = [];
  for (const s of map.spawns) if (out.length < Math.min(n, map.shape ? 24 : n)) out.push({ x: s.x, y: s.y });
  const gates = map.gates ?? [];
  for (let k = 0; out.length < n && gates.length > 0 && k < 64; k++) {
    for (const g of gates) {
      const a = g.arrivals[k % g.arrivals.length];
      if (a && out.length < n) out.push({ x: a.x, y: a.y });
    }
  }
  return out;
}

interface Acc {
  wall: number[];
  cpu: number[];
  drawnP: number[];
  drawnN: number[];
  drawnT: number[];
  contIn: number[];
  errors: string[];
  ticks: number;
  stepTotal: number;
  npcTotal: number;
  awakeSum: number;
  awakeMax: number;
  onMapSum: number;
  npcDeaths: number;
  humanDowns: number;
  shots: number;
  npcs: number;
}

/**
 * One room per seed (match rng, loot, NPC roll on the Steppe, agents), the samples pooled. Scripted runs
 * stop before extraction opens (MATCH.EXTRACT_OPEN_AT_MS, 3 min): the econ agents were written for raids
 * and most of them leave through an extract then (on T2 half the seats queued at the single extract) —
 * a full tile is what is measured here, so several short seeds instead of one long run.
 */
function runRoom(mapId: string, tier: TileTier | 0, drive: Drive, minutes: number, seeds: readonly number[]): { run: CrowdRun; m: Match } {
  const acc: Acc = { wall: [], cpu: [], drawnP: [], drawnN: [], drawnT: [], contIn: [], errors: [], ticks: 0, stepTotal: 0, npcTotal: 0, awakeSum: 0, awakeMax: 0, onMapSum: 0, npcDeaths: 0, humanDowns: 0, shots: 0, npcs: 0 };
  let m: Match | null = null;
  for (const seed of seeds) {
    gc?.();
    m = oneRoom(mapId, tier, drive, minutes, seed, acc);
  }
  const r2 = (v: number) => Math.round(v * 100) / 100;
  const humans = seatsOf(tier);
  return {
    m: m!,
    run: {
      mapId,
      tier,
      drive,
      humans,
      npcs: Math.round(acc.npcs / Math.max(1, seeds.length)),
      minutes,
      seeds: [...seeds],
      ticks: acc.ticks,
      stepWall: sum99(acc.wall),
      stepCpu: sum99(acc.cpu),
      npcBrainShare: r2(acc.stepTotal > 0 ? acc.npcTotal / acc.stepTotal : 0),
      awakeAvg: r2(acc.awakeSum / Math.max(1, acc.ticks)),
      awakeMax: acc.awakeMax,
      humansOnMapAvg: r2(acc.onMapSum / Math.max(1, acc.ticks)),
      npcDeaths: acc.npcDeaths,
      humanDowns: acc.humanDowns,
      shots: acc.shots,
      drawnPlayers: sum99(acc.drawnP),
      drawnNpcs: sum99(acc.drawnN),
      drawnTotal: sum99(acc.drawnT),
      containersInView: roundSummary(summarize(acc.contIn)),
      errors: acc.errors,
    },
  };
}

function oneRoom(mapId: string, tier: TileTier | 0, drive: Drive, minutes: number, seed: number, acc: Acc): Match {
  const humans = seatsOf(tier);
  let uid = 0;
  const m = new Match({
    roster: Array.from({ length: humans }, (_, i) => ({ userId: `crowd-${i}`, nickname: `Crowd${i}` })),
    rng: mulberry32(seed),
    mapSeed: seed,
    mapId: mapId as MapId,
    newUid: () => `c${++uid}`,
    now: () => 1_700_000_000_000,
    npcSpawns: tier === 0 ? maxNpcFill(seed) : undefined,
  });
  const people = m.allRuntimes().filter((r) => !r.isNpc);
  const npcs = m.npcs.runtimes();
  if (m.map.shape) {
    // Hex rooms: WP-7 assigns spawns; here the humans stand where they would enter (lobby spawns, gates).
    const pts = entryPoints(m.map, people.length);
    people.forEach((rt, i) => {
      const p = pts[i % pts.length]!;
      rt.pub.x = rt.prevX = p.x + ((i * 37) % 5) * 12;
      rt.pub.y = rt.prevY = p.y;
    });
  }
  let npcMs = 0;
  for (const b of m.npcs.brains) {
    const orig = b.update.bind(b);
    b.update = (dt: number) => {
      const t0 = performance.now();
      orig(dt);
      npcMs += performance.now() - t0;
    };
  }
  const agents = drive === "scripted"
    ? people.map((rt, i) => new HumanAgent(m, rt, { strategy: STRATEGIES[i % STRATEGIES.length]!, rng: mulberry32((seed ^ (0x51ed + i * 7919)) >>> 0) }))
    : [];
  // Tour stops (perf.bench.ts): every NPC post, 450 px off toward the map centre — in view, out of the post.
  const stops = m.npcs.squads.map((sq) => {
    const a = sq.post ?? sq.members[0]!.pub;
    const cx = m.map.width / 2 - a.x, cy = m.map.height / 2 - a.y;
    const d = Math.hypot(cx, cy) || 1;
    return { x: a.x + (cx / d) * 450, y: a.y + (cy / d) * 450 };
  });
  const hopMs = 45_000;
  const hop = (rt: PlayerRuntime, k: number) => {
    if (stops.length === 0 || !rt.pub.alive) return;
    const s = stops[k % stops.length]!;
    rt.pub.x = rt.prevX = s.x;
    rt.pub.y = rt.prevY = s.y;
    rt.pub.aim = Math.atan2(m.map.height / 2 - s.y, m.map.width / 2 - s.x) + Math.PI;
  };

  const ticks = Math.round((minutes * 60_000) / SERVER_TICK_MS);
  const { wall, cpu, drawnP, drawnN, drawnT, contIn, errors } = acc;
  acc.npcs += npcs.length;
  const byIndex = new Map<number, PlayerRuntime>();
  for (const rt of m.allRuntimes()) byIndex.set(rt.rosterIndex, rt);
  for (let i = 0; i < ticks && !m.ended; i++) {
    if (drive === "tour" && i % Math.round(hopMs / SERVER_TICK_MS) === 0) {
      const k = Math.floor((i * SERVER_TICK_MS) / hopMs);
      people.forEach((rt, h) => hop(rt, k + h * Math.max(1, Math.floor(stops.length / Math.max(1, humans)))));
    }
    for (const h of people) if (h.pub.alive && h.pub.hp < 100) h.pub.hp = 100;
    for (const a of agents) a.update(SERVER_TICK_MS);
    const n0 = npcMs;
    const c0 = cpuNow();
    const t0 = performance.now();
    try {
      m.step(SERVER_TICK_MS);
    } catch (e) {
      errors.push(e instanceof Error ? `${e.name}: ${e.message}`.slice(0, 300) : String(e));
      break;
    }
    const dt = performance.now() - t0;
    const dc = cpuNow() - c0;
    acc.ticks++;
    if (i >= 20) {
      wall.push(dt);
      cpu.push(dc);
      acc.stepTotal += dt;
      acc.npcTotal += npcMs - n0;
    }
    for (const e of m.drainEvents() as MatchEvent[]) {
      if (e.type === "shot") acc.shots++;
      if (e.type === "kill") {
        const v = m.allRuntimes().find((r) => r.id === e.msg.victimId);
        if (v?.isNpc) acc.npcDeaths++;
        else acc.humanDowns++;
      }
    }
    m.vision.drainChanges();
    let awake = 0;
    for (const b of m.npcs.brains) if (b.rt.pub.alive && !b.rt.dormant) awake++;
    acc.awakeSum += awake;
    acc.awakeMax = Math.max(acc.awakeMax, awake);
    let onMap = 0;
    for (const h of people) if (h.pub.alive && !h.exitReport) onMap++;
    acc.onMapSum += onMap;
    if (i >= 20 && i % 10 === 0) {
      for (const h of people) {
        if (!h.pub.alive || h.exitReport) continue;
        let p = 0;
        let n = 0;
        for (const j of m.vision.row(h.rosterIndex)) {
          const t = byIndex.get(j);
          if (!t || !t.pub.alive || !inView(h.pub.x, h.pub.y, t.pub.x, t.pub.y)) continue;
          if (t.isNpc) n++;
          else p++;
        }
        drawnP.push(p);
        drawnN.push(n);
        drawnT.push(p + n);
        let c = 0;
        for (const k of m.map.containers) if (inView(h.pub.x, h.pub.y, k.x, k.y)) c++;
        contIn.push(c);
      }
    }
  }
  return m;
}

// ------------------------------------------------------------------ main

const minutes = Number(arg("minutes", "10"));
/** Scripted: minutes per room (before extraction opens) and how many seeds. */
const scriptedMinutes = Number(arg("scripted-minutes", "3"));
const scriptedSeeds = Array.from({ length: Number(arg("seeds", "3")) }, (_, i) => SEED + i);
const drives = arg("drives", "tour,scripted").split(",") as Drive[];
const subjects = SUBJECTS.filter((s) => arg("only", "") === "" || arg("only", "").split(",").includes(s.mapId));
const load0 = os.loadavg().map((l) => Math.round(l * 10) / 10);
const densities: Density[] = [];
const runs: CrowdRun[] = [];
for (const s of subjects) {
  // Warm the map memo and the runtime caches first (a room on a warm map, as on a host after warmMap).
  generateMap(s.mapId as MapId);
  const probe = runRoom(s.mapId, s.tier, "tour", 0, [SEED]);
  densities.push(density(probe.m.map, s.tier, probe.m));
  const d = densities[densities.length - 1]!;
  console.log(`${s.mapId}: seats ${d.seats}, NPC ${d.npcs}, containers ${d.containers}; playable ${d.playableMpx2} Mpx² (walkable ${d.walkableMpx2}); per 100 Mpx²: seats ${d.per100.seats}, NPC ${d.per100.npcs}, containers ${d.per100.containers}; in a view: containers p50 ${d.containersInView.p50} p95 ${d.containersInView.p95} max ${d.containersInView.max}, NPC p95 ${d.npcsInView.p95} max ${d.npcsInView.max}; humans uniform ${d.humansPerViewUniform}`);
  for (const drive of drives) {
    const { run } = drive === "scripted" ? runRoom(s.mapId, s.tier, drive, scriptedMinutes, scriptedSeeds) : runRoom(s.mapId, s.tier, drive, minutes, [SEED]);
    runs.push(run);
    console.log(`  ${drive} (${run.minutes} min × ${run.seeds.length} seeds): ${run.humans} humans (on map avg ${run.humansOnMapAvg}), ${run.npcs} NPC; step wall avg ${run.stepWall.mean} p99 ${run.stepWall.p99} max ${run.stepWall.max} | cpu avg ${run.stepCpu.mean} p99 ${run.stepCpu.p99} max ${run.stepCpu.max} ms; NPC brains ${Math.round(run.npcBrainShare * 100)} %; awake avg ${run.awakeAvg} max ${run.awakeMax}; NPC deaths ${run.npcDeaths}, human downs ${run.humanDowns}, shots ${run.shots}; drawn players p95 ${run.drawnPlayers.p95} max ${run.drawnPlayers.max}, NPC p95 ${run.drawnNpcs.p95} max ${run.drawnNpcs.max}, total p50 ${run.drawnTotal.p50} p95 ${run.drawnTotal.p95} p99 ${run.drawnTotal.p99} max ${run.drawnTotal.max}; containers in view p95 ${run.containersInView.p95}${run.errors.length ? ` | ERRORS ${run.errors.join("; ")}` : ""}`);
  }
}
const report = {
  at: new Date().toISOString(),
  node: process.version,
  cpu: os.cpus()[0]?.model,
  cpuClock: threadCpu ? "main thread" : "process",
  loadavg: { before: load0, after: os.loadavg().map((l) => Math.round(l * 10) / 10) },
  view: { w: VIEW_W, h: VIEW_H },
  budget: { stepAvgMs: PERF_BUDGET.SERVER_STEP_AVG_MS, stepP99Ms: PERF_BUDGET.SERVER_STEP_P99_MS, stepMaxMs: PERF_BUDGET.SERVER_STEP_MAX_MS },
  npcMaxPerRaid: NPC.MAX_PER_RAID,
  minutes,
  scripted: { minutes: scriptedMinutes, seeds: scriptedSeeds },
  densities,
  runs,
};
const out = arg("json", "");
if (out) writeFileSync(out, JSON.stringify(report, null, 2));
console.log(`loadavg ${report.loadavg.before.join(" ")} → ${report.loadavg.after.join(" ")}`);
