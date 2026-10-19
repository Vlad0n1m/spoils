/**
 * Resource events in the sim (WP-10; docs/HEX_WORLD.md §9): a world-mode Match on a real s1a T2–T4 tile with its yard
 * set — the plan's state machine, the pump (rounds, quota, pace, CONTEST_MIN, contested, guarded, the reinforcement),
 * the book (grants by seq, provenance on every take, death breaks, extract and hop stacks, arrivals, expiry, the
 * pool equation under random play), the load and its slow-down, water valves, the convoy, objects and the Chemist, the
 * airdrops of an event tile and the NPC worst case.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BOSS_EVENT,
  EVAC,
  EVENT_OBJECT,
  HEX_EDGE_FRAMES,
  KOTH_CTL,
  LOAD,
  NPC_TILE,
  OIL,
  RES_EVENTS,
  RES_MECH,
  RES_WEV_KEY,
  SERVER_TICK_MS,
  WEV_STATE,
  RES_EVENT_KINDS as RES_EVENT_KIND_LIST,
  SoundKind,
  carriedLoad,
  clearOfYard,
  crashSignal,
  decodeEventAux,
  hexDepth,
  hexNearestEdge,
  eventCapUnits,
  eventObjectUnits,
  hexLayout,
  itemDef,
  loadSpeedMult,
  mulberry32,
  perRoundUnits,
  sideQuotaUnits,
  tileCycleOf,
  type DeepTier,
  type MapId,
  type ResEventKind,
  type SiteKind,
  type WorldEventPlan,
  ROLL_IDLE,
  stepMovement,
} from "@extract/shared";
import { carriedItems, syncPublic } from "./bag.js";
import { cloneItem, makeItem } from "./items.js";
import { damagePlayer, stepBullets } from "./combat.js";
import { killPlayer } from "./death.js";
import { extractPlayer } from "./extraction.js";
import { Match, type MatchOptions } from "./match.js";
import { isResourceItem } from "./resource-events.js";
import { counterUid, enter, snapshotOf, type WallClock } from "./test-utils.js";
import type { MatchEvent, PlayerRuntime } from "./types.js";
import { applyGuildLeft, makeSolo } from "../world/event-runner.js";

const L = hexLayout();
const CYCLE = 1000;
const MIN = 60_000;
const byTier = (tier: number) => L.tiles.find((t) => t.tier === tier)!.key;
const T2 = byTier(2);
const T3 = byTier(3);
const T4 = byTier(4);

function tileMatch(key: string, siteKind: SiteKind, o: Partial<MatchOptions> = {}): { m: Match; wall: WallClock; startsAt: number } {
  const t = L.byKey.get(key)!;
  const tc = tileCycleOf(t.phase, CYCLE);
  const wall: WallClock = { t: tc.startsAt + 1000 };
  const m = new Match({
    roster: [], rng: mulberry32(7), mapId: t.mapId as MapId, mapSeed: 5, lootSeed: 99, newUid: counterUid, now: () => wall.t,
    strictLedger: true, envSeed: 1, weatherOverride: "clear", npcBrains: false, mode: "live",
    world: { cycleId: CYCLE, shard: 0, cycleStartsAt: tc.startsAt, entryCloseMs: tc.lobbyCloseAt - tc.startsAt, bossEvent: null, tile: { worldId: "eu1", key, tier: t.tier, siteKind, reopenEmpty: false, evacLeft: EVAC.PAID_PER_CYCLE } },
    ...o,
  });
  return { m, wall, startsAt: tc.startsAt };
}

let planSeq = 0;
function planOf(key: string, kind: ResEventKind, startsAt: number): WorldEventPlan {
  const t = L.byKey.get(key)!;
  const d = RES_EVENTS.KINDS[kind];
  return {
    id: `00000000-0000-4000-8000-${String(++planSeq).padStart(12, "0")}`,
    worldId: "eu1", tileKey: key, cycle: CYCLE, tier: t.tier as DeepTier, kind,
    startsAt: startsAt + d.startMs, endsAt: startsAt + d.endMs, cap: eventCapUnits(kind, t.tier as DeepTier), seedHash: "0".repeat(64), state: "planned",
  };
}

function anchors(m: Match, kind: SiteKind, k: string): Array<{ x: number; y: number }> {
  return m.map.site!.sets.find((s) => s.kind === kind)!.anchors.filter((a) => a.k === k);
}

/** A staked, connected human of `side` (level 10, a common rifle: stake ≥ SERVER.ACTIVE). */
function raider(m: Match, user: string, side: string, o: { staked?: boolean; guild?: string | null; party?: string } = {}): PlayerRuntime {
  const staked = o.staked ?? true;
  const rt = enter(m, user, {
    level: staked ? 10 : 3,
    guildId: o.guild === undefined ? side : (o.guild ?? undefined),
    side,
    guild: side.slice(0, 3).toUpperCase(),
    ...(o.party ? { partyId: o.party } : {}),
    ...(staked ? { snapshot: snapshotOf(user, [{ def: "rifle", key: "w1", uid: `${user}-rifle`, rarity: 0 }, { def: "backpack_2", key: "bp", uid: `${user}-bp`, rarity: 0 }]) } : {}),
  });
  rt.connected = true;
  rt.idleSince = -1;
  return rt;
}

function put(rt: PlayerRuntime, p: { x: number; y: number }): void {
  rt.pub.x = rt.prevX = p.x;
  rt.pub.y = rt.prevY = p.y;
}

/** Steps of `ms` (≤ 1 s each), every listed human giving input; returns the events. */
function play(m: Match, wall: WallClock, ms: number, active: readonly PlayerRuntime[], step = 1_000): MatchEvent[] {
  const out: MatchEvent[] = [];
  for (let t = 0; t < ms; t += step) {
    wall.t += step;
    for (const rt of active) rt.lastInputAt = wall.t;
    m.step(SERVER_TICK_MS);
    out.push(...m.drainEvents());
  }
  return out;
}

/** The event's own NPCs out of the way (GUARDED otherwise). */
function clearGuards(m: Match, pump: { x: number; y: number }, r = 1_200): void {
  for (const rt of m.allRuntimes()) {
    if (rt.isNpc && rt.pub.alive && (rt.pub.x - pump.x) ** 2 + (rt.pub.y - pump.y) ** 2 <= r * r) killPlayer(m, rt, null, "");
  }
  m.drainEvents();
}

const resOf = (rt: PlayerRuntime) => carriedItems(rt).map((c) => c.item).filter(isResourceItem);
const unitsOf = (rt: PlayerRuntime) => resOf(rt).reduce((s, it) => s + it.qty, 0);

/** Σ resource units in the room: slots of the living, the ground, the bodies — the book must hold as many. */
function roomUnits(m: Match): number {
  let n = 0;
  for (const rt of m.allRuntimes()) if (!rt.isNpc && rt.pub.alive && !rt.hopped) n += unitsOf(rt);
  for (const g of m.ground.all()) if (isResourceItem(g.item) && (g.item.ref ?? "").startsWith("r")) n += g.item.qty;
  for (const t of m.containers.targets.values()) {
    if (t.kind !== "corpse") continue;
    for (const it of [...t.items.slice(t.loot.revealed), ...[...t.loot.slots.values()]]) if (isResourceItem(it) && (it.ref ?? "").startsWith("r")) n += it.qty;
  }
  return n;
}

