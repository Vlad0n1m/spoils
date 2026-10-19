/**
 * Gate traffic in a full hex tile room (WP-8, plan §0 «phone performance matters», PERF_BUDGET): soak.test.ts measures
 * the Steppe; this is a T2 event tile at its seat cap with its garrison and the GateSystem busy every tick — every
 * raider arrived through a gate (the arrival shield, Gate watch dots once a second), then walks into a random gate's
 * half-circle and channels it again and again (the port reserves at RESERVE_AT_MS, freezes at CHANNEL_MS, W refuses
 * the commit: the raider unfreezes at the gate and goes again after the cooldown), the neighbours re-stamped every
 * 2 s as the assignment does. Match.step stays inside PERF_BUDGET, GateSystem.step is a sliver of it, nothing
 * throws, the ledger never loses a uid.
 *
 * The budget is asserted on the main thread's CPU time per step (process.threadCpuUsage), as planner.test.ts does: the
 * default `pnpm test` runs every file at once, and a Mac shared with another agent (load average 9–10) stretched the
 * wall-clock p99 of a 0.5 ms step past 10 ms by preemption alone (plan §5 п. 575). Wall time is measured and printed
 * too; `pnpm test:perf` (PERF_WALL=1, one file at a time) asserts it as well.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { PERF_BUDGET, SERVER_TICK_MS, TILE, hexLayout, itemsHashOf, mulberry32, tileSeatCap, type MapId, type NeighbourState, type TransitSnapshot } from "@extract/shared";
import { Match } from "./match.js";
import { counterUid } from "./test-utils.js";
import type { HopPort, TransitHold } from "./gates.js";
import type { PlayerRuntime } from "./types.js";

/** GateSystem.step may take at most this share of the tick's simulation time (avg). */
const GATES_SHARE_MAX = 0.1;
/** Also assert the wall-clock budget (a solo run: `pnpm test:perf`). */
const WALL = process.env.PERF_WALL === "1";

/** This thread's CPU time in ms since `from` (process-wide on a Node without threadCpuUsage). */
const cpuUsage = process.threadCpuUsage?.bind(process) ?? process.cpuUsage.bind(process);
const cpuMs = (from: NodeJS.CpuUsage): number => {
  const c = cpuUsage(from);
  return (c.user + c.system) / 1e3;
};

const L = hexLayout();
const T0 = 1_900_000_000_000;

function arrival(i: number, from: string, to: string): TransitSnapshot {
  const u = `g${i}`;
  const items = [
    { key: "w1", uid: `${u}-r`, def: "rifle", qty: 1, rarity: 2, dur: 90, mag: 30, origin: "loadout" as const },
    { key: "armor", uid: `${u}-a`, def: "armor_3", qty: 1, rarity: 2, dur: 80, origin: "loadout" as const },
    { key: "p0", def: "ammo_light", qty: 90, rarity: 0, dur: 0, origin: "store" as const },
  ];
  return {
    v: 1, hopId: `h-${u}`, entryId: `e-${u}`, legNo: 0, userId: u, nickname: u.toUpperCase(), guildId: null, level: 6, guest: false, loadoutId: "",
    fromTile: from, fromSlot: 0, sessionMs: 6 * 60_000, hp: 100, items, res: [], creditedTiers: 2, gateFlags: 0,
    leg: { legNo: 0, matchId: `m-${from}`, tileKey: from, tier: L.byKey.get(from)!.tier, enteredAtMs: 0, leftAtMs: 1, stats: { shotsFired: 0, dmgDealt: 0, containersSearched: 0, corpsesSearched: 0, bossKills: 0 }, tierMs: [1, 0, 0, 0], victims: [], kills: [], bossHits: [] },
    itemsHash: itemsHashOf(items),
  };
}

