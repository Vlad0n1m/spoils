/**
 * What crosses a gate besides the uids (WP-8; plan WP-8 «От WP-7 (ключи тиров)», HW §7.5, §10.7, GS P-2), on real hex
 * tile rooms (Match.hopSnapshot → transferOut → arriveHuman; W keeps fungible lines as they are — the round trip through
 * the real W is lib/inventory/hop-rooms.test.ts in apps/web):
 *   - a tile key keeps its ref `<tileKey>@<tileCycle>#<lockId>`: carried out and back within the cycle it opens its own
 *     room again (its stash reserve is released while it is away and taken again on its return); on another tile and in
 *     the tile's next cycle it opens nothing;
 *   - the session's junk find marks (FoundBook) ride on its lines as TransitItem.foundQty: the extract in a later leg
 *     reports the units found in an earlier one, never the ones taken from a human.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  LOCK,
  PLAYER,
  SOLID,
  TILE,
  TRANSIT_FIRED_MAX,
  circleIsFree,
  hasLineOfSight,
  hexLayout,
  mulberry32,
  type EdgeSlot,
  type LockedRoom,
  type MapId,
  type PlayerExitReport,
  type TransitMsg,
} from "@extract/shared";
import { Match } from "./match.js";
import { cloneItem, makeItem } from "./items.js";
import { onFungibleDropped, onFungibleTaken } from "./found.js";
import { extractPlayer } from "./extraction.js";
import { counterUid, snapshotOf } from "./test-utils.js";
import type { PlayerRuntime } from "./types.js";

const L = hexLayout();
const T0 = 1_900_000_000_000;
const STEP = 50;
const T1A = "1,0"; // T1
const T1B = "1,-1"; // T1, a neighbour of 1,0
const T2 = "2,0"; // T2 (one locked room), a neighbour of 1,0

interface Room {
  key: string;
  m: Match;
  wall: { t: number };
}

function room(key: string, cycleId = 1000): Room {
  const t = L.byKey.get(key)!;
  const wall = { t: T0 };
  const m = new Match({
    roster: [],
    rng: mulberry32(7),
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
    mint: true,
    mode: "live",
    world: {
      cycleId,
      shard: 0,
      cycleStartsAt: T0 - 60_000,
      entryCloseMs: TILE.CYCLE_MS - TILE.LOBBY_ENTRY_CLOSE_MS,
      bossEvent: null,
      tile: { worldId: "eu1", key, tier: t.tier, siteKind: "idle", reopenEmpty: false, evacLeft: 0 },
    },
  });
  m.step(0);
  m.drainEvents();
  return { key, m, wall };
}

function step(r: Room, ms: number): void {
  for (let t = 0; t < ms; t += STEP) {
    r.wall.t += STEP;
    r.m.step(STEP);
    r.m.drainEvents();
  }
}

let seq = 0;
function enter(r: Room, userId: string): PlayerRuntime {
  const snap = snapshotOf(userId, [
    { def: "rifle", key: "w1", uid: `${userId}-rifle-${++seq}`, rarity: 1, dur: 100 },
    { def: "backpack_1", key: "bp", uid: `${userId}-bp-${seq}`, dur: 100 },
    { def: "ammo_light", key: "p0", qty: 60 },
  ]);
  return r.m.addHuman({ entryId: `entry-${userId}-${seq}`, userId, nickname: userId.toUpperCase(), loadoutId: snap.loadoutId, guest: false, level: 3, snapshot: snap });
}

/** One hop at the sim level: A's snapshot, A lets the runtime go (W committed), B places it (W's arrive). */
function hop(from: Room, to: Room, rt: PlayerRuntime): { back: PlayerRuntime; snap: ReturnType<Match["hopSnapshot"]> } {
  const v = from.m.gates.views.find((g) => g.to === to.key)!;
  const hopId = `hop-${++seq}`;
  const snap = from.m.hopSnapshot(rt, hopId, v.slot as EdgeSlot);
  const msg = { toMatch: to.m.state.matchId, roomId: "r", hostPath: "", tileKey: to.key, mapId: "", mapHash: "", ticket: { userId: rt.userId!, nickname: rt.nickname, issuedAt: 0, loadoutId: "", sig: "t", hopId } } as TransitMsg;
  from.m.transferOut(rt, msg);
  from.m.drainEvents();
  const back = to.m.arriveHuman(snap);
  to.m.drainEvents();
  return { back, snap };
}