test("oil T3: the plan announces at the cycle start, runs from 5:00; one side takes its quota at cap / 25 a round in 6.25 min", () => {
  const { m, wall, startsAt } = tileMatch(T3, "oilfield");
  const plan = planOf(T3, "oil", startsAt);
  assert.equal(m.resEvents.apply(plan, startsAt - 10 * MIN), "applied");
  assert.equal(m.resEvents.apply(plan, startsAt), "same");
  play(m, wall, 1_000, []);
  const ev = m.state.wev.get(RES_WEV_KEY)!;
  assert.equal(ev.kind, RES_EVENTS.KINDS.oil.wevKind);
  assert.equal(ev.state, WEV_STATE.ANNOUNCED);
  assert.equal(ev.cap, 300);
  const pump = anchors(m, "oilfield", "pump")[0]!;
  assert.ok(m.resEvents.ledger, "the ledger");
  // The garrison stands (OIL.GARRISON T3 10): while it is awake in the zone the pump is GUARDED.
  const garrison = m.allRuntimes().filter((rt) => rt.isNpc && rt.pub.alive);
  assert.ok(garrison.length >= OIL.GARRISON[3].n);
  const crew = Array.from({ length: 6 }, (_, k) => raider(m, `g1u${k}`, "g1"));
  for (const rt of crew) put(rt, pump);
  wall.t = startsAt + 5 * MIN - 1_000;
  play(m, wall, 2_000, crew);
  assert.equal(ev.state, WEV_STATE.ACTIVE);
  // The garrison holds the yard around the pump (its posts 760–900 px out): awake, it keeps the pump GUARDED.
  play(m, wall, 2_000, crew);
  assert.equal(ev.ctl, KOTH_CTL.GUARDED);
  clearGuards(m, pump);
  const t0 = m.clock;
  const ev1 = play(m, wall, 6.25 * MIN + 30_000, crew);
  assert.equal(m.resEvents.minted, sideQuotaUnits(300));
  const per = perRoundUnits(300);
  assert.equal(per, 12);
  // Every round gave 12 (2 a holder) until the quota (150): 13 rounds, the last 6.
  const grants = ev1.filter((e) => e.type === "res" && e.msg.t === "res");
  assert.ok(grants.length >= 12 * 6);
  assert.ok(m.resEvents.sideUnits.get("g1") === 150);
  assert.ok(m.clock - t0 <= 6.25 * MIN + 30_000 + 2_000);
  assert.ok(ev1.some((e) => e.type === "res" && e.msg.t === "res_quota"), "Pump quota reached for [G1]");
  assert.deepEqual(decodeEventAux(ev.aux).q, ["G1"]);
  // Seqs 1…150 in order, posted as mints; each holder holds them under its own mint lot.
  const seqs = m.resEvents.sent.mints.flatMap((r) => r.units.map((u) => u.seq));
  assert.deepEqual(seqs, Array.from({ length: 150 }, (_, i) => i + 1));
  assert.equal(m.resEvents.book.units(), 150);
  assert.equal(roomUnits(m), 150);
  // Load: 25 barrels = 50 load, the speed multiplier the client predicts.
  const a = crew[0]!;
  assert.equal(a.self.load, carriedLoad(resOf(a)));
  assert.ok(a.self.load > 0 && a.self.load <= LOAD.MAX);
  // The quota stops the side's rounds: no more grants.
  play(m, wall, 2 * MIN, crew);
  assert.equal(m.resEvents.minted, 150);
  // An extract carries the stacks out by seq, with the provenance (mint to the holder, its guild).
  extractPlayer(m, a);
  const rep = a.exitReport!;
  const res = rep.resources!;
  assert.equal(res.reduce((s, r) => s + r.seqs.length, 0), 25);
  assert.equal(res[0]!.mu, "g1u0");
  assert.equal(res[0]!.mg, "g1");
  assert.deepEqual(res[0]!.acq, ["mint"]);
  assert.ok(!rep.extracted.some((x) => x.def.startsWith("res_")), "resources never ride as items");
  assert.equal(m.resEvents.book.units(), 125);
  assert.equal(roomUnits(m), 125);
});

test("CONTEST_MIN: a free-kit raider of another side never stops a staked side's pump; a staked rival contests it", () => {
  const { m, wall, startsAt } = tileMatch(T2, "oilfield");
  m.resEvents.apply(planOf(T2, "oil", startsAt), startsAt - 10 * MIN);
  play(m, wall, 1_000, []);
  const pump = anchors(m, "oilfield", "pump")[0]!;
  const a = raider(m, "a1", "ga");
  const alt = raider(m, "alt", "galt", { staked: false });
  put(a, pump);
  put(alt, pump);
  wall.t = startsAt + 5 * MIN;
  play(m, wall, 1_000, [a, alt]);
  clearGuards(m, pump);
  play(m, wall, 31_000, [a, alt]);
  assert.equal(m.state.wev.get(RES_WEV_KEY)!.ctl, KOTH_CTL.RUNNING);
  assert.equal(unitsOf(a), OIL.PER_HOLDER, "the staked holder gets the round");
  assert.equal(unitsOf(alt), 0, "the free-kit one gets nothing");
  const b = raider(m, "b1", "gb");
  put(b, pump);
  play(m, wall, 31_000, [a, alt, b]);
  assert.equal(m.state.wev.get(RES_WEV_KEY)!.ctl, KOTH_CTL.CONTESTED);
  const before = m.resEvents.minted;
  play(m, wall, 31_000, [a, alt, b]);
  assert.equal(m.resEvents.minted, before, "contested: the pump stands");
  // PvP damage in the zone goes to the ledger (only from those who can contest counts for P-4).
  damagePlayer(m, a, 30, b, "rifle", a.pub.x, a.pub.y);
  damagePlayer(m, a, 30, alt, "rifle", a.pub.x, a.pub.y);
  const hits = [...m.resEvents.ledger.hits.values()];
  assert.ok(hits.some((h) => h.from === "gb" && h.to === "ga" && h.fromCanContest && h.dmg > 0));
  assert.ok(hits.some((h) => h.from === "galt" && h.to === "ga" && !h.fromCanContest));
  assert.ok(m.resEvents.ledger.pair("ga", "gb").togetherMs > 0);
});

test("provenance on every take: a guildmate's pass, a ground gift, a death's breaks, the killer side's corpse_kill", () => {
  const { m, wall, startsAt } = tileMatch(T2, "oilfield");
  m.resEvents.apply(planOf(T2, "oil", startsAt), startsAt - 10 * MIN);
  play(m, wall, 1_000, []);
  const pump = anchors(m, "oilfield", "pump")[0]!;
  const a = raider(m, "a1", "ga");
  const a2 = raider(m, "a2", "ga");
  const d = raider(m, "d1", "gd");
  put(a, pump);
  wall.t = startsAt + 5 * MIN;
  play(m, wall, 1_000, [a]);
  clearGuards(m, pump);
  play(m, wall, 3 * 30_000 + 1_000, [a]);
  assert.equal(unitsOf(a), 6);
  // a drops 2 for a guildmate, then (400 px on: two piles) 2 for a stranger.
  const key = carriedItems(a).find((c) => isResourceItem(c.item))!.key;
  const it = a.self.slots.get(key)!;
  assert.equal(m.invDrop(a.id, { key, uid: "", def: it.def, qty: 2 }), null);
  put(a, { x: pump.x + 400, y: pump.y });
  assert.equal(m.invDrop(a.id, { key, uid: "", def: it.def, qty: 2 }), null);
  const piles = [...m.ground.all()].filter((g) => isResourceItem(g.item));
  assert.equal(piles.reduce((s, g) => s + g.item.qty, 0), 4);
  put(a2, piles[0]!.schema);
  assert.ok(m.pickupItem(a2.id, piles[0]!.schema.id));
  put(d, piles[piles.length - 1]!.schema);
  assert.ok(m.pickupItem(d.id, piles[piles.length - 1]!.schema.id));
  const lotOf = (rt: PlayerRuntime) => m.resEvents.book.lot(resOf(rt)[0]!.ref)!;
  assert.deepEqual(lotOf(a2).prov.acq, ["mint", "pass"]);
  assert.equal(lotOf(a2).prov.ground, true);
  assert.deepEqual(lotOf(d).prov.acq, ["mint", "ground_gift"]);
  assert.equal(roomUnits(m), m.resEvents.book.units());
  // a2 dies with every roll under BREAK_CHANCE: all its units break (resBroken), none in the body.
  const rng = m.rng;
  m.rng = () => 0.1;
  killPlayer(m, a2, null, "");
  assert.equal(a2.exitReport!.resBroken!.reduce((s, b) => s + b.seqs.length, 0), 2);
  // a dies to d with no unit broken: the stacks lie in the body; d takes them — corpse_kill.
  m.rng = () => 0.5;
  killPlayer(m, a, d, "rifle");
  m.rng = rng;
  assert.equal(a.exitReport!.resBroken, undefined);
  const body = [...m.containers.targets.values()].find((t) => t.kind === "corpse" && t.owner === a.rosterIndex)!;
  assert.equal(roomUnits(m), m.resEvents.book.units());
  put(d, body);
  assert.ok(m.openSearch(d.id, body.key));
  play(m, wall, 10_000, [d]);
  m.invTakeAll(d.id);
  const lots = resOf(d).map((x) => m.resEvents.book.lot(x.ref)!.prov);
  const kill = lots.find((p) => p.acq.includes("corpse_kill"));
  assert.ok(kill, "taken from the body the taker's side killed");
  assert.equal(kill!.tk, "d1");
  assert.equal(kill!.tv, "a1");
  assert.equal(kill!.tg, "gd");
  assert.equal(roomUnits(m), m.resEvents.book.units());
});