interface GateRun {
  ticks: number;
  humans: number;
  npcs: number;
  /** Main-thread CPU time of Match.step, ms. */
  stepAvg: number;
  stepP99: number;
  /** Wall-clock time of Match.step, ms (stretched by whatever else the host runs). */
  wallAvg: number;
  wallP99: number;
  /** CPU time of GateSystem.step inside it, ms. */
  gatesAvg: number;
  gatesP99: number;
  channels: number;
  freezes: number;
  errors: unknown[];
  m: Match;
}

function runGates(o: { key: string; minutes: number; seed: number; traffic: boolean }): GateRun {
  const wall = { t: T0 };
  const t = L.byKey.get(o.key)!;
  const m = new Match({
    roster: [], rng: mulberry32(o.seed), mapId: t.mapId as MapId, mapSeed: o.seed, lootSeed: 99, newUid: counterUid, now: () => wall.t,
    strictLedger: true, envSeed: 1, weatherOverride: "clear", bosses: false, mode: "live",
    world: { cycleId: 1000, shard: 0, cycleStartsAt: T0 - 5 * 60_000, entryCloseMs: TILE.CYCLE_MS - TILE.LOBBY_ENTRY_CLOSE_MS, bossEvent: null, tile: { worldId: "eu1", key: o.key, tier: t.tier, siteKind: "idle", reopenEmpty: false, evacLeft: 0 } },
  });
  const pending: Array<{ at: number; fn: () => void }> = [];
  let channels = 0;
  let freezes = 0;
  const port: HopPort = {
    reserve: (r) => {
      channels++;
      pending.push({ at: wall.t + 100, fn: () => m.gates.onReserveAnswer(r.hopId, { status: "reserved", toMatch: `m-${r.toTile}`, roomId: `room-${r.toTile}`, hostPath: "", tileKey: r.toTile, mapId: L.byKey.get(r.toTile)!.mapId as MapId, mapHash: m.gates.views.find((v) => v.to === r.toTile)!.mapHash }) });
    },
    commit: (h: TransitHold) => {
      freezes++;
      pending.push({ at: wall.t + 150, fn: () => m.gates.onCommitRefused(h.hopId) });
    },
    abort: () => {},
  };
  m.gates.port = port;
  m.step(0);
  const keys = m.gates.views.map((v) => v.to);
  const neighbours = (): NeighbourState[] => keys.map((k) => ({ key: k, alive: true, sealed: false, cycle: 1000, wipeAt: wall.t + 25 * 60_000, held: 4, cap: 24, protocolV: 2, matchId: `m-${k}`, hostPath: "" }));
  m.gates.setNeighbours(neighbours(), wall.t);
  const cap = tileSeatCap(t.tier as 1 | 2 | 3 | 4, true);
  const people: PlayerRuntime[] = [];
  for (let i = 0; i < cap; i++) people.push(m.arriveHuman(arrival(i, keys[i % keys.length]!, o.key)));
  const rng = mulberry32(o.seed ^ 0x9e37);
  let gatesMs: number[] = [];
  const orig = m.gates.step.bind(m.gates);
  let gateT = 0;
  m.gates.step = () => {
    const c0 = cpuUsage();
    orig();
    gateT = cpuMs(c0);
  };
  const ms: number[] = [];
  const wallMs: number[] = [];
  const errors: unknown[] = [];
  const ticks = Math.round((o.minutes * 60_000) / SERVER_TICK_MS);
  let nextBeat = wall.t + 2_000;
  for (let k = 0; k < ticks; k++) {
    wall.t += SERVER_TICK_MS;
    for (let i = pending.length - 1; i >= 0; i--) {
      if (pending[i]!.at <= wall.t) {
        const p = pending.splice(i, 1)[0]!;
        p.fn();
      }
    }
    if (wall.t >= nextBeat) {
      nextBeat += 2_000;
      m.gates.setNeighbours(neighbours(), wall.t);
    }
    if (o.traffic) {
      for (const rt of people) {
        if (!rt.pub.alive) continue;
        rt.pub.hp = 100;
        if (rt.gate || rt.transit || rt.self.gateReadyAt > m.clock || rng() > 0.02) continue;
        const v = m.gates.views[Math.floor(rng() * m.gates.views.length)]!;
        const cx = m.map.shape!.cx;
        const cy = m.map.shape!.cy;
        const d = Math.hypot(cx - v.x, cy - v.y);
        rt.pub.x = rt.prevX = v.x + ((cx - v.x) / d) * (60 + rng() * 120);
        rt.pub.y = rt.prevY = v.y + ((cy - v.y) / d) * (60 + rng() * 120);
        m.gateStart(rt.id, v.slot, v.mapHash);
      }
    }
    gateT = 0;
    const t0 = performance.now();
    const c0 = cpuUsage();
    try {
      m.step(SERVER_TICK_MS);
    } catch (e) {
      errors.push(e);
    }
    ms.push(cpuMs(c0));
    wallMs.push(performance.now() - t0);
    gatesMs.push(gateT);
    m.drainEvents();
  }
  const avg = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / Math.max(1, xs.length);
  const p99 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length * 0.99)] ?? 0;
  const gs = gatesMs;
  gatesMs = [];
  return {
    ticks, humans: people.length, npcs: m.npcs.runtimes().length,
    stepAvg: avg(ms), stepP99: p99(ms),
    wallAvg: avg(wallMs), wallP99: p99(wallMs),
    gatesAvg: avg(gs), gatesP99: p99(gs),
    channels, freezes, errors, m,
  };
}