/** An item into slot `key` of `rt` (the slots hold schema items). */
function give(rt: PlayerRuntime, key: string, def: string, init: Parameters<typeof makeItem>[1] = {}) {
  const it = cloneItem(makeItem(def, init));
  rt.self.slots.set(key, it);
  return it;
}

function put(rt: PlayerRuntime, x: number, y: number): void {
  rt.pub.x = rt.prevX = x;
  rt.pub.y = rt.prevY = y;
}

/** A free standing point near the lock's gate with line of sight to it, outside the room (objectives.test.ts). */
function atGate(m: Match, l: LockedRoom): { x: number; y: number } {
  const d = l.doors[0]!;
  const gx = d.x + d.w / 2;
  const gy = d.y + d.h / 2;
  const avoid = l.room;
  for (const r of [56, 72, 88, 44]) {
    for (let k = 0; k < 32; k++) {
      const a = (k / 32) * Math.PI * 2;
      const px = Math.round(gx + Math.cos(a) * r), py = Math.round(gy + Math.sin(a) * r);
      if (px >= avoid.x - 8 && px <= avoid.x + avoid.w + 8 && py >= avoid.y - 8 && py <= avoid.y + avoid.h + 8) continue;
      if (!circleIsFree(m.idx, px, py, PLAYER.RADIUS + 2, SOLID.MOVE)) continue;
      if (!hasLineOfSight(m.mapRt.idx, px, py, gx, gy, SOLID.MOVE)) continue;
      return { x: px, y: py };
    }
  }
  throw new Error("no free point at the gate");
}

/** Budget credits so a stash reserve has slots to hold (objectives.test.ts «loot v2 stash reserve»). */
function credit(m: Match): void {
  for (let i = 0; i < 40; i++) m.mint.credits.push({ stakeCents: 1_000_000, atMs: 0, placeAt: m.clock + 3_600_000 });
}

test("a tile key carried T2 → T1 → T2 within its cycle keeps its ref and opens its own room on the return; away, its stash reserve is released and taken again", () => {
  const a = room(T2);
  const b = room(T1A);
  const l = a.m.objectives.locks[0]!;
  assert.ok(l, "the T2 tile has a locked room");
  const ref = a.m.objectives.keyRef(l);
  assert.equal(ref, `${T2}@1000#${l.id}`);
  credit(a.m);
  const rt = enter(a, "k1");
  const key = give(rt, "p2", l.key, { ref });
  a.m.objectives.onKeysSeen([key]);
  step(a, 1_100);
  const held = a.m.mint.stashReserve(l.id);
  assert.ok(held > 0, "the key in play reserves the stash");

  const out = hop(a, b, rt);
  const line = out.snap.items.find((i) => i.def === l.key)!;
  assert.equal(line.ref, ref, "the snapshot carries the key's ref as is");
  assert.equal(a.m.mint.stashReserve(l.id), 0, "the key left the tile: its reserve is released");
  // On another tile the key is junk: no lock there takes it.
  const inB = [...out.back.self.slots.values()].find((i) => i.def === l.key)!;
  assert.equal(inB.ref, ref);
  assert.equal(b.m.objectives.lockOfKey(l.key, ref), null);

  step(b, 200);
  const home = hop(b, a, out.back);
  assert.equal(home.snap.items.find((i) => i.def === l.key)?.ref, ref);
  assert.ok(a.m.objectives.hasKey(home.back, l), "back on its tile in its cycle: the key opens its room");
  step(a, 1_100);
  assert.equal(a.m.mint.stashReserve(l.id), held, "the stash reserves again");
  // And it does open it.
  const p = atGate(a.m, l);
  put(home.back, p.x, p.y);
  assert.ok(a.m.interact(home.back.id), "the unlock channel starts");
  step(a, LOCK.UNLOCK_MS + 200);
  assert.ok(a.m.objectives.isOpen(l.id), "unlocked by the key that crossed two gates");
  assert.equal([...home.back.self.slots.values()].some((i) => i.def === l.key), false, "the unlock used the key up");
  assert.ok(a.m.mint.stashReserve(l.id) > 0, "the reserve holds through the unlock for the stash");
});