test("a hop carries the stacks by seq (peeked, then taken at the transfer); room B rebuilds them in its own lots", () => {
  const { m, wall, startsAt } = tileMatch(T2, "oilfield");
  m.resEvents.apply(planOf(T2, "oil", startsAt), startsAt - 10 * MIN);
  play(m, wall, 1_000, []);
  const pump = anchors(m, "oilfield", "pump")[0]!;
  const a = raider(m, "a1", "ga");
  put(a, pump);
  wall.t = startsAt + 5 * MIN;
  play(m, wall, 1_000, [a]);
  clearGuards(m, pump);
  play(m, wall, 2 * 30_000 + 1_000, [a]);
  const snap = m.hopSnapshot(a, "hop-1", 0);
  assert.equal(snap.items.some((i) => i.def.startsWith("res_")), false);
  assert.equal(snap.res.reduce((s, r) => s + r.seqs.length, 0), 4);
  assert.equal(m.resEvents.book.units(), 4, "peeked, not taken");
  m.transferOut(a, { ticket: {} as never, toMatch: "b", roomId: "r", hostPath: "", tileKey: T3, mapId: "x", mapHash: "y" });
  assert.equal(m.resEvents.book.units(), 0);
  // Room B.
  const { m: mb, wall: wb } = tileMatch(T3, "idle");
  wb.t += 1_000;
  mb.step(SERVER_TICK_MS);
  const b = mb.arriveHuman(snap);
  assert.equal(unitsOf(b), 4);
  assert.equal(mb.resEvents.book.units(), 4);
  assert.equal(b.self.load, 8);
  extractPlayer(mb, b);
  assert.deepEqual(b.exitReport!.resources!.flatMap((r) => r.seqs).sort((x, y) => x - y), snap.res.flatMap((r) => r.seqs).sort((x, y) => x - y));
});

test("the load slows walking by loadSpeedMult and blocks the roll above NO_ROLL_ABOVE, on the server as the client predicts it", () => {
  const { m } = tileMatch(T2, "idle");
  const a = raider(m, "a1", "ga");
  const b = raider(m, "b1", "gb");
  const ref = m.resEvents.book.ref({ ev: "e", def: "res_oil", mu: "a1", mg: "ga", acq: ["mint"] }, { user: "a1", guild: "ga", side: "ga" });
  m.resEvents.book.add(ref, Array.from({ length: 22 }, (_, i) => i + 1));
  a.self.slots.set("p0", cloneItem(makeItem("res_oil", { qty: 10, ref })));
  a.self.slots.set("p1", cloneItem(makeItem("res_oil", { qty: 10, ref })));
  a.self.slots.set("p2", cloneItem(makeItem("res_oil", { qty: 2, ref })));
  syncPublic(a);
  syncPublic(b);
  assert.equal(a.self.load, 44);
  assert.equal(b.self.load, 0);
  // The same input walks a × loadSpeedMult(44) as far as b; a does not start a roll above NO_ROLL_ABOVE.
  const spot = m.map.site!.sets[0]!.anchors[0]!;
  put(a, spot);
  put(b, spot);
  const move = (rt: PlayerRuntime) => stepMovement(m.idx, rt.pub.x, rt.pub.y, ROLL_IDLE, { mx: 1, my: 0, aim: 0, roll: true }, 1, 1, true, rt.self.load);
  const ra = move(a);
  const rb = move(b);
  assert.equal(ra.started, false, "load 44 > 40: no roll");
  assert.equal(rb.started, true);
  const wa = stepMovement(m.idx, spot.x, spot.y, ROLL_IDLE, { mx: 1, my: 0, aim: 0 }, 1, 1, true, a.self.load);
  const wb = stepMovement(m.idx, spot.x, spot.y, ROLL_IDLE, { mx: 1, my: 0, aim: 0 }, 1, 1, true, 0);
  assert.ok(Math.abs((wa.x - spot.x) / (wb.x - spot.x) - loadSpeedMult(44)) < 1e-9);
  assert.ok(LOAD.NO_ROLL_ABOVE < 44);
});

test("the book's equation under random play: drops, pickups, deaths, expiry and extracts never lose or make a unit", () => {
  const { m, wall, startsAt } = tileMatch(T2, "oilfield");
  m.resEvents.apply(planOf(T2, "oil", startsAt), startsAt - 10 * MIN);
  play(m, wall, 1_000, []);
  const pump = anchors(m, "oilfield", "pump")[0]!;
  const crew = Array.from({ length: 4 }, (_, k) => raider(m, `u${k}`, k < 2 ? "ga" : "gb"));
  for (const rt of crew.slice(0, 2)) put(rt, pump);
  // The other side waits far from the zone (an entry stands near the hex centre, at the yard).
  for (const rt of crew.slice(2)) put(rt, { x: pump.x + 2_500, y: pump.y });
  wall.t = startsAt + 5 * MIN;
  play(m, wall, 1_000, crew);
  clearGuards(m, pump);
  play(m, wall, 5 * 30_000 + 1_000, crew);
  const total = m.resEvents.minted;
  assert.ok(total > 0);
  const rnd = mulberry32(2024);
  let out = 0;
  let broken = 0;
  let expired = 0;
  for (let step = 0; step < 300; step++) {
    const alive = crew.filter((rt) => rt.pub.alive && !rt.exitReport);
    if (alive.length === 0) break;
    const rt = alive[Math.floor(rnd() * alive.length)]!;
    const r = rnd();
    if (r < 0.35) {
      const c = carriedItems(rt).find((x) => isResourceItem(x.item));
      if (c) m.invDrop(rt.id, { key: c.key, uid: "", def: c.item.def, qty: Math.max(1, Math.floor(c.item.qty / 2)) });
    } else if (r < 0.7) {
      const g = [...m.ground.all()].find((x) => isResourceItem(x.item));
      if (g) {
        put(rt, g.schema);
        m.pickupItem(rt.id, g.schema.id);
      }
    } else if (r < 0.8) {
      const killer = alive.find((o) => o !== rt) ?? null;
      killPlayer(m, rt, killer, "rifle");
      broken += (rt.exitReport?.resBroken ?? []).reduce((s, b) => s + b.seqs.length, 0);
    } else if (r < 0.9) {
      wall.t += 4 * MIN;
      m.step(SERVER_TICK_MS);
    } else {
      extractPlayer(m, rt);
      out += (rt.exitReport?.resources ?? []).reduce((s, x) => s + x.seqs.length, 0);
    }
    m.drainEvents();
    expired = m.resEvents.expired.reduce((s, e) => s + e.seqs.length, 0);
    assert.equal(roomUnits(m), m.resEvents.book.units(), `step ${step}`);
    assert.equal(m.resEvents.book.units() + out + broken + expired, total, `step ${step}: in room + out + broken + expired = minted`);
  }
});

