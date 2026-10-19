/**
 * Tick cost of a tile room with an ACTIVE resource event (WP-10; plan §0.4 «soak.test.ts и perf.bench.ts без регресса
 * бюджета», «phone performance matters», PERF_BUDGET). soak.test.ts and perf.bench.ts measure the Steppe; gates-perf the
 * gates. This runs the event mechanics that the Steppe has not got, each on a real s1a tile with its yard and with NPC
 * brains on, two guild sides in the yard at the tile's event seat cap (raiders kept alive, firing at each other once a
 * second so contests, the hits ledger and the spotlight run):
 *   - T3 Oil Pump: the garrison cleared, both sides on the pump — king-of-the-hill rounds, CONTESTED, the spotlight
 *     every SPOTLIGHT.EVERY_MS, the pump's world noise, the 50 % reinforcement;
 *   - T4 Bank Heist: npcMax 28 (the largest event NPC budget) awake against the raiders, the drill planted and drilling;
 *   - T4 Serum Lab: the Chemist and its guards awake;
 *   - T2 Supply Convoy: the truck driving its path with its escort (nobody stops it: it may reach its end, DONE).
 * Each against the same tile and raiders without an event (the yard idle): Match.step stays inside PERF_BUDGET and the
 * event's own share is logged.
 * The budget is asserted on the main thread's CPU time per step (process.threadCpuUsage), as gates-perf.test.ts and
 * planner.test.ts do: the default `pnpm test` runs every file at once, and on a Mac shared with another agent preemption
 * alone stretched the wall-clock p99 of a 0.4 ms step past 10 ms. Wall time is measured and printed too; PERF_WALL=1 (a
 * solo run) asserts it as well.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  EVAC,
  PERF_BUDGET,
  RES_EVENTS,
  SERVER_TICK_MS,
  eventCapUnits,
  hexLayout,
  mulberry32,
  tileCycleOf,
  tileSeatCap,
  type DeepTier,
  type MapId,
  type ResEventKind,
  type SiteKind,
  type WorldEventPlan,
} from "@extract/shared";
import { damagePlayer } from "./combat.js";
import { killPlayer } from "./death.js";
import { Match, type MatchOptions } from "./match.js";
import { counterUid, enter, snapshotOf } from "./test-utils.js";
import type { PlayerRuntime } from "./types.js";

const L = hexLayout();
const CYCLE = 1000;
const MIN = 60_000;
/** Also assert the wall-clock budget (a solo run). */
const WALL = process.env.PERF_WALL === "1";
/** This thread's CPU time in ms since `from` (process-wide on a Node without threadCpuUsage). */
const cpuUsage = (process as unknown as { threadCpuUsage?: typeof process.cpuUsage }).threadCpuUsage?.bind(process) ?? process.cpuUsage.bind(process);
const cpuMs = (from: NodeJS.CpuUsage): number => {
  const c = cpuUsage(from);
  return (c.user + c.system) / 1e3;
};

interface EventRun {
  label: string;
  ticks: number;
  humans: number;
  npcs: number;
  /** Main-thread CPU time of Match.step, ms. */
  stepAvg: number;
  stepP99: number;
  stepMax: number;
  /** Wall time of Match.step, ms. */
  wallAvg: number;
  wallP99: number;
  errors: unknown[];
  state: string | null;
  minted: number;
}

