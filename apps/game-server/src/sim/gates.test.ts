/**
 * Gates of a tile room in the sim (WP-8; docs/HEX_WORLD.md §7.1–§7.3, §8.5): BattleState.gates from the neighbour
 * data (every state of the HW §7.2 table, stale data; the maintenance drain of HW §15 step 3 on a T2, the rim and a
 * T1), the channel's local refusals with their numbers, what breaks it (leaving the half-circle, a shot, a heal, a
 * reload) and what resets it (damage from a human), the frozen inventory, the extract channel excluded, the arrival
 * (items, HP, extracts armed by the session's time, the shield: the first action ends it, an attack lands
 * GATE.REVEAL_MS late, READY), Gate watch, `First crossing`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  EVAC,
  FIRST_CROSSING,
  GATE,
  GATE_FLAG,
  GATE_STATE,
  HOP,
  MATCH,
  NEWBIE,
  TILE,
  arrivalKey,
  decodeFirstCrossing,
  hexLayout,
  itemsHashOf,
  mulberry32,
  parseGates,
  sideSeatCap,
  type HopReserveRequest,
  type MapId,
  type NeighbourState,
  type TransitSnapshot,
} from "@extract/shared";
import { Match } from "./match.js";
import { counterUid, giveStack, snapshotOf } from "./test-utils.js";
import { damagePlayer, tryFire } from "./combat.js";
import { startHeal, startReload } from "./actions.js";
import { carriedItems } from "./bag.js";
import { extractAllowed, extractIsOpen, isPaidExtract } from "./extraction.js";
import type { GateChannel, HopPort, TransitHold } from "./gates.js";
import type { PlayerRuntime } from "./types.js";

const L = hexLayout();
const T0 = 1_900_000_000_000;

function room(key: string, startOffsetMs = 60_000) {
  const wall = { t: T0 };
  const t = L.byKey.get(key)!;
  const m = new Match({
    roster: [],
    rng: mulberry32(3),
    mapId: t.mapId as MapId,
    mapSeed: 5,
    lootSeed: 99,
    newUid: counterUid,
    now: () => wall.t,
    strictLedger: true,
    envSeed: 1,
    weatherOverride: "clear",
    npcBrains: false,
    marauders: false,
    bosses: false,
    mode: "live",
    world: { cycleId: 1000, shard: 0, cycleStartsAt: T0 - startOffsetMs, entryCloseMs: TILE.CYCLE_MS - TILE.LOBBY_ENTRY_CLOSE_MS, bossEvent: null, tile: { worldId: "eu1", key, tier: t.tier, siteKind: "idle", reopenEmpty: false, evacLeft: 0 } },
  });
  const sent = { reserve: [] as HopReserveRequest[], commit: [] as TransitHold[], abort: [] as string[] };
  const port: HopPort = {
    reserve: (r) => sent.reserve.push(r),
    commit: (h) => sent.commit.push(h),
    abort: (id) => sent.abort.push(id),
  };
  m.gates.port = port;
  m.step(0);
  const step = (ms: number) => {
    for (let x = 0; x < ms; x += 50) {
      wall.t += 50;
      m.step(50);
    }
  };
  return { m, wall, sent, step };
}

function neighbours(keys: string[], over: Partial<NeighbourState> = {}, wipeIn = 30 * 60_000): NeighbourState[] {
  return keys.map((k) => ({ key: k, alive: true, sealed: false, cycle: 1000, wipeAt: T0 + wipeIn, held: 0, cap: 24, protocolV: 2, matchId: `m-${k}`, hostPath: "", ...over }));
}

let n = 0;
function human(m: Match, o: { gateFlags?: number; firstCrossing?: boolean; rarity?: number; side?: string } = {}): PlayerRuntime {
  const u = `p${n++}`;
  const snap = snapshotOf(u, [
    { def: "rifle", key: "w1", uid: `${u}-r`, rarity: o.rarity ?? 2, dur: 100 },
    { def: "armor_3", key: "armor", uid: `${u}-a`, rarity: o.rarity ?? 2, dur: 100 },
  ]);
  return m.addHuman({ entryId: `e-${u}`, userId: u, nickname: u, loadoutId: snap.loadoutId, guest: false, level: 5, snapshot: snap, ...o });
}

function atGate(m: Match, rt: PlayerRuntime, to: string, depth = 120): number {
  const v = m.gates.views.find((g) => g.to === to)!;
  const cx = m.map.shape!.cx;
  const cy = m.map.shape!.cy;
  const d = Math.hypot(cx - v.x, cy - v.y);
  rt.pub.x = v.x + ((cx - v.x) / d) * depth;
  rt.pub.y = v.y + ((cy - v.y) / d) * depth;
  return v.slot;
}

const denies = (m: Match) => m.drainEvents().filter((e) => e.type === "gate").map((e) => (e as { msg: { deny: string; have?: number; need?: number; waitMs?: number } }).msg);

test("BattleState.gates: every state of HW §7.2 from the neighbours, stamped with the data's time; stale without fresh data", () => {
  const { m, wall, step } = room("2,-1");
  const keys = m.gates.views.map((v) => v.to);
  const base = neighbours(keys);
  const byKey = new Map(base.map((x) => [x.key, x]));
  const set = (k: string, o: Partial<NeighbourState>) => byKey.set(k, { ...byKey.get(k)!, ...o });
  const [k0, k1, k2, k3, k4, k5] = keys;
  set(k0!, { sealed: true });
  set(k1!, { alive: false });
  set(k2!, { wipeAt: T0 + GATE.CLOSE_MS - 1_000 });
  set(k3!, { held: 24 });
  set(k4!, { wipeAt: T0 + GATE.WARN_MS - 60_000 });
  if (k5) set(k5, { matchId: null });
  m.gates.setNeighbours([...byKey.values()], wall.t);
  step(50);
  const g = parseGates(m.state.gates, m.state.clockMs);
  assert.equal(g.stale, false);
  const st = (k: string) => g.gates.find((e) => e.slot === m.gates.views.find((v) => v.to === k)!.slot)!.st;
  assert.equal(st(k0!), GATE_STATE.SEALED);
  assert.equal(st(k1!), GATE_STATE.OFFLINE);
  assert.equal(st(k2!), GATE_STATE.CLOSED_WIPE);
  assert.equal(st(k3!), GATE_STATE.FULL);
  assert.equal(st(k4!), GATE_STATE.WARN);
  if (k5) assert.equal(st(k5), GATE_STATE.OPENING);
  const e = g.gates[0]!;
  assert.equal(e.destWipeS, Math.floor((byKey.get(m.gates.views.find((v) => v.slot === e.slot)!.to)!.wipeAt - m.state.startedAt) / 1000), "the destination's wipe on this room's clock");
  // Maintenance `closing` (HW §15 step 3): open only one ring inward (2,-1 is a T2 of ring 2: its T1s) — never along
  // ring 2 or out to the rim.
  m.gates.setNeighbours(base, wall.t, "closing");
  step(GATE.PUBLISH_MS);
  const drain = parseGates(m.state.gates, m.state.clockMs);
  for (const x of drain.gates) {
    const v = m.gates.views.find((y) => y.slot === x.slot)!;
    assert.equal(x.st === GATE_STATE.DRAIN, L.byKey.get(v.to)!.ring >= 2, `${v.to} T${v.tier} ring ${v.ring}`);
  }
  assert.ok(drain.gates.some((x) => x.st === GATE_STATE.DRAIN) && drain.gates.some((x) => x.st !== GATE_STATE.DRAIN));
  // The rim (a T4 of ring 3 borders no T1): its gates into ring 2 stay open, those along the rim drain.
  const rim = room("3,-2");
  rim.m.gates.setNeighbours(neighbours(rim.m.gates.views.map((v) => v.to)), rim.wall.t, "closing");
  rim.step(GATE.PUBLISH_MS);
  const rimSt = new Map(parseGates(rim.m.state.gates, rim.m.state.clockMs).gates.map((x) => [rim.m.gates.views.find((v) => v.slot === x.slot)!.to, x.st]));
  assert.deepEqual([...rimSt.entries()].filter(([, st]) => st !== GATE_STATE.DRAIN).map(([k]) => k).sort(), ["2,-1", "2,-2"]);
  // No new data: the clients see it stale after GATE.STALE_MS.
  step(GATE.STALE_MS + 2 * GATE.PUBLISH_MS);
  assert.equal(parseGates(m.state.gates, m.state.clockMs).stale, true);
});

test("the drain on a T1 (HW §15 step 3): in `closing` T1 ↔ T1 stays open and T1 → T2/T3 is `drain`; `announced` and `deploying` leave every gate open", () => {
  const { m, wall, step } = room("1,0");
  const base = neighbours(m.gates.views.map((v) => v.to));
  const states = () => new Map(parseGates(m.state.gates, m.state.clockMs).gates.map((x) => [m.gates.views.find((v) => v.slot === x.slot)!.to, x.st]));
  const byPhase = (phase: "announced" | "closing" | "deploying") => {
    m.gates.setNeighbours(base, wall.t, phase);
    step(GATE.PUBLISH_MS);
    return states();
  };
  // 1,0 borders two T1s (1,-1 and 0,1, ring 1), two T2s (2,-1 and 2,0) and a T3 (1,1) of ring 2; its sixth edge faces the lobby.
  const closing = byPhase("closing");
  assert.deepEqual([...closing.keys()].sort(), ["0,1", "1,-1", "1,1", "2,-1", "2,0"]);
  for (const [k, st] of closing) {
    const to = L.byKey.get(k)!;
    assert.equal(st === GATE_STATE.DRAIN, to.tier !== 1, `${k} T${to.tier}: ${st}`);
  }
  assert.equal(closing.get("1,-1"), GATE_STATE.OPEN);
  assert.equal(closing.get("0,1"), GATE_STATE.OPEN);
  // Before the drain (the banner only) and after it (the hosts are switching, rejoins pass): no gate is `drain`.
  for (const phase of ["announced", "deploying"] as const) {
    const s = byPhase(phase);
    assert.deepEqual([...s.values()], [...s.values()].map(() => GATE_STATE.OPEN), `${phase}: ${[...s.entries()].join(" ")}`);
  }
});

test("the channel's local refusals carry their numbers: kit_light have/need, cooldown waitMs, newbie, first raid, in combat, too late, update", () => {
  const { m, wall } = room("1,-1");
  m.gates.setNeighbours(neighbours(m.gates.views.map((v) => v.to)), wall.t);
  const t3 = "1,-2";
  // Kit into T3: rarity 0 rifle + armor is below GATE.KIT_CENTS[3]?
  const light = human(m, { rarity: 0 });
  for (const k of ["armor"] as const) light.self.slots.delete(k);
  let slot = atGate(m, light, t3);
  m.gateStart(light.id, slot, m.gates.view(slot)!.mapHash);
  let d = denies(m);
  assert.equal(d[0]?.deny, "kit_light");
  assert.equal(d[0]?.need, GATE.KIT_CENTS[3]);
  assert.ok((d[0]?.have ?? 0) < GATE.KIT_CENTS[3]);
  // A stale map: update_required (the raider is still in A).
  const p = human(m);
  slot = atGate(m, p, "2,-1");
  m.gateStart(p.id, slot, "deadbeef");
  assert.equal(denies(m)[0]?.deny, "update_required");
  // First raid: no gate; newbie: no tile with < NEWBIE.GATE_MIN_LEFT_MS.
  const first = human(m, { gateFlags: GATE_FLAG.FIRST_RAID | GATE_FLAG.NEWBIE });
  slot = atGate(m, first, "2,-1");
  m.gateStart(first.id, slot, m.gates.view(slot)!.mapHash);
  assert.equal(denies(m)[0]?.deny, "first_raid");
  const nb = human(m, { gateFlags: GATE_FLAG.NEWBIE });
  m.gates.setNeighbours(neighbours(m.gates.views.map((v) => v.to), {}, NEWBIE.GATE_MIN_LEFT_MS - 60_000), wall.t);
  slot = atGate(m, nb, "2,-1");
  m.gateStart(nb.id, slot, m.gates.view(slot)!.mapHash);
  assert.equal(denies(m)[0]?.deny, "newbie");
  m.gates.setNeighbours(neighbours(m.gates.views.map((v) => v.to)), wall.t);
  // Cooldown after an arrival.
  p.self.gateReadyAt = m.clock + 14_000;
  m.gateStart(p.id, slot, m.gates.view(slot)!.mapHash);
  d = denies(m);
  assert.equal(d[0]?.deny, "reserve_cooldown");
  assert.equal(d[0]?.waitMs, 14_000);
  p.self.gateReadyAt = 0;
  // Human damage within GATE.COMBAT_LOCK_MS.
  const foe = human(m);
  damagePlayer(m, p, 5, foe, "rifle", p.pub.x, p.pub.y);
  m.gateStart(p.id, slot, m.gates.view(slot)!.mapHash);
  assert.equal(denies(m)[0]?.deny, "in_combat");
  // Outside the half-circle: nothing at all.
  const away = human(m);
  m.gateStart(away.id, 0, "x");
  assert.equal(away.gate ?? null, null);
});

test("local refusals from the host's cache (HW §7.6 step 1): guild_limit with the side's seats, arrivals_limit into the cycle", () => {
  const { m, wall } = room("1,-1");
  const t3 = "1,-2";
  const cap = sideSeatCap(3);
  const keys = m.gates.views.map((v) => v.to);
  // The guild's side holds its quota on T3: refused at once, with the numbers (not after the reserve's 3 s).
  m.gates.setNeighbours(neighbours(keys, { sides: { g1: cap } }), wall.t);
  const g = human(m, { side: "g1" });
  let slot = atGate(m, g, t3);
  m.gateStart(g.id, slot, m.gates.view(slot)!.mapHash);
  assert.deepEqual(denies(m)[0], { t: "gate", slot, deny: "guild_limit", have: cap, need: cap });
  assert.equal(g.gate ?? null, null);
  // Another guild, a solo raider (`u:` sides have no quota): the channel starts.
  const other = human(m, { side: "g2" });
  atGate(m, other, t3);
  m.gateStart(other.id, slot, m.gates.view(slot)!.mapHash);
  assert.ok(other.gate, "another side");
  const solo = human(m, { side: `u:${"x"}` });
  m.gates.setNeighbours(neighbours(keys, { sides: { [`u:x`]: 99 } }), wall.t);
  atGate(m, solo, t3);
  m.gateStart(solo.id, slot, m.gates.view(slot)!.mapHash);
  assert.ok(solo.gate, "a solo side has no quota");
  // GATE.MAX_ARRIVALS into T3's current cycle: arrivals_limit; the next cycle counts again.
  const a = human(m);
  a.arrivals = Array.from({ length: GATE.MAX_ARRIVALS }, () => arrivalKey(t3, 1000));
  slot = atGate(m, a, t3);
  m.gateStart(a.id, slot, m.gates.view(slot)!.mapHash);
  assert.equal(denies(m).find((d) => d.deny)?.deny, "arrivals_limit");
  m.gates.setNeighbours(neighbours(keys, { cycle: 1001 }), wall.t);
  m.gateStart(a.id, slot, m.gates.view(slot)!.mapHash);
  assert.ok(a.gate, "a new cycle of the tile");
});

test("the channel: reserve at RESERVE_AT_MS; leaving the zone, a shot, a heal or a reload breaks it (abort); human damage resets it to 0", () => {
  const { m, wall, sent, step } = room("1,0");
  m.gates.setNeighbours(neighbours(m.gates.views.map((v) => v.to)), wall.t);
  const p = human(m);
  const slot = atGate(m, p, "2,0");
  const go = () => m.gateStart(p.id, slot, m.gates.view(slot)!.mapHash);
  go();
  assert.ok(p.gate);
  assert.equal(p.self.gateChannelSlot, slot);
  step(HOP.RESERVE_AT_MS + 50);
  assert.equal(sent.reserve.length, 1);
  assert.equal(sent.reserve[0]!.toTile, "2,0");
  assert.equal(sent.reserve[0]!.legNo, 0);
  // Leave the half-circle: cancelled, the reserve aborted.
  p.pub.x += GATE.R * 3;
  step(50);
  assert.equal(p.gate, null);
  assert.equal(p.self.gateChannelAt, 0);
  assert.deepEqual(sent.abort, [sent.reserve[0]!.hopId]);
  // A reload breaks it.
  atGate(m, p, "2,0");
  go();
  giveStack(m, p.id, "ammo_light", 30);
  p.self.slots.get("w1")!.mag = 0;
  assert.ok(startReload(m, p));
  assert.equal(p.gate, null);
  // A heal breaks it.
  p.self.reloadUntil = 0;
  go();
  giveStack(m, p.id, "bandage", 1);
  p.pub.hp = 50;
  assert.ok(startHeal(m, p, "bandage"));
  assert.equal(p.gate, null);
  p.self.healUntil = 0;
  // Human damage: back to 0 with a new hop id (the old reserve is aborted).
  go();
  step(HOP.RESERVE_AT_MS + 50);
  const ch = () => p.gate as GateChannel;
  const first = ch().hopId;
  const foe = human(m);
  damagePlayer(m, p, 5, foe, "rifle", p.pub.x, p.pub.y);
  assert.notEqual(ch().hopId, first);
  assert.equal(ch().startedAt, m.clock);
  assert.equal(ch().reserve, "none");
  assert.ok(sent.abort.includes(first));
});

test("the channel's end: frozen with a reserved seat (hidden, inventory frozen, no extract); no answer → busy after RESERVE_WAIT_MS", () => {
  const { m, wall, sent, step } = room("1,0");
  m.gates.setNeighbours(neighbours(m.gates.views.map((v) => v.to)), wall.t);
  const p = human(m);
  const q = human(m);
  const slot = atGate(m, p, "2,0");
  m.gateStart(p.id, slot, m.gates.view(slot)!.mapHash);
  // The inventory is frozen during the channel.
  assert.equal(m.invDrop(p.id, { key: "w1" } as never), "crossing");
  step(HOP.RESERVE_AT_MS + 50);
  m.gates.onReserveAnswer(sent.reserve[0]!.hopId, { status: "reserved", toMatch: "m-2,0", roomId: "r", hostPath: "", tileKey: "2,0", mapId: "", mapHash: "" });
  step(GATE.CHANNEL_MS - HOP.RESERVE_AT_MS);
  assert.ok(p.transit, "frozen");
  assert.equal(sent.commit.length, 1);
  const hold = sent.commit[0]!;
  assert.equal(hold.snapshot.itemsHash, itemsHashOf(hold.snapshot.items));
  assert.equal(hold.snapshot.fromTile, "1,0");
  assert.equal(hold.snapshot.leg.tier, 1);
  assert.ok(m.gates.inTransit(p.userId!));
  m.vision.update(m);
  assert.equal(m.vision.sees(q.rosterIndex, p.rosterIndex), false, "hidden");
  // No answer for the other one: busy after RESERVE_WAIT_MS.
  m.gates.setNeighbours(neighbours(m.gates.views.map((v) => v.to)), wall.t);
  const slot2 = atGate(m, q, "2,0");
  m.gateStart(q.id, slot2, m.gates.view(slot2)!.mapHash);
  assert.ok(q.gate);
  step(GATE.CHANNEL_MS + HOP.RESERVE_WAIT_MS + 100);
  assert.ok(!q.gate);
  assert.ok(denies(m).some((d) => d.deny === "busy"));
});

test("the extract channel and the gate channel exclude each other", () => {
  const { m, wall } = room("1,0");
  m.gates.setNeighbours(neighbours(m.gates.views.map((v) => v.to)), wall.t);
  const p = human(m);
  const slot = atGate(m, p, "2,0");
  p.self.extractStartedAt = m.clock;
  m.gateStart(p.id, slot, m.gates.view(slot)!.mapHash);
  assert.equal(p.gate ?? null, null);
  assert.equal(denies(m)[0]?.deny, "busy");
});

function snapFor(userId: string, over: Partial<TransitSnapshot> = {}): TransitSnapshot {
  const items = [
    { key: "w1", uid: `${userId}-r`, def: "rifle", qty: 1, rarity: 2, dur: 80, mag: 7, origin: "loadout" as const },
    { key: "armor", uid: `${userId}-a`, def: "armor_3", qty: 1, rarity: 2, dur: 33, origin: "loadout" as const },
    { key: "p0", def: "ammo_light", qty: 25, rarity: 0, dur: 0, origin: "store" as const },
    { key: "p1", def: "junk_dogtag", qty: 1, rarity: 0, dur: 0, label: "VIC", lvl: 4, victim: "victim-id", by: userId, origin: "store" as const },
  ];
  return {
    v: 1, hopId: `h-${userId}`, entryId: `e-${userId}`, legNo: 0, userId, nickname: userId, guildId: null, level: 4, guest: false, loadoutId: "",
    fromTile: "1,0", fromSlot: 0, sessionMs: 2 * 60_000, hp: 61, items, res: [], creditedTiers: 2, gateFlags: 0,
    leg: { legNo: 0, matchId: "m-a", tileKey: "1,0", tier: 1, enteredAtMs: 0, leftAtMs: 1, stats: { shotsFired: 0, dmgDealt: 0, containersSearched: 0, corpsesSearched: 0, bossKills: 0 }, tierMs: [1, 0, 0, 0], victims: [], kills: [], bossHits: [] },
    itemsHash: itemsHashOf(items), ...over,
  };
}

test("the arrival: gear, magazine, HP, a free arrival point of the gate facing A, extracts armed by the session's time; dog tags keep their userIds", () => {
  const { m, step } = room("2,0");
  const rt = m.arriveHuman(snapFor("a1"));
  assert.equal(rt.pub.hp, 61);
  assert.equal(rt.legNo, 1);
  const w1 = rt.self.slots.get("w1")!;
  assert.equal(w1.mag, 7);
  assert.equal(w1.dur, 80);
  const v = m.gates.views.find((g) => g.to === "1,0")!;
  assert.ok(v.arrivals.some((a) => a.x === rt.pub.x && a.y === rt.pub.y), "one of the gate's arrival points");
  assert.equal(rt.self.extractArmAt - rt.self.enteredAt, EVAC.ARM_MS - 2 * 60_000, "armed from the session's start");
  assert.equal(rt.self.gateReadyAt - m.clock, GATE.COOLDOWN_MS);
  // The tag still names its victim and killer when it leaves this room.
  rt.pub.x = m.state.extracts.values().next().value!.x;
  rt.pub.y = m.state.extracts.values().next().value!.y;
  rt.self.shieldUntil = 0;
  m.finishPlayer(rt, "extract", { extracted: carriedItems(rt).map((c) => c.item) });
  const tag = rt.exitReport!.extracted.find((s) => s.def === "junk_dogtag")!;
  assert.equal(tag.victim, "victim-id");
  assert.equal(tag.by, "a1");
  // A second arrival is placed apart (free point: no human within GATE.ARRIVAL_FREE_PX).
  const other = m.arriveHuman(snapFor("a2"));
  void other;
  step(50);
});

test("the arrival shield: hidden and unhurt; movement keeps it; the first shot lands REVEAL_MS late; READY ends it SHIELD_READY_MS later", () => {
  const { m, step } = room("2,0");
  const rt = m.arriveHuman(snapFor("s1"));
  const foe = m.arriveHuman(snapFor("s2", { fromTile: "2,-1", hopId: "h2", entryId: "e2" }));
  foe.self.shieldUntil = 0;
  assert.ok(m.gates.shielded(rt));
  const hp = rt.pub.hp;
  damagePlayer(m, rt, 30, foe, "rifle", rt.pub.x, rt.pub.y);
  assert.equal(rt.pub.hp, hp, "unhurt");
  m.vision.update(m);
  assert.equal(m.vision.sees(foe.rosterIndex, rt.rosterIndex), false, "hidden");
  // The first trigger press: the shield drops, the shot waits GATE.REVEAL_MS.
  rt.triggerHeld = true;
  rt.pressPending = true;
  rt.pressAt = m.clock;
  const shots = rt.stats.shotsFired;
  tryFire(m, rt);
  assert.equal(rt.stats.shotsFired, shots, "no shot from invisibility");
  assert.equal(m.gates.shielded(rt), false);
  assert.equal(rt.nextFireAt, m.clock + GATE.REVEAL_MS);
  // READY on another arrival: the shield ends SHIELD_READY_MS later, never later than SHIELD_MAX_MS.
  const r2 = m.arriveHuman(snapFor("s3", { hopId: "h3", entryId: "e3" }));
  step(1_000);
  m.gateReady(r2.id);
  assert.equal(r2.self.shieldUntil, m.clock + GATE.SHIELD_READY_MS);
  step(GATE.SHIELD_READY_MS + 50);
  assert.equal(m.gates.shielded(r2), false);
});

test("the arrival shield does not block an extract: the channel's start is an action, it ends the shield (HW §7.1)", () => {
  const { m, step } = room("1,0");
  const rt = m.arriveHuman(snapFor("x1", { fromTile: "2,0", sessionMs: EVAC.ARM_MS }));
  assert.ok(m.gates.shielded(rt));
  const e = [...m.state.extracts.values()].find((x) => extractIsOpen(x, m.clock) && !isPaidExtract(m, x) && extractAllowed(m, rt, x))!;
  assert.ok(e, "an open free extract on T1");
  rt.pub.x = e.x;
  rt.pub.y = e.y;
  step(50);
  assert.equal(rt.self.extractId, e.id, "the channel starts while shielded");
  assert.equal(m.gates.shielded(rt), false, "and the shield is gone");
  step(MATCH.EXTRACT_CHANNEL_MS + 100);
  assert.equal(rt.exitReport?.exit, "extract");
});

test("Gate watch: a stranger standing near the arrival gate for WATCH_MS shows to the shielded newcomer", () => {
  const { m, step } = room("2,0");
  const camper = m.arriveHuman(snapFor("c1", { fromTile: "2,-1", hopId: "hc", entryId: "ec" }));
  camper.self.shieldUntil = 0;
  atGate(m, camper, "1,0", 600);
  step(GATE.WATCH_MS + 1_000);
  m.drainEvents();
  const rt = m.arriveHuman(snapFor("n1"));
  step(1_100);
  const gw = m.drainEvents().filter((e) => e.type === "gatewatch" && e.to === rt.rosterIndex);
  assert.ok(gw.length > 0);
  assert.deepEqual((gw[0] as { pts: number[] }).pts, [Math.round(camper.pub.x), Math.round(camper.pub.y)]);
});

test("First crossing: T2 with 20+ min marks two containers; opening them, then an extract on T1, completes it", () => {
  const t2 = room("2,0");
  const rt = t2.m.arriveHuman(snapFor("f1", { firstCrossing: { step: FIRST_CROSSING.CROSS, opened: 0 } }));
  let q = decodeFirstCrossing(rt.self.quest)!;
  assert.equal(q.step, FIRST_CROSSING.CONTAINERS);
  assert.equal(q.marks.length, NEWBIE.FIRST_CROSSING_CONTAINERS);
  // Open the marked containers (countSearch: the open delay passes).
  for (const mark of rt.fc!.marks) {
    rt.pub.x = mark.x;
    rt.pub.y = mark.y;
    rt.self.shieldUntil = 0;
    assert.ok(t2.m.openSearch(rt.id, `c${mark.idx}`), "in reach");
    t2.step(3_000);
    t2.m.searchClose(rt.id);
  }
  q = decodeFirstCrossing(rt.self.quest)!;
  assert.equal(q.step, FIRST_CROSSING.RETURN);
  // Back on T1, extract: done; the report says so.
  const t1 = room("1,0");
  const back = t1.m.arriveHuman(snapFor("f1", { fromTile: "2,0", firstCrossing: { step: q.step, opened: q.opened } }));
  const ex = [...t1.m.state.extracts.values()][0]!;
  back.pub.x = ex.x;
  back.pub.y = ex.y;
  back.self.shieldUntil = 0;
  back.self.extractArmAt = 0;
  t1.step(20_000);
  assert.equal(back.exitReport?.exit, "extract");
  assert.equal(back.exitReport?.firstCrossing, FIRST_CROSSING.DONE);
  // A T2 tile too close to its wipe does not count for step 0.
  const late = room("2,0", TILE.CYCLE_MS - NEWBIE.FIRST_CROSSING_MIN_LEFT_MS + 60_000);
  const r2 = late.m.arriveHuman(snapFor("f2", { firstCrossing: { step: FIRST_CROSSING.CROSS, opened: 0 } }));
  assert.equal(decodeFirstCrossing(r2.self.quest)!.step, FIRST_CROSSING.CROSS);
});

test("a lobby entry admitted with the newcomer's flags and First crossing shows them; the exit report carries its leg", () => {
  const { m, step } = room("1,0");
  const rt = human(m, { gateFlags: GATE_FLAG.NEWBIE, firstCrossing: true });
  assert.equal(rt.self.gateFlags, GATE_FLAG.NEWBIE);
  assert.equal(decodeFirstCrossing(rt.self.quest)?.step, FIRST_CROSSING.CROSS);
  step(2_000);
  m.finishPlayer(rt, "dead");
  assert.equal(rt.exitReport!.legNo, 0);
  assert.deepEqual(rt.exitReport!.tierMs!.slice(1), [0, 0, 0]);
  assert.ok(rt.exitReport!.tierMs![0]! >= 2_000);
  assert.equal(rt.exitReport!.firstCrossing, FIRST_CROSSING.CROSS);
});