test("water: two of three valves captured by one side run rounds for its holders at its valves", () => {
  const { m, wall, startsAt } = tileMatch(T2, "waterworks");
  assert.equal(m.resEvents.apply(planOf(T2, "water", startsAt), startsAt - 10 * MIN), "applied");
  play(m, wall, 1_000, []);
  const valves = anchors(m, "waterworks", "valve");
  assert.equal(valves.length, RES_MECH.WATER.VALVES);
  const a = raider(m, "a1", "ga");
  const a2 = raider(m, "a2", "ga");
  put(a, valves[0]!);
  put(a2, valves[1]!);
  wall.t = startsAt + RES_EVENTS.KINDS.water.startMs;
  play(m, wall, 1_000, [a, a2]);
  for (const v of valves) clearGuards(m, v, RES_MECH.WATER.VALVE_R + 300);
  play(m, wall, RES_MECH.WATER.CAPTURE_MS + 2_000, [a, a2]);
  const aux = decodeEventAux(m.state.wev.get(RES_WEV_KEY)!.aux);
  assert.deepEqual(aux.v!.filter((x) => x === "GA").length, 2);
  play(m, wall, 31_000, [a, a2]);
  assert.equal(unitsOf(a) + unitsOf(a2), 2 * OIL.PER_HOLDER);
});

test("convoy: the truck drives the convoy path; at HP 0 it spills the crates, whose units are minted to the taker", () => {
  const { m, wall, startsAt } = tileMatch(T2, "convoy");
  assert.equal(m.resEvents.apply(planOf(T2, "convoy", startsAt), startsAt - 10 * MIN), "applied");
  play(m, wall, 1_000, []);
  wall.t = startsAt + RES_EVENTS.KINDS.convoy.startMs;
  play(m, wall, 1_000, []);
  const truck = m.allRuntimes().find((rt) => rt.nickname === "Supply truck")!;
  assert.ok(truck);
  const x0 = truck.pub.x;
  const y0 = truck.pub.y;
  play(m, wall, 10_000, []);
  assert.ok(Math.hypot(truck.pub.x - x0, truck.pub.y - y0) > 1_000, "it drives at CONVOY.SPEED_PX_S");
  const a = raider(m, "a1", "ga");
  // WP-10 (EVENT_OBJECT): the client draws the truck EVENT_OBJECT.truck.px long; a bullet passing hitR − 4 px from its
  // centre — well outside a body's PLAYER.RADIUS — still hits it.
  assert.equal(truck.eventObject, true);
  assert.equal(truck.hitR, EVENT_OBJECT.truck.hitR);
  const hp0 = truck.pub.hp;
  const off = EVENT_OBJECT.truck.hitR - 4;
  m.bullets.push({ owner: a, weapon: "rifle", x: truck.pub.x - 400, y: truck.pub.y + off, dx: 1, dy: 0, speed: 4_000, remaining: 800, damage: 20, rarity: 0, rewindMs: 0 });
  stepBullets(m, 200);
  assert.ok(truck.pub.hp < hp0, "the shot at the drawn truck lands");
  put(a, truck.pub);
  killPlayer(m, truck, a, "rifle");
  play(m, wall, 1_000, [a]);
  const crates = [...m.containers.targets.values()].filter((t) => /^kcv\d+$/.test(t.key));
  assert.equal(crates.length, RES_MECH.CONVOY.CRATES);
  const crate = crates[0]!;
  put(a, crate);
  assert.ok(m.openSearch(a.id, crate.key));
  play(m, wall, RES_MECH.CONVOY.SEARCH_MS + 8_000, [a]);
  m.invTakeAll(a.id);
  assert.ok(unitsOf(a) > 0);
  assert.equal(m.resEvents.minted, unitsOf(a));
  assert.deepEqual(m.resEvents.sent.mints.flatMap((x) => x.units.map((u) => u.seq)), Array.from({ length: unitsOf(a) }, (_, i) => i + 1));
});

test("objects: wrecks, terminals and openings add up to the cap (eventObjectUnits); a channel gives its object's units", () => {
  for (const [kind, tier] of [["scrap", 2], ["scrap", 4], ["crash", 3], ["crash", 4], ["vault", 3], ["vault", 4]] as const) {
    const parts = eventObjectUnits(kind, tier);
    assert.equal(parts.reduce((s, n) => s + n, 0), eventCapUnits(kind, tier), `${kind} T${tier}`);
  }
  const { m, wall, startsAt } = tileMatch(T3, "crash");
  assert.equal(m.resEvents.apply(planOf(T3, "crash", startsAt), startsAt - 10 * MIN), "applied");
  play(m, wall, 1_000, []);
  wall.t = startsAt + RES_EVENTS.KINDS.crash.startMs;
  const a = raider(m, "a1", "ga");
  const term = anchors(m, "crash", "terminal")[0]!;
  put(a, term);
  play(m, wall, 1_000, [a]);
  clearGuards(m, term, 2_000);
  assert.ok(m.interact(a.id));
  play(m, wall, RES_MECH.CRASH.HACK_MS + 1_000, [a]);
  // The terminal's fifth of the cap is minted to the hacker: what does not fit its bag falls at its feet.
  assert.equal(m.resEvents.minted, eventObjectUnits("crash", 3)[0]);
  assert.equal(roomUnits(m), eventObjectUnits("crash", 3)[0]);
});

test("the Chemist: the cases by side damage with the side quota; inside a side by damage", () => {
  const { m, wall, startsAt } = tileMatch(T4, "lab");
  assert.equal(m.resEvents.apply(planOf(T4, "lab", startsAt), startsAt - 10 * MIN), "applied");
  play(m, wall, 1_000, []);
  wall.t = startsAt + RES_EVENTS.KINDS.lab.startMs;
  play(m, wall, 1_000, []);
  const boss = m.allRuntimes().find((rt) => rt.nickname === "Chemist")!;
  assert.ok(boss);
  const a = raider(m, "a1", "ga");
  const b = raider(m, "b1", "gb");
  put(a, boss.pub);
  put(b, boss.pub);
  damagePlayer(m, boss, 900, a, "rifle", boss.pub.x, boss.pub.y);
  damagePlayer(m, boss, 300, b, "rifle", boss.pub.x, boss.pub.y);
  play(m, wall, 1_000, [a, b]);
  const cap = eventCapUnits("lab", 4);
  // ga's 75 % would be 300 cases, its quota is 200 (half the cap of 400): the excess goes to gb.
  assert.equal(m.resEvents.sideUnits.get("ga"), sideQuotaUnits(cap));
  assert.equal(m.resEvents.sideUnits.get("gb"), cap - sideQuotaUnits(cap));
  assert.ok(!a.bossHits?.length, "no boss points for the Chemist");
});

test("the Chemist: a damager who died before the kill takes no cases — his share goes to the sides still in the room", () => {
  const { m, wall, startsAt } = tileMatch(T4, "lab");
  assert.equal(m.resEvents.apply(planOf(T4, "lab", startsAt), startsAt - 10 * MIN), "applied");
  play(m, wall, 1_000, []);
  wall.t = startsAt + RES_EVENTS.KINDS.lab.startMs;
  play(m, wall, 1_000, []);
  const boss = m.allRuntimes().find((rt) => rt.nickname === "Chemist")!;
  const a = raider(m, "a1", "ga");
  const b = raider(m, "b1", "gb");
  const c = raider(m, "c1", "gc");
  for (const rt of [a, b, c]) put(rt, boss.pub);
  damagePlayer(m, boss, 240, c, "rifle", boss.pub.x, boss.pub.y);
  damagePlayer(m, boss, 360, b, "rifle", boss.pub.x, boss.pub.y);
  // c is shot dead by someone else before the Chemist falls.
  killPlayer(m, c, null, "");
  play(m, wall, 1_000, [a, b]);
  damagePlayer(m, boss, 600, a, "rifle", boss.pub.x, boss.pub.y);
  play(m, wall, 1_000, [a, b]);
  assert.equal(boss.pub.alive, false);
  const cap = eventCapUnits("lab", 4);
  assert.equal(m.resEvents.sideUnits.get("gc") ?? 0, 0, "the dead damager's side gets nothing");
  assert.equal(m.resEvents.minted, cap, "the whole cap goes to the sides still in the room");
  assert.equal((m.resEvents.sideUnits.get("ga") ?? 0) + (m.resEvents.sideUnits.get("gb") ?? 0), cap);
  assert.ok(![...m.resEvents.book.all()].some((l) => l.carrier.user === "c1" && l.seqs.length > 0), "no lot in the dead raider's name");
});