function runEvent(o: { key: string; site: SiteKind; kind: ResEventKind; event: boolean; minutes: number; seed: number }): EventRun {
  const t = L.byKey.get(o.key)!;
  const tier = t.tier as DeepTier;
  const tc = tileCycleOf(t.phase, CYCLE);
  const wall = { t: tc.startsAt + 1_000 };
  const opts = (rngSeed: number): MatchOptions => ({
    roster: [], rng: mulberry32(rngSeed), mapId: t.mapId as MapId, mapSeed: 5, lootSeed: 99, newUid: counterUid, now: () => wall.t,
    strictLedger: true, envSeed: 1, weatherOverride: "clear", mode: "live",
    world: { cycleId: CYCLE, shard: 0, cycleStartsAt: tc.startsAt, entryCloseMs: tc.lobbyCloseAt - tc.startsAt, bossEvent: null, tile: { worldId: "eu1", key: o.key, tier, siteKind: o.site, reopenEmpty: false, evacLeft: EVAC.PAID_PER_CYCLE } },
  });
  const m = new Match(opts(o.seed));
  const d = RES_EVENTS.KINDS[o.kind];
  const plan: WorldEventPlan = {
    id: `00000000-0000-4000-8000-${String(o.seed).padStart(12, "0")}`, worldId: "eu1", tileKey: o.key, cycle: CYCLE, tier, kind: o.kind,
    startsAt: tc.startsAt + d.startMs, endsAt: tc.startsAt + d.endMs, cap: eventCapUnits(o.kind, tier), seedHash: "0".repeat(64), state: "planned",
  };
  if (o.event) assert.equal(m.resEvents.apply(plan, tc.startsAt - 10 * MIN), "applied");
  m.step(SERVER_TICK_MS);
  m.drainEvents();
  // The event's centre (the pump, the vault, the lab, the convoy's start); the idle run takes the same spot of the yard.
  const yard = m.map.site!.rect;
  const probe = o.event ? null : new Match({ ...opts(o.seed), npcBrains: false });
  if (probe) probe.resEvents.apply(plan, tc.startsAt - 10 * MIN);
  const c0 = (o.event ? m : probe!).resEvents.center ?? { x: yard.x + yard.w / 2, y: yard.y + yard.h / 2 };
  const cx = c0.x;
  const cy = c0.y;
  const n = Math.min(24, tileSeatCap(tier, true));
  const people: PlayerRuntime[] = [];
  for (let i = 0; i < n; i++) {
    const side = i % 2 === 0 ? "11111111-1111-4111-8111-111111111111" : "22222222-2222-4222-8222-222222222222";
    const user = `p${i}`;
    const rt = enter(m, user, {
      level: 10, guildId: side, side, guild: i % 2 === 0 ? "AAA" : "BBB",
      snapshot: snapshotOf(user, [{ def: "rifle", key: "w1", uid: `${user}-rifle`, rarity: 0 }, { def: "backpack_2", key: "bp", uid: `${user}-bp`, rarity: 0 }]),
    });
    rt.connected = true;
    rt.idleSince = -1;
    people.push(rt);
  }
  const rng = mulberry32(o.seed ^ 0x51ed);
  const place = (rt: PlayerRuntime, r: number, r0 = 0) => {
    const a = rng() * Math.PI * 2;
    const dd = r0 + rng() * (r - r0);
    rt.pub.x = rt.prevX = cx + Math.cos(a) * dd;
    rt.pub.y = rt.prevY = cy + Math.sin(a) * dd;
  };
  // Side A holds the zone; side B waits just outside it (inside the spotlight's ZONE_R + 800 px) and comes in later.
  const inZone = (i: number, k: number, ticks: number) => i % 2 === 0 || k > ticks * 0.4;
  const spot = (rt: PlayerRuntime, i: number, k: number, ticks: number) => (inZone(i, k, ticks) ? place(rt, 420) : place(rt, 1_200, 760));
  for (const [i, rt] of people.entries()) spot(rt, i, 0, 1);
  // To the event's start, then (oil) the garrison out of the way so the pump runs and is contested.
  wall.t = plan.startsAt - 2_000;
  for (let k = 0; k < 60; k++) {
    wall.t += SERVER_TICK_MS;
    for (const rt of people) rt.lastInputAt = wall.t;
    m.step(SERVER_TICK_MS);
    m.drainEvents();
  }
  if (o.kind === "oil") {
    for (const rt of m.allRuntimes()) {
      if (rt.isNpc && rt.pub.alive && (rt.pub.x - cx) ** 2 + (rt.pub.y - cy) ** 2 <= 1_200 ** 2) killPlayer(m, rt, null, "");
    }
  }
  if (o.kind === "vault" && o.event) {
    const door = m.map.site!.sets.find((s) => s.kind === "vault")!.anchors.find((a) => a.k === "drill")!;
    people[0]!.pub.x = people[0]!.prevX = door.x;
    people[0]!.pub.y = people[0]!.prevY = door.y;
    m.interact(people[0]!.id);
  }
  const ms: number[] = [];
  const wallMs: number[] = [];
  const errors: unknown[] = [];
  const ticks = Math.round((o.minutes * MIN) / SERVER_TICK_MS);
  for (let k = 0; k < ticks; k++) {
    wall.t += SERVER_TICK_MS;
    for (const [i, rt] of people.entries()) {
      rt.lastInputAt = wall.t;
      if (!rt.pub.alive) continue;
      rt.pub.hp = rt.pub.maxHp;
      // A step now and then around its spot (in the zone, or waiting outside it), not a run across the tile.
      if (rng() < 0.02 || (k === Math.floor(ticks * 0.4) + 1 && i % 2 === 1)) spot(rt, i, k, ticks);
    }
    // PvP between the two sides once a second: contests, the hits ledger, the spotlight.
    if (k % 20 === 0) {
      for (let i = 0; i + 1 < people.length; i += 2) {
        const a = people[i]!;
        const b = people[i + 1]!;
        if (a.pub.alive && b.pub.alive) damagePlayer(m, b, 8, a, "rifle", a.pub.x, a.pub.y);
      }
    }
    const t0 = performance.now();
    const c0 = cpuUsage();
    try {
      m.step(SERVER_TICK_MS);
    } catch (e) {
      errors.push(e);
    }
    ms.push(cpuMs(c0));
    wallMs.push(performance.now() - t0);
    m.drainEvents();
  }
  // JIT warm-up: the first 5 % of the ticks are not counted.
  const warm = ms.slice(Math.floor(ms.length * 0.05));
  const sorted = [...warm].sort((a, b) => a - b);
  const wWarm = wallMs.slice(Math.floor(wallMs.length * 0.05));
  const wSorted = [...wWarm].sort((a, b) => a - b);
  return {
    label: `${o.kind} T${tier}${o.event ? "" : " (idle yard)"}`,
    ticks,
    humans: people.length,
    npcs: m.allRuntimes().filter((r) => r.isNpc && r.pub.alive).length,
    stepAvg: warm.reduce((s, x) => s + x, 0) / Math.max(1, warm.length),
    stepP99: sorted[Math.floor(sorted.length * 0.99)] ?? 0,
    stepMax: sorted.at(-1) ?? 0,
    wallAvg: wWarm.reduce((s, x) => s + x, 0) / Math.max(1, wWarm.length),
    wallP99: wSorted[Math.floor(wSorted.length * 0.99)] ?? 0,
    errors,
    state: m.resEvents.state,
    minted: m.resEvents.minted,
  };
}