const describe = (r: GateRun) =>
  `${r.humans} raiders + ${r.npcs} NPCs, ${r.ticks} ticks: step CPU avg ${r.stepAvg.toFixed(3)} ms, p99 ${r.stepP99.toFixed(3)} ms ` +
  `(wall avg ${r.wallAvg.toFixed(3)} ms, p99 ${r.wallP99.toFixed(3)} ms); ` +
  `GateSystem.step CPU avg ${r.gatesAvg.toFixed(4)} ms, p99 ${r.gatesP99.toFixed(4)} ms; ${r.channels} channels, ${r.freezes} freezes`;

test("perf: a T2 tile at its seat cap with every raider channelling gates stays inside PERF_BUDGET; GateSystem.step is a sliver", () => {
  const key = "2,0";
  const quiet = runGates({ key, minutes: 2, seed: 5, traffic: false });
  const busy = runGates({ key, minutes: 5, seed: 5, traffic: true });
  console.log(`[gates-perf] quiet: ${describe(quiet)}`);
  console.log(`[gates-perf] busy:  ${describe(busy)}`);
  assert.deepEqual(busy.errors, [], "no exceptions");
  assert.ok(busy.channels > busy.humans * 3, `gate traffic (${busy.channels} channels)`);
  assert.ok(busy.freezes > busy.humans, `freezes (${busy.freezes})`);
  assert.ok(busy.stepAvg < PERF_BUDGET.SERVER_STEP_AVG_MS, `step CPU avg ${busy.stepAvg}`);
  assert.ok(busy.stepP99 < PERF_BUDGET.SERVER_STEP_P99_MS, `step CPU p99 ${busy.stepP99}`);
  if (WALL) {
    assert.ok(busy.wallAvg < PERF_BUDGET.SERVER_STEP_AVG_MS, `step wall avg ${busy.wallAvg}`);
    assert.ok(busy.wallP99 < PERF_BUDGET.SERVER_STEP_P99_MS, `step wall p99 ${busy.wallP99}`);
  }
  assert.ok(busy.gatesAvg <= Math.max(0.02, busy.stepAvg * GATES_SHARE_MAX), `GateSystem.step avg ${busy.gatesAvg} vs step avg ${busy.stepAvg}`);
  assert.equal(busy.m.ledger.anomalies.length, 0, "the ledger saw nothing odd");
});