test("an event tile: at most one airdrop, away from the yard and the event's start (HW §9.10)", () => {
  const { m, startsAt } = tileMatch(T4, "oilfield", { worldEvents: true });
  m.resEvents.apply(planOf(T4, "oil", startsAt), startsAt - 10 * MIN);
  assert.ok(m.worldEvents.drops.length <= RES_MECH.EVENT_TILE_AIRDROP.MAX);
  for (const d of m.worldEvents.drops) {
    const s = RES_EVENTS.KINDS.oil.startMs;
    assert.ok(d.plan.landAt < s - RES_MECH.EVENT_TILE_AIRDROP.QUIET_BEFORE_MS || d.plan.landAt > s + RES_MECH.EVENT_TILE_AIRDROP.QUIET_AFTER_MS);
  }
  assert.equal(clearOfYard(m.map.site!.rect.x - 10, m.map.site!.rect.y, m.map.site!.rect), false);
});

test("NPC worst case on T4 with an event: posts, respawns, the event's NPCs and the humans stay ≤ 448 runtimes", () => {
  const { m, wall, startsAt } = tileMatch(T4, "oilfield");
  m.resEvents.apply(planOf(T4, "oil", startsAt), startsAt - 10 * MIN);
  play(m, wall, 1_000, []);
  const t = NPC_TILE.TIERS[4];
  const humans: PlayerRuntime[] = [];
  for (let k = 0; m.runtimesLeft() > t.humanReserve - 10 && k < 400; k++) humans.push(raider(m, `h${k}`, `s${k}`));
  // The reinforcement and every respawn try to come: the caps hold.
  wall.t = startsAt + 5 * MIN;
  play(m, wall, 1_000, humans);
  const pump = anchors(m, "oilfield", "pump")[0]!;
  for (const h of humans.slice(0, 8)) put(h, pump);
  clearGuards(m, pump);
  play(m, wall, 20 * MIN, humans, 2_000);
  let alive = 0;
  for (const rt of m.allRuntimes()) if (rt.pub.alive) alive++;
  assert.ok(alive <= NPC_TILE.RUNTIMES - NPC_TILE.RUNTIME_HEADROOM, `${alive} alive runtimes`);
  const npcs = m.allRuntimes().filter((rt) => rt.isNpc && rt.pub.alive).length;
  assert.ok(npcs <= t.npcCap, `${npcs} NPCs alive`);
});

// ---------------------------------------------------------------- WP-10 continued: the mechanics the first pass left out

const privateOf = (m: Match) => m.resEvents as unknown as { eventSpawned: number; vault: { drill: PlayerRuntime | null; openings: number; drillFrom: number } | null };

/** The pump of a T-tier oil event, active, its garrison cleared, with `crew` holding (one side each list). */
function activePump(key: string, sides: ReadonlyArray<readonly [string, number]>): { m: Match; wall: WallClock; startsAt: number; pump: { x: number; y: number }; crews: PlayerRuntime[][] } {
  const { m, wall, startsAt } = tileMatch(key, "oilfield");
  m.resEvents.apply(planOf(key, "oil", startsAt), startsAt - 10 * MIN);
  play(m, wall, 1_000, []);
  const pump = anchors(m, "oilfield", "pump")[0]!;
  const crews = sides.map(([side, n]) => Array.from({ length: n }, (_, k) => raider(m, `${side}u${k}`, side)));
  for (const c of crews) for (const rt of c) put(rt, pump);
  wall.t = startsAt + 5 * MIN;
  play(m, wall, 1_000, crews.flat());
  clearGuards(m, pump);
  return { m, wall, startsAt, pump, crews };
}

test("OIL.SPOTLIGHT: after 20 s of contest, every 10 s, the holders through the fog to everyone in the zone + 800 px — not farther, not oneself", () => {
  const { m, wall, pump, crews } = activePump(T3, [["ga", 1], ["gb", 1]]);
  const [a, b] = [crews[0]![0]!, crews[1]![0]!];
  put(b, { x: pump.x + 200, y: pump.y });
  const near = raider(m, "near", "gn");
  const far = raider(m, "far", "gf");
  put(near, { x: pump.x + OIL.ZONE_R + OIL.SPOTLIGHT.RADIUS_PX - 50, y: pump.y });
  put(far, { x: pump.x + OIL.ZONE_R + OIL.SPOTLIGHT.RADIUS_PX + 200, y: pump.y });
  const all = [a, b, near, far];
  const first = play(m, wall, OIL.SPOTLIGHT.AFTER_MS - 3_000, all);
  assert.equal(m.state.wev.get(RES_WEV_KEY)!.ctl, KOTH_CTL.CONTESTED);
  assert.equal(first.filter((e) => e.type === "spotlight").length, 0, "not before AFTER_MS");
  const evs = play(m, wall, 2 * OIL.SPOTLIGHT.EVERY_MS + 4_000, all).filter((e): e is Extract<MatchEvent, { type: "spotlight" }> => e.type === "spotlight");
  const to = (rt: PlayerRuntime) => evs.filter((e) => e.to === rt.rosterIndex);
  assert.equal(to(near).length, 3, "at AFTER_MS, then every EVERY_MS");
  assert.equal(to(far).length, 0, "beyond the zone + RADIUS_PX");
  assert.deepEqual(to(near)[0]!.pts, [Math.round(a.pub.x), Math.round(a.pub.y), Math.round(b.pub.x), Math.round(b.pub.y)]);
  assert.deepEqual(to(a)[0]!.pts, [Math.round(b.pub.x), Math.round(b.pub.y)], "a holder sees the others, not himself");
  // The contest ends (b leaves): no more spotlights; a new contest waits AFTER_MS again.
  put(b, { x: pump.x + 3_000, y: pump.y });
  const quiet = play(m, wall, OIL.SPOTLIGHT.EVERY_MS + 2_000, all).filter((e) => e.type === "spotlight");
  assert.equal(quiet.length, 0);
});

test("OIL.NOISE_PX: the running pump is a world sound heard 3 000 px away, every NOISE_EVERY_MS; a contested one is silent", () => {
  const { m, wall, pump, crews } = activePump(T2, [["ga", 2]]);
  const evs = play(m, wall, 10_000, crews.flat());
  const pumps = evs.filter((e): e is Extract<MatchEvent, { type: "sound" }> => e.type === "sound" && e.kind === SoundKind.extract && e.variant === OIL.PUMP_SOUND_VARIANT);
  assert.ok(pumps.length >= 3 && pumps.length <= 5, `${pumps.length} pump noises in 10 s`);
  for (const p of pumps) {
    assert.equal(p.src, -1, "a world sound: never pinned to a holder");
    assert.equal(Math.round(p.radius), OIL.NOISE_PX);
    assert.deepEqual([p.x, p.y], [pump.x, pump.y]);
  }
  const b = raider(m, "b1", "gb");
  put(b, pump);
  play(m, wall, 3_000, [...crews.flat(), b]);
  const contested = play(m, wall, 6_000, [...crews.flat(), b]).filter((e) => e.type === "sound" && e.kind === SoundKind.extract && e.variant === OIL.PUMP_SOUND_VARIANT);
  assert.equal(contested.length, 0);
});

test("the oil reinforcement comes from the hex edge nearest the yard — not from its gate, not from the yard's rim", () => {
  const { m, wall, pump, crews } = activePump(T2, [["ga", 4]]);
  const before = privateOf(m).eventSpawned;
  const npcs0 = new Set(m.allRuntimes().filter((rt) => rt.isNpc));
  // T2: cap 200, a side's quota 100 = REINFORCE_AT of the cap — 13 rounds of 8.
  play(m, wall, 13 * OIL.ROUND_MS + 2_000, crews.flat());
  assert.ok(m.resEvents.minted >= m.resEvents.cap * OIL.REINFORCE_AT);
  const fresh = m.allRuntimes().filter((rt) => rt.isNpc && !npcs0.has(rt));
  assert.equal(privateOf(m).eventSpawned - before, OIL.REINFORCE[2]);
  assert.equal(fresh.length, OIL.REINFORCE[2]);
  const edge = hexNearestEdge(pump.x, pump.y);
  const gate = HEX_EDGE_FRAMES[edge]!;
  for (const rt of fresh) {
    // Spawned at hexEdgePoints (they may have walked a little toward the pump since).
    const p = m.npcs.info(rt)?.anchor ?? rt.pub;
    assert.ok(hexDepth(p.x, p.y) < 900, `${Math.round(hexDepth(p.x, p.y))} px from the hex edge`);
    assert.ok(Math.hypot(p.x - gate.gx, p.y - gate.gy) > 1_500, "away from the edge's gate");
    assert.equal(clearOfYard(p.x, p.y, m.map.site!.rect), true, "outside the yard");
  }
  for (const p of m.resEvents.hexEdgePoints(6)) assert.ok(hexDepth(p.x, p.y) >= 0 && hexDepth(p.x, p.y) < 700);
});