const line = (r: EventRun) =>
  `${r.label}: ${r.humans} raiders + ${r.npcs} NPCs alive, ${r.ticks} ticks — step CPU avg ${r.stepAvg.toFixed(3)} ms, p99 ${r.stepP99.toFixed(3)} ms, max ${r.stepMax.toFixed(2)} ms ` +
  `(wall avg ${r.wallAvg.toFixed(3)} ms, p99 ${r.wallP99.toFixed(3)} ms); state ${r.state ?? "-"}, minted ${r.minted}`;

const tileOf = (tier: number, i = 0) => L.tiles.filter((t) => t.tier === tier)[i]!.key;

test("perf: an ACTIVE resource event (oil T3 contested, vault T4 with 28 NPCs, lab T4, convoy T2) keeps Match.step inside PERF_BUDGET", () => {
  const cases: Array<{ key: string; site: SiteKind; kind: ResEventKind }> = [
    { key: tileOf(3), site: "oilfield", kind: "oil" },
    { key: tileOf(4), site: "vault", kind: "vault" },
    { key: tileOf(4, 1), site: "lab", kind: "lab" },
    { key: tileOf(2), site: "convoy", kind: "convoy" },
  ];
  for (const [i, c] of cases.entries()) {
    const idle = runEvent({ ...c, event: false, minutes: 1, seed: 40 + i });
    const live = runEvent({ ...c, event: true, minutes: 2, seed: 40 + i });
    console.log(`[events-perf] ${line(idle)}`);
    console.log(`[events-perf] ${line(live)}`);
    console.log(`[events-perf] ${c.kind}: the event's own cost ≈ ${(live.stepAvg - idle.stepAvg).toFixed(3)} ms a tick (avg)`);
    assert.deepEqual(live.errors, [], `${c.kind}: no exceptions`);
    // The convoy may reach its end inside the run when nobody stops the truck (DONE): its drive was measured.
    assert.ok(live.state === "ACTIVE" || live.state === "DEPLETED" || (c.kind === "convoy" && live.state === "DONE"), `${c.kind}: the event runs (${live.state})`);
    if (c.kind === "oil") assert.ok(live.minted > 0, "the pump granted barrels");
    assert.ok(live.stepAvg < PERF_BUDGET.SERVER_STEP_AVG_MS, `${c.kind}: step CPU avg ${live.stepAvg}`);
    assert.ok(live.stepP99 < PERF_BUDGET.SERVER_STEP_P99_MS, `${c.kind}: step CPU p99 ${live.stepP99}`);
    if (WALL) {
      assert.ok(live.wallAvg < PERF_BUDGET.SERVER_STEP_AVG_MS, `${c.kind}: step wall avg ${live.wallAvg}`);
      assert.ok(live.wallP99 < PERF_BUDGET.SERVER_STEP_P99_MS, `${c.kind}: step wall p99 ${live.wallP99}`);
    }
  }
});