test("a tile key carried out past its tile's wipe opens nothing in the next cycle (HW §10.7), and a malformed or foreign ref never crosses", () => {
  const a = room(T2, 1000);
  const b = room(T1A, 1000);
  const next = room(T2, 1001);
  const l = a.m.objectives.locks[0]!;
  const rt = enter(a, "k2");
  give(rt, "p2", l.key, { ref: a.m.objectives.keyRef(l) });
  give(rt, "p3", "note_cache", { label: "a clue", ref: "cache:1:10:10:50" });
  const out = hop(a, b, rt);
  assert.equal(out.snap.items.find((i) => i.def === "note_cache")?.ref, undefined, "a clue note's ref is room-local");
  const back = hop(b, next, out.back).back;
  const nl = next.m.objectives.locks.find((x) => x.id === l.id)!;
  assert.equal(next.m.objectives.keyRef(nl), `${T2}@1001#${l.id}`);
  assert.equal(next.m.objectives.hasKey(back, nl), false, "last cycle's key is junk now");
  assert.equal(next.m.objectives.lockOfKey(l.key, `${T2}@1000#${l.id}`), null);
});

test("junk found in an earlier leg is the session's find at the extract (GS P-2): foundQty rides on the lines; units taken from a human or dropped never count", () => {
  const a = room(T1A);
  const b = room(T1B);
  const rt = enter(a, "j1");
  // Found in A: 4 bolts out of a container, then one of them dropped on the ground (it leaves the book first).
  give(rt, "p1", "junk_bolts", { qty: 4 });
  onFungibleTaken(rt, "junk_bolts", 4, "game");
  rt.self.slots.get("p1")!.qty = 3;
  onFungibleDropped(rt, "junk_bolts", 1);
  // Taken from a human body in A: not a find.
  give(rt, "p2", "junk_apple", { qty: 2 });
  onFungibleTaken(rt, "junk_apple", 2, "human");
  const out = hop(a, b, rt);
  const bolts = out.snap.items.find((i) => i.def === "junk_bolts")!;
  const apples = out.snap.items.find((i) => i.def === "junk_apple")!;
  assert.equal(bolts.foundQty, 3);
  assert.equal(apples.foundQty, undefined);
  assert.equal(out.snap.items.find((i) => i.def === "ammo_light")?.foundQty, undefined, "ammo is never a tracked find");
  assert.deepEqual([...(out.back.found?.have ?? [])], [["junk_bolts", 3]], "B rebuilt the book");
  // Found in B too: 2 more bolts into the bag.
  give(out.back, "b0", "junk_bolts", { qty: 2 });
  onFungibleTaken(out.back, "junk_bolts", 2, "game");
  step(b, 200);
  extractPlayer(b.m, out.back);
  const exit = b.m.drainEvents().find((e) => e.type === "exit") as { report: PlayerExitReport } | undefined;
  assert.ok(exit, "one exit report");
  const lines = exit.report.extracted.filter((s) => s.def === "junk_bolts");
  assert.equal(lines.reduce((n, s) => n + (s.foundQty ?? 0), 0), 5, "A's 3 and B's 2");
  assert.equal(exit.report.extracted.find((s) => s.def === "junk_apple")?.foundQty, 0);
});

test("a session that fired more weapons than TRANSIT_FIRED_MAX still crosses: the snapshot lists the carried ones first, capped (W refuses a longer list)", () => {
  const a = room(T1A);
  const b = room(T2);
  const rt = enter(a, "f1");
  const rifle = rt.self.slots.get("w1")!.uid;
  // Weapons fired and dropped along the way, then the carried rifle.
  for (let i = 0; i < TRANSIT_FIRED_MAX + 10; i++) rt.firedUids.add(`dropped-gun-${i}`);
  rt.firedUids.add(rifle);
  const { back, snap } = hop(a, b, rt);
  assert.equal(snap.fired!.length, TRANSIT_FIRED_MAX);
  assert.equal(snap.fired![0], rifle, "the carried weapon's wear survives the cap");
  assert.ok(back.firedUids.has(rifle));
});