test("water: the single wave of WATER.WAVE comes once, when a side first holds two valves", () => {
  const { m, wall, startsAt } = tileMatch(T2, "waterworks");
  m.resEvents.apply(planOf(T2, "water", startsAt), startsAt - 10 * MIN);
  play(m, wall, 1_000, []);
  const valves = anchors(m, "waterworks", "valve");
  const [a, a2] = [raider(m, "a1", "ga"), raider(m, "a2", "ga")];
  put(a, valves[0]!);
  put(a2, valves[1]!);
  wall.t = startsAt + RES_EVENTS.KINDS.water.startMs;
  play(m, wall, 1_000, [a, a2]);
  for (const v of valves) clearGuards(m, v, RES_MECH.WATER.VALVE_R + 300);
  const spawned0 = privateOf(m).eventSpawned;
  play(m, wall, RES_MECH.WATER.CAPTURE_MS - 2_000, [a, a2]);
  assert.equal(privateOf(m).eventSpawned, spawned0, "no wave before two valves are held");
  play(m, wall, 4_000, [a, a2]);
  assert.equal(privateOf(m).eventSpawned - spawned0, RES_MECH.WATER.WAVE);
  play(m, wall, 2 * 31_000, [a, a2]);
  assert.equal(privateOf(m).eventSpawned - spawned0, RES_MECH.WATER.WAVE, "one wave only");
  assert.ok(RES_MECH.WATER.NPC_PER_VALVE[2] * RES_MECH.WATER.VALVES + RES_MECH.WATER.WAVE <= RES_EVENTS.KINDS.water.npcMax);
});

test("scrap: each wave of wrecks brings SCRAP.NPC_PER_WAVE NPCs when it opens (start, +4, +8 min)", () => {
  const { m, wall, startsAt } = tileMatch(T4, "scrapyard");
  assert.equal(m.resEvents.apply(planOf(T4, "scrap", startsAt), startsAt - 10 * MIN), "applied");
  play(m, wall, 1_000, []);
  const garrison = privateOf(m).eventSpawned;
  assert.equal(garrison, RES_MECH.SCRAP.NPC[4]);
  const S = RES_MECH.SCRAP;
  wall.t = startsAt + RES_EVENTS.KINDS.scrap.startMs;
  play(m, wall, 1_000, []);
  assert.equal(privateOf(m).eventSpawned, garrison + S.NPC_PER_WAVE);
  play(m, wall, S.WAVE_AT_MS[1]!, [], 5_000);
  assert.equal(privateOf(m).eventSpawned, garrison + 2 * S.NPC_PER_WAVE);
  play(m, wall, S.WAVE_AT_MS[2]! - S.WAVE_AT_MS[1]!, [], 5_000);
  assert.equal(privateOf(m).eventSpawned, garrison + 3 * S.NPC_PER_WAVE);
  assert.equal(garrison + S.WAVE_AT_MS.length * S.NPC_PER_WAVE, RES_EVENTS.KINDS.scrap.npcMax, "T4: 8 + 3 × 2 = its npcMax");
});

test("crash: the scanner's Signal 0–5 within 1 200 px of an unhacked terminal, a personal notice on change; the hacked one goes quiet", () => {
  assert.equal(crashSignal(RES_MECH.CRASH.SCANNER_PX + 1), null);
  assert.equal(crashSignal(RES_MECH.CRASH.SCANNER_PX), 0);
  assert.equal(crashSignal(0), RES_MECH.CRASH.SIGNAL_MAX);
  const { m, wall, startsAt } = tileMatch(T3, "crash");
  m.resEvents.apply(planOf(T3, "crash", startsAt), startsAt - 10 * MIN);
  play(m, wall, 1_000, []);
  const terms = anchors(m, "crash", "terminal");
  const a = raider(m, "a1", "ga");
  // Far from every terminal.
  const far = { x: m.map.shape!.cx + 4_500, y: m.map.shape!.cy };
  put(a, far);
  wall.t = startsAt + RES_EVENTS.KINDS.crash.startMs;
  const sig = (evs: MatchEvent[]) => evs.flatMap((e) => (e.type === "res" && e.to === a.rosterIndex && e.msg.t === "res_sig" ? [e.msg.s] : []));
  assert.ok(terms.every((t) => Math.hypot(t.x - far.x, t.y - far.y) > RES_MECH.CRASH.SCANNER_PX));
  assert.deepEqual(sig(play(m, wall, 3_000, [a])), [], "out of range: nothing (−1 is the start)");
  put(a, { x: terms[0]!.x + 900, y: terms[0]!.y });
  const s1 = sig(play(m, wall, 2_000, [a]));
  assert.equal(s1.length, 1, "once, on the change");
  assert.ok(s1[0]! >= 1 && s1[0]! <= 2);
  put(a, terms[0]!);
  clearGuards(m, terms[0]!, 2_000);
  assert.equal(sig(play(m, wall, 2_000, [a]))[0], RES_MECH.CRASH.SIGNAL_MAX);
  assert.ok(m.interact(a.id));
  const hacked = sig(play(m, wall, RES_MECH.CRASH.HACK_MS + 3_000, [a]));
  assert.equal(m.resEvents.minted, eventObjectUnits("crash", 3)[0]);
  // Hacked: the next unhacked terminal decides (or none in range: −1).
  const next = terms.slice(1).reduce((best, t) => Math.min(best, Math.hypot(t.x - a.pub.x, t.y - a.pub.y)), Infinity);
  assert.equal(hacked.pop(), crashSignal(next) ?? -1);
});

test("the vault: plant 5 s, the drill drills alone 180 s (an event object of DRILL_HP), each opening fills a vault box; a broken drill loses the opening", () => {
  const { m, wall, startsAt } = tileMatch(T3, "vault");
  assert.equal(m.resEvents.apply(planOf(T3, "vault", startsAt), startsAt - 10 * MIN), "applied");
  play(m, wall, 1_000, []);
  const door = anchors(m, "vault", "drill")[0]!;
  const V = RES_MECH.VAULT;
  const a = raider(m, "a1", "ga");
  const b = raider(m, "b1", "gb");
  put(a, door);
  put(b, { x: door.x + 150, y: door.y });
  wall.t = startsAt + RES_EVENTS.KINDS.vault.startMs;
  play(m, wall, 1_000, [a, b]);
  clearGuards(m, door, 3_000);
  // The plant: F at the door, PLANT_MS; damage breaks it.
  assert.ok(m.interact(a.id));
  play(m, wall, 2_000, [a, b]);
  damagePlayer(m, a, 5, b, "rifle", a.pub.x, a.pub.y);
  play(m, wall, V.PLANT_MS, [a, b]);
  assert.equal(privateOf(m).vault!.drill, null, "interrupted: no drill");
  assert.ok(m.interact(a.id));
  play(m, wall, V.PLANT_MS + 1_000, [a, b]);
  const drill = privateOf(m).vault!.drill!;
  assert.ok(drill && drill.pub.alive && drill.eventObject);
  assert.equal(drill.pub.maxHp, V.DRILL_HP);
  // It drills alone: the planter walks off.
  put(a, { x: door.x + 2_000, y: door.y });
  play(m, wall, V.DRILL_MS + 1_000, [a, b], 2_000);
  const vault = privateOf(m).vault!;
  assert.equal(vault.openings, 1);
  const box = [...m.containers.targets.values()].find((t) => t.key === "kvb1")!;
  const share = eventObjectUnits("vault", 3)[0]!;
  assert.ok(box);
  assert.equal(box.items.reduce((s, it) => s + it.qty, 0), share, "a fifth of the cap in the box");
  assert.equal(m.resEvents.minted, 0, "minted on the take, not at the opening");
  assert.ok(decodeEventAux(m.state.wev.get(RES_WEV_KEY)!.aux).d! > 0, "the drill goes on with the next opening");
  // b breaks the drill: no kill credit, no body; the opening in progress is lost.
  const npcKills = b.stats.npcKills;
  damagePlayer(m, drill, 10_000, b, "rifle", drill.pub.x, drill.pub.y);
  assert.equal(drill.pub.alive, false);
  assert.equal(b.stats.npcKills, npcKills, "no XP for an event object");
  assert.equal(m.containers.corpseOf(drill.rosterIndex), undefined, "no body");
  play(m, wall, V.DRILL_MS, [a, b], 5_000);
  assert.equal(privateOf(m).vault!.openings, 1, "no drill, no opening");
  // b takes the box: its units are minted to the taker within his side's quota.
  put(b, box);
  assert.ok(m.openSearch(b.id, box.key));
  play(m, wall, V.SEARCH_MS + 8_000, [b]);
  m.invTakeAll(b.id);
  assert.equal(m.resEvents.minted, unitsOf(b));
  assert.ok(unitsOf(b) > 0 && unitsOf(b) <= share);
  // The same drill stands again at the next plant.
  put(a, door);
  assert.ok(m.interact(a.id));
  play(m, wall, V.PLANT_MS + 1_000, [a]);
  assert.equal(privateOf(m).vault!.drill, drill);
  assert.equal(drill.pub.alive, true);
  assert.equal(drill.pub.hp, V.DRILL_HP);
});

test("hot zones never run while the tile's resource event is ACTIVE: one running at the start is cut short", () => {
  const { m, wall, startsAt } = tileMatch(T2, "oilfield", { worldEvents: true });
  const hots = (m.worldEvents as unknown as { hots: Array<{ state: number; plan: { announceAt: number; startAt: number; endAt: number } }> }).hots;
  assert.ok(hots.length > 0);
  const h = hots[0]!;
  const s = RES_EVENTS.KINDS.oil.startMs;
  Object.assign(h.plan, { announceAt: s - 3 * MIN, startAt: s - 2 * MIN, endAt: s + 10 * MIN });
  m.resEvents.apply(planOf(T2, "oil", startsAt), startsAt - 10 * MIN);
  wall.t = startsAt + s - MIN;
  play(m, wall, 2_000, []);
  assert.equal(h.state, WEV_STATE.ACTIVE, "the hot zone runs before the event");
  wall.t = startsAt + s;
  const evs = play(m, wall, 2_000, []);
  assert.equal(m.resEvents.active, true);
  assert.equal(h.state, WEV_STATE.DONE, "cut short at the event's start");
  assert.ok(evs.some((e) => e.type === "wev" && e.ev === "hot_end"));
});

test("a raider who left his guild mid-session is a solo side from W's word on: he contests his former guild's pump", () => {
  const { m, wall, crews } = activePump(T2, [["ga", 2]]);
  play(m, wall, 31_000, crews.flat());
  assert.equal(m.state.wev.get(RES_WEV_KEY)!.ctl, KOTH_CTL.RUNNING);
  const leaver = crews[0]![1]!;
  assert.equal(makeSolo(leaver), true);
  assert.equal(makeSolo(leaver), false, "once");
  assert.equal(leaver.side, `u:${leaver.userId}`);
  assert.equal(leaver.guildId, null);
  play(m, wall, 3_000, crews.flat());
  assert.equal(m.state.wev.get(RES_WEV_KEY)!.ctl, KOTH_CTL.CONTESTED, "two sides in the zone now");
  // His next mint lot carries no guild (mg null): it never scores for anyone (HW §9.4).
  const prov = [...(m.resEvents.book as unknown as { lots: Map<string, { prov: { mg: string | null; mu: string } }> }).lots.values()].map((l) => l.prov);
  assert.ok(prov.every((p) => p.mu !== leaver.userId || p.mg === "ga"), "the units minted before stay as they were");
  // The assignment path: applyGuildLeft finds the runtime by its entry.
  const dir = { allRooms: () => [{ room: { match: m } }] } as unknown as Parameters<typeof applyGuildLeft>[0];
  const other = crews[0]![0]!;
  assert.equal(applyGuildLeft(dir, [other.entryId.toUpperCase()]), 1);
  assert.equal(other.side, `u:${other.userId}`);
});

test("event boss shares: every human's damage to the boss's HP life by bps; an HP reset starts a new book", () => {
  const { m, wall } = tileMatch(T3, "idle");
  assert.equal(m.startEventBoss("foreman"), true);
  const boss = m.eventBoss()!;
  const [a, b, c] = [raider(m, "a1", "ga"), raider(m, "b1", "gb"), raider(m, "c1", "gc")];
  for (const rt of [a, b, c]) put(rt, boss.pub);
  const hp = boss.pub.maxHp;
  // c hits first, then everyone walks away: no hits for BOSS_EVENT.RESET_AFTER_MS and nobody in the leash — full HP, a new book.
  damagePlayer(m, boss, hp * 0.2, c, "rifle", boss.pub.x, boss.pub.y);
  assert.equal(boss.bossDmg!.get(c)! > 0, true);
  for (const rt of [a, b, c]) put(rt, { x: boss.pub.x + 6_000, y: boss.pub.y });
  play(m, wall, BOSS_EVENT.RESET_AFTER_MS + 10_000, [a, b, c], 5_000);
  assert.equal(boss.pub.hp, boss.pub.maxHp);
  const book = (): Map<PlayerRuntime, number> | null | undefined => boss.bossDmg;
  assert.equal(book(), null, "the reset cleared the book");
  // The new life: a 3/4, b 1/4 of the damage (armor aside: the book counts the HP taken); b kills it.
  for (const rt of [a, b, c]) put(rt, boss.pub);
  const before = boss.pub.hp;
  damagePlayer(m, boss, before * 0.6, a, "rifle", boss.pub.x, boss.pub.y);
  const dmgA = book()!.get(a)!;
  damagePlayer(m, boss, dmgA / 3, b, "rifle", boss.pub.x, boss.pub.y);
  const dmgB = book()!.get(b)!;
  damagePlayer(m, boss, 1e9, a, "rifle", boss.pub.x, boss.pub.y);
  assert.equal(boss.pub.alive, false);
  const total = [...(book() ?? new Map<PlayerRuntime, number>()).values()].reduce((s, d) => s + d, 0);
  const bpsOf = (rt: PlayerRuntime) => rt.bossHits?.[0]?.dmgBps ?? 0;
  assert.equal(c.bossHits, undefined, "c's damage was in the old life");
  assert.equal(bpsOf(b), Math.round((10_000 * dmgB) / total));
  assert.equal(bpsOf(a), Math.round((10_000 * (total - dmgB)) / total));
  assert.ok(Math.abs(bpsOf(a) + bpsOf(b) - 10_000) <= 1);
});

test("the book's equation with hops between rooms, deaths, drops, expiry, extracts and a wipe or a crash of the other room", () => {
  for (const ending of ["wipe", "crash"] as const) {
    const { m: a, wall, startsAt } = tileMatch(T2, "oilfield");
    a.resEvents.apply(planOf(T2, "oil", startsAt), startsAt - 10 * MIN);
    play(a, wall, 1_000, []);
    const pump = anchors(a, "oilfield", "pump")[0]!;
    const crew = Array.from({ length: 8 }, (_, k) => raider(a, `p${ending}${k}`, k < 4 ? "ga" : "gb"));
    for (const rt of crew.slice(0, 4)) put(rt, pump);
    for (const rt of crew.slice(4)) put(rt, { x: pump.x + 2_500, y: pump.y });
    wall.t = startsAt + 5 * MIN;
    play(a, wall, 1_000, crew);
    clearGuards(a, pump);
    play(a, wall, 5 * 30_000 + 1_000, crew);
    const minted = a.resEvents.minted;
    assert.ok(minted > 0);
    const { m: b, wall: wb } = tileMatch(T3, "idle");
    wb.t = wall.t;
    b.step(SERVER_TICK_MS);
    const rooms = [a, b];
    const where = new Map<string, { m: Match; rt: PlayerRuntime }>(crew.map((rt) => [rt.userId!, { m: a, rt }]));
    const rnd = mulberry32(ending === "wipe" ? 77 : 78);
    let out = 0;
    let broken = 0;
    let gone = 0;
    let hops = 0;
    let bGone = false;
    const expiredOf = (m: Match) => m.resEvents.expired.reduce((s, e) => s + e.seqs.length, 0);
    const check = (step: number | string) => {
      for (const m of rooms) assert.equal(roomUnits(m), m.resEvents.book.units(), `step ${step}: the room holds its book`);
      const inRooms = rooms.reduce((s, m) => s + m.resEvents.book.units(), 0);
      assert.equal(inRooms + out + broken + gone + expiredOf(a) + expiredOf(b), minted, `step ${step}: rooms + out + broken + gone + expired = minted`);
    };
    for (let step = 0; step < 240; step++) {
      const live = [...where.values()].filter((x) => x.rt.pub.alive && !x.rt.exitReport && !x.m.ended);
      if (live.length === 0) break;
      const { m, rt } = live[Math.floor(rnd() * live.length)]!;
      const r = rnd();
      if (r < 0.22) {
        const c = carriedItems(rt).find((x) => isResourceItem(x.item));
        if (c) m.invDrop(rt.id, { key: c.key, uid: "", def: c.item.def, qty: Math.max(1, Math.floor(c.item.qty / 2)) });
      } else if (r < 0.42) {
        const g = [...m.ground.all()].find((x) => isResourceItem(x.item));
        if (g) {
          put(rt, g.schema);
          m.pickupItem(rt.id, g.schema.id);
        }
      } else if (r < 0.72 && !bGone) {
        // A hop to the other room: the snapshot's stacks by seq, the transfer, the arrival (W moved them at the commit).
        const to = m === a ? b : a;
        const snap = m.hopSnapshot(rt, `hop-${ending}-${step}`, 0);
        m.transferOut(rt, { ticket: {} as never, toMatch: to.state.matchId, roomId: "r", hostPath: "", tileKey: to.tile!.key, mapId: "x", mapHash: "y" });
        const nrt = to.arriveHuman(snap);
        nrt.connected = true;
        where.set(rt.userId!, { m: to, rt: nrt });
        hops++;
      } else if (r < 0.79) {
        const killer = live.find((o) => o.m === m && o.rt !== rt)?.rt ?? null;
        killPlayer(m, rt, killer, "rifle");
        broken += (rt.exitReport?.resBroken ?? []).reduce((s, x) => s + x.seqs.length, 0);
      } else if (r < 0.9) {
        wall.t += 4 * MIN;
        wb.t = wall.t;
        for (const x of rooms) if (!x.ended) x.step(SERVER_TICK_MS);
      } else {
        extractPlayer(m, rt);
        out += (rt.exitReport?.resources ?? []).reduce((s, x) => s + x.seqs.length, 0);
      }
      for (const x of rooms) x.drainEvents();
      check(step);
      if (hops >= 8 && rooms.includes(b) && [...where.values()].some((x) => x.m === b)) {
        // The other room ends: a wipe (its units are MIA at W's applyEnd) or a crash (void-orphans voids them). Either
        // way they leave the book's world at once: counted as gone, and nobody hops there any more.
        const left = b.resEvents.book.units();
        if (ending === "wipe") b.wipe();
        bGone = true;
        gone += left;
        rooms.splice(rooms.indexOf(b), 1);
        for (const [u, x] of where) if (x.m === b) where.delete(u);
        check("end of B");
      }
    }
    assert.ok(hops >= 8, `${hops} hops`);
    assert.ok(!rooms.includes(b), "the other room ended mid-run");
  }
});

test("NPC worst case on T4 with the heaviest event (the vault: npcMax 28 and its drill): ≤ 448 runtimes, the NPC cap holds", () => {
  const { m, wall, startsAt } = tileMatch(T4, "vault");
  assert.equal(m.resEvents.apply(planOf(T4, "vault", startsAt), startsAt - 10 * MIN), "applied");
  play(m, wall, 1_000, []);
  assert.equal(RES_EVENTS.KINDS.vault.npcMax, Math.max(...RES_EVENT_KIND_LIST.map((k) => RES_EVENTS.KINDS[k].npcMax)));
  const t = NPC_TILE.TIERS[4];
  const humans: PlayerRuntime[] = [];
  for (let k = 0; m.runtimesLeft() > t.humanReserve - 10 && k < 400; k++) humans.push(raider(m, `v${k}`, `s${k}`));
  wall.t = startsAt + RES_EVENTS.KINDS.vault.startMs;
  play(m, wall, 1_000, humans);
  const door = anchors(m, "vault", "drill")[0]!;
  const planter = humans[0]!;
  put(planter, door);
  clearGuards(m, door, 3_000);
  assert.ok(m.interact(planter.id));
  play(m, wall, RES_MECH.VAULT.PLANT_MS + 1_000, humans);
  // Five openings and their alarm waves; every respawn tries to come.
  play(m, wall, RES_MECH.VAULT.OPENINGS * RES_MECH.VAULT.DRILL_MS + 10_000, humans, 2_000);
  assert.equal(privateOf(m).vault!.openings, RES_MECH.VAULT.OPENINGS);
  assert.ok(privateOf(m).eventSpawned <= RES_EVENTS.KINDS.vault.npcMax);
  let alive = 0;
  for (const rt of m.allRuntimes()) if (rt.pub.alive) alive++;
  assert.ok(alive <= NPC_TILE.RUNTIMES - NPC_TILE.RUNTIME_HEADROOM, `${alive} alive runtimes`);
  const npcs = m.allRuntimes().filter((rt) => rt.isNpc && rt.pub.alive).length;
  assert.ok(npcs <= t.npcCap, `${npcs} NPCs alive`);
  assert.ok(m.allRuntimes().length <= NPC_TILE.RUNTIMES, `${m.allRuntimes().length} runtimes used`);
});

test("cap readings: \"units\" (in force) and \"bp\" give the same oil and water; the object splits and the host bound follow the plan's cap", () => {
  assert.equal(RES_EVENTS.CAP_MODE, "units");
  for (const tier of [2, 3, 4] as const) {
    assert.equal(eventCapUnits("oil", tier, "bp"), eventCapUnits("oil", tier, "units"));
    assert.equal(eventCapUnits("convoy", tier, "units"), tier === 4 ? 0 : RES_EVENTS.TIER_CAP[tier]);
  }
  for (const [kind, tier] of [["scrap", 2], ["scrap", 4], ["crash", 4], ["vault", 4], ["convoy", 3]] as const) {
    const cap = eventCapUnits(kind, tier, "units");
    assert.equal(eventObjectUnits(kind, tier, cap).reduce((s, n) => s + n, 0), cap, `${kind} T${tier} units`);
  }
  // A plan runs with its own cap on the host (bounded by eventCapMax, never more): one written under "units" — 300
  // crates on T3 — and an older one written under "bp" (150).
  const { m, startsAt } = tileMatch(T3, "convoy");
  const plan = { ...planOf(T3, "convoy", startsAt), cap: eventCapUnits("convoy", 3, "units") };
  assert.equal(m.resEvents.apply(plan, startsAt - 10 * MIN), "applied");
  assert.equal(m.resEvents.cap, 300);
  const { m: m3, startsAt: s3 } = tileMatch(T3, "convoy");
  m3.resEvents.apply({ ...planOf(T3, "convoy", s3), cap: eventCapUnits("convoy", 3, "bp") }, s3 - 10 * MIN);
  assert.equal(m3.resEvents.cap, 150);
  const { m: m2, startsAt: s2 } = tileMatch(T3, "convoy");
  m2.resEvents.apply({ ...planOf(T3, "convoy", s2), cap: 10_000 }, s2 - 10 * MIN);
  assert.equal(m2.resEvents.cap, 300, "a plan over either reading's cap is bounded");
});
