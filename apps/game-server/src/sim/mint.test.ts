/**
 * Loot v2 on the server (sim/mint.ts, stake.ts, pool-place.ts; docs/HEX_WORLD.md §10.5–§10.8, §10.12,
 * §10.16; WP-3): credited arrivals and the q rule, placement after the credit (never near a human, one
 * per container, retry), the class of a find at the first human pick-up, finds in the exit report,
 * the legendary token, the boss bag reserve, field finds, the junk bonus, the hard cap, weapon wear,
 * re-placement, the taper, and that nothing ever resolves "to the pool".
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BUDGET,
  CR_FLOW,
  ITEM_SINKS,
  LOOT_SOURCES,
  STAKE,
  STEPPE_BUDGET,
  WORLD,
  budgetTaper,
  itemDef,
  rollFieldFinds,
  stakeShare,
  type ContainerSpot,
  type ItemLike,
  type SlotKey,
} from "@extract/shared";
import { killPlayer } from "./death.js";
import { cloneItem } from "./items.js";
import { extractPlayer, WEAPON_WEAR_PTS } from "./extraction.js";
import type { Match } from "./match.js";
import { stakeCentsOfRuntime } from "./stake.js";
import { lootShellBuild } from "./mint.js";
import { mintCandidates } from "./pool-place.js";
import { advance, enter, giveWeapon, ids, jump, rtOf, run, snapshotOf, testMap, testMatch, worldMatch, type WallClock } from "./test-utils.js";
import type { PlayerRuntime } from "./types.js";

/** Four containers in the corners and on the south edge, far from the humans at (500, 500). */
const CORNERS: ContainerSpot[] = [
  { x: 4300, y: 4300, kind: "weapon_box", tier: 4, zone: null },
  { x: 4300, y: 500, kind: "crate", tier: 2, zone: null },
  { x: 500, y: 4300, kind: "crate", tier: 1, zone: null },
  { x: 2400, y: 4300, kind: "toolbox", tier: 3, zone: null },
];
const HOME = { x: 500, y: 500 };

function put(rt: PlayerRuntime, x: number, y: number): void {
  rt.pub.x = rt.prevX = x;
  rt.pub.y = rt.prevY = y;
}

/** An entry with an epic rifle (RV 1 000 ¢ ≥ STAKE.FULL[T2]): s = 1 on the Steppe. */
let seq = 0;
function rich(m: Match, user: string, at = HOME): PlayerRuntime {
  const rt = enter(m, user, { snapshot: snapshotOf(user, [{ def: "rifle", key: "w1" as SlotKey, uid: `uid-${user}-rifle-${seq++}`, rarity: 2 }]) });
  put(rt, at.x, at.y);
  return rt;
}

/** A world room with loot v2 on, `n` credited full stakes already placeable (a rich budget). */
function richRoom(containers: ContainerSpot[], o: Parameters<typeof worldMatch>[0] = {}): { m: Match; wall: WallClock } {
  const r = worldMatch({ map: testMap({ containers }), mode: "live", mint: true, ...o });
  jump(r.m, r.wall, 1000);
  return r;
}

function credit(m: Match, n: number): void {
  const full = STAKE.FULL[STEPPE_BUDGET.TIER];
  for (let i = 0; i < n; i++) m.mint.credits.push({ stakeCents: full, atMs: 0, placeAt: 0 });
}

/** Every created uid on the map now (containers, carriers, ground, bodies). */
function mintedUids(m: Match): string[] {
  return [...m.mint.info.keys()];
}

test("budget (HW §10.5): credited CREDIT_AFTER_MS after the entry at the smaller stake reading, once per session (a re-entry is a new session, a reconnect is not); BASE only from q ≥ 2", () => {
  const { m, wall } = richRoom(CORNERS);
  const a = rich(m, "ua");
  const b = rich(m, "ub");
  const f = enter(m, "uf");
  put(f, HOME.x, HOME.y);
  assert.equal(stakeShare(stakeCentsOfRuntime(m, a), STEPPE_BUDGET.TIER), 1, "an epic rifle is a full T2 stake");
  assert.equal(stakeCentsOfRuntime(m, f), 0, "the free kit stakes nothing");
  // b drops its rifle before the credit: the smaller of the two readings (0) is credited.
  b.self.slots.delete("w1");
  jump(m, wall, BUDGET.CREDIT_AFTER_MS - 1000);
  assert.equal(m.mint.creditedCount(), 0, "nobody credited before CREDIT_AFTER_MS");
  jump(m, wall, 2000);
  assert.equal(m.mint.creditedCount(), 3, "every session alive at CREDIT_AFTER_MS");
  assert.ok(Math.abs(m.mint.budget() - STEPPE_BUDGET.PER_ARRIVAL) < 1e-9, `q = 1: no BASE, B = 0.6 (got ${m.mint.budget()})`);

  // A reconnect keeps the session (the same runtime and entry): no second credit.
  m.attachHuman("ua", "sess-a1");
  m.detach("sess-a1");
  m.attachHuman("ua", "sess-a2");
  jump(m, wall, BUDGET.CREDIT_AFTER_MS + 1000);
  assert.equal(m.mint.creditedCount(), 3, "a reconnect is no new arrival");
  // a dies and re-enters with a new rifle: a new session (entry), credited again at its own stake → q = 2,
  // BASE min(4, q − 1) = 1.
  killPlayer(m, a, null, "rifle");
  const a2 = rich(m, "ua");
  assert.notEqual(a2.entryId, a.entryId);
  jump(m, wall, BUDGET.CREDIT_AFTER_MS + 1000);
  assert.equal(m.mint.creditedCount(), 4, "re-entry after a death: the new session is credited");
  assert.ok(Math.abs(m.mint.budget() - (1 + 2 * STEPPE_BUDGET.PER_ARRIVAL)) < 1e-9, `B = 1 + 2 × 0.6 (got ${m.mint.budget()})`);
  // f's first session was credited at s = 0 on the free kit; f dies and comes back with a rifle: credited at s = 1.
  killPlayer(m, f, null, "rifle");
  rich(m, "uf");
  jump(m, wall, BUDGET.CREDIT_AFTER_MS + 1000);
  assert.equal(m.mint.creditedCount(), 5, "a staked second session of a free-kit first one");
  assert.ok(Math.abs(m.mint.budget() - (2 + 3 * STEPPE_BUDGET.PER_ARRIVAL)) < 1e-9, `q = 3: B = 2 + 3 × 0.6 (got ${m.mint.budget()})`);
  // Died before its credit: no credit.
  const d = rich(m, "ud");
  killPlayer(m, d, null, "rifle");
  jump(m, wall, BUDGET.CREDIT_AFTER_MS + 1000);
  assert.equal(m.mint.creditedCount(), 5, "a session dead before CREDIT_AFTER_MS is never credited");
});

test("placement (HW §10.5): PLACE_AFTER_MS after the credit, one per untouched container, slots ≤ floor(B); the wipe creates nothing more and reports the account", () => {
  const { m, wall } = richRoom(CORNERS);
  for (const u of ["ua", "ub", "uc", "ud"]) rich(m, u);
  jump(m, wall, BUDGET.CREDIT_AFTER_MS + 1000);
  const B = m.mint.budget();
  assert.ok(Math.abs(B - (3 + 4 * STEPPE_BUDGET.PER_ARRIVAL)) < 1e-9, `q = 4: BASE 3 + 2.4 (got ${B})`);
  jump(m, wall, BUDGET.PLACE_AFTER_MS - 2000);
  assert.equal(m.mint.minted, 0, "not before PLACE_AFTER_MS");
  jump(m, wall, 3000);
  assert.ok(m.mint.minted >= 1, "placed after PLACE_AFTER_MS");
  assert.ok(m.mint.minted <= CORNERS.length, "one per container");
  assert.equal(m.containers.mintPlaced.size, m.mint.minted);
  assert.ok(m.mint.spent <= Math.floor(B), `spent ${m.mint.spent} ≤ floor(B) ${Math.floor(B)}`);
  assert.equal(m.mint.spent, [...m.mint.info.values()].reduce((s, i) => s + i.slots, 0));
  for (const uid of mintedUids(m)) {
    assert.equal(m.ledger.known.get(uid)?.origin, "mint");
    assert.equal(m.mint.info.get(uid)!.tier, STEPPE_BUDGET.TIER, "found_tier = the room's tier");
  }
  const placedBefore = m.mint.minted;
  m.wipe();
  assert.equal(m.mint.minted, placedBefore, "the wipe creates nothing");
  const r = m.report!;
  assert.deepEqual(r.mint, m.mint.summary());
  assert.equal(r.mint!.minted, placedBefore);
  for (const uid of mintedUids(m)) assert.ok(r.leftOnMap.some((s) => s.uid === uid), "an unlooted mint is left on the map");
  assert.deepEqual(m.ledgerGaps(), []);
});

test("placement: never within PLACE_CLEAR_PX of a living human; retried every RETRY_MS; carriers too", () => {
  const box: ContainerSpot = { x: 4300, y: 4300, kind: "weapon_box", tier: 3, zone: null };
  const { m, wall } = richRoom([box]);
  credit(m, 40);
  const guard = enter(m, "uguard");
  put(guard, box.x - 200, box.y);
  jump(m, wall, 1000);
  assert.equal(m.mint.minted, 0, "a human stands next to the only target");
  put(guard, HOME.x, HOME.y);
  jump(m, wall, 1000);
  assert.equal(m.mint.minted, 0, "the retry waits RETRY_MS");
  jump(m, wall, BUDGET.RETRY_MS);
  assert.equal(m.mint.minted, 1, "placed on the retry, one per container");
  jump(m, wall, BUDGET.RETRY_MS * 3);
  assert.equal(m.mint.minted, 1, "no target left: nothing else is created");
});

test("taper (BUDGET.TAPER): a credit late in the cycle adds PER_ARRIVAL × s × clamp((wipe − 3 min − t) / 12 min, 0, 1)", () => {
  const { m, wall } = richRoom(CORNERS);
  const W = m.world!.durationMs;
  rich(m, "uearly");
  jump(m, wall, BUDGET.CREDIT_AFTER_MS + 1000);
  assert.equal(m.mint.creditedCount(), 1);
  const early = m.mint.credits[0]!.atMs;
  assert.equal(budgetTaper(early, W), 1, "an early credit is whole");
  assert.ok(Math.abs(m.mint.budget() - STEPPE_BUDGET.PER_ARRIVAL) < 1e-9);
  // A second staked arrival credited 9 minutes before the wipe: half of its accrual (and q = 2 → BASE 1).
  const lateCredit = W - BUDGET.TAPER.BEFORE_WIPE_MS - BUDGET.TAPER.SPAN_MS / 2;
  jump(m, wall, lateCredit - BUDGET.CREDIT_AFTER_MS - m.clock);
  rich(m, "ulate");
  jump(m, wall, BUDGET.CREDIT_AFTER_MS + 1000);
  assert.equal(m.mint.creditedCount(), 2);
  const at = m.mint.credits[1]!.atMs;
  const taper = budgetTaper(at, W);
  assert.ok(taper > 0.4 && taper < 0.5, `about half (got ${taper})`);
  const want = 1 + STEPPE_BUDGET.PER_ARRIVAL * (1 + taper);
  assert.ok(Math.abs(m.mint.budget() - want) < 1e-9, `B ${m.mint.budget()} = 1 + 0.6 × (1 + ${taper})`);
  // Nothing accrues in the last BEFORE_WIPE_MS.
  assert.equal(budgetTaper(W - BUDGET.TAPER.BEFORE_WIPE_MS + 1, W), 0);
});

test("re-placement (BUDGET.REPLACE_AFTER_MS): a mint nobody opened moves to another target, unseen and uncharged; never from a container a human is near; an opened one stays", () => {
  const boxes: ContainerSpot[] = [
    { x: 4300, y: 4300, kind: "crate", tier: 2, zone: null },
    { x: 4300, y: 500, kind: "crate", tier: 2, zone: null },
    { x: 500, y: 4300, kind: "crate", tier: 2, zone: null },
  ];
  const { m, wall } = richRoom(boxes);
  // q = 2 at s = 0.5: B = BASE 1 + 0.6 × (0.5 + 0.5) = 1.6 → one slot.
  const half = STAKE.FULL[STEPPE_BUDGET.TIER] * STAKE.TRADABLE_MIN;
  m.mint.credits.push({ stakeCents: half, atMs: 0, placeAt: 0 }, { stakeCents: half, atMs: 0, placeAt: 0 });
  jump(m, wall, 1000);
  assert.equal(m.mint.minted, 1);
  const uid = mintedUids(m)[0]!;
  const where = () => [...m.containers.mintPlaced];
  const first = where();
  assert.equal(first.length, 1);
  const spent = m.mint.spent;
  jump(m, wall, BUDGET.REPLACE_AFTER_MS - 2000);
  assert.deepEqual(where(), first, "not before REPLACE_AFTER_MS");
  jump(m, wall, 3000);
  const second = where();
  assert.equal(second.length, 1);
  assert.notEqual(second[0], first[0], "moved to another untouched container");
  assert.deepEqual([m.mint.moved, m.mint.minted, m.mint.spent, mintedUids(m)], [1, 1, spent, [uid]], "the same item: nothing new created or charged");
  assert.equal(m.ledger.known.get(uid)?.origin, "mint");
  // A human near its container (inside PLACE_CLEAR_PX): it stays put.
  const c = boxes[second[0]!]!;
  const watcher = rich(m, "uwatch", { x: c.x - 300, y: c.y });
  jump(m, wall, BUDGET.REPLACE_AFTER_MS + 1000);
  assert.deepEqual(where(), second, "a human is near: no move");
  // The watcher opens it: the mint comes out of that container and never moves again.
  put(watcher, c.x - 40, c.y);
  assert.ok(m.openSearch(watcher.id, `c${second[0]}`));
  advance(m, wall, 15_000);
  m.invTakeAll(watcher.id);
  assert.ok([...watcher.self.slots.values()].some((it) => it.uid === uid), "found where it was moved to");
  put(watcher, HOME.x, HOME.y);
  jump(m, wall, BUDGET.REPLACE_AFTER_MS * 2);
  assert.equal(m.mint.moved, 1);
  m.wipe();
  assert.deepEqual(m.ledgerGaps(), []);
});

test("loot spots (HW §10.5 \"точки лута T2+ — 0,5\"): T2+ floor spots take one budget mint each, on the floor, weight TARGET_LOOT_SPOT × (tier + 1)²; picked up like any find; with no other target an untaken one stays", () => {
  const spots = [
    { x: 4300, y: 4300, tier: 2 as const },
    { x: 4300, y: 500, tier: 3 as const },
    { x: 500, y: 4300, tier: 1 as const },
    { x: 2400, y: 4300, tier: 4 as const },
  ];
  const r = worldMatch({ map: testMap({ lootSpots: spots }), mode: "live", mint: true });
  const { m, wall } = r;
  jump(m, wall, 1000);
  const cands = mintCandidates(m, 0);
  assert.deepEqual(cands.map((c) => c.spot).sort((p, q) => p! - q!), [0, 1, 3], "T2+ spots only");
  for (const c of cands) assert.equal(c.weight, BUDGET.TARGET_LOOT_SPOT * (c.tier + 1) * (c.tier + 1));
  credit(m, 40);
  jump(m, wall, 1000);
  const onFloor = [...m.ground.byId.values()].filter((g) => g.item.uid && m.mint.placedOn(g.item.uid));
  assert.equal(onFloor.length, 3, "one mint per T2+ spot, nothing on the T1 one");
  assert.deepEqual(onFloor.map((g) => [g.schema.x, g.schema.y]).sort((p, q) => p[0]! - q[0]! || p[1]! - q[1]!), [[2400, 4300], [4300, 500], [4300, 4300]]);
  assert.equal(m.mint.minted, 3);
  assert.deepEqual(mintCandidates(m, 0), [], "every spot used this cycle");
  // A staked raider picks one up: its class is fixed then, like a container find.
  const g = onFloor[0]!;
  const a = rich(m, "uspot", { x: g.schema.x - 30, y: g.schema.y });
  assert.ok(m.pickupItem(a.id, g.schema.id));
  assert.equal(m.mint.info.get(g.item.uid)!.cls, "tradable");
  assert.equal(m.mint.info.get(g.item.uid)!.by, "uspot");
  put(a, HOME.x, HOME.y);
  // The others nobody took: after REPLACE_AFTER_MS they move (no free spot left → to a container if any; here none: they stay).
  jump(m, wall, BUDGET.REPLACE_AFTER_MS + 2000);
  assert.equal(m.mint.moved, 0, "no other target: they stay on their spots");
  m.wipe();
  assert.deepEqual(m.ledgerGaps(), []);
});

test("loot spots: an untaken floor mint moves to a container after REPLACE_AFTER_MS, unseen and uncharged; the floor item is gone", () => {
  const crate: ContainerSpot = { x: 500, y: 4300, kind: "crate", tier: 2, zone: null };
  const { m, wall } = worldMatch({ map: testMap({ lootSpots: [{ x: 4300, y: 4300, tier: 3 }], containers: [crate] }), mode: "live", mint: true });
  jump(m, wall, 1000);
  // A raider stands by the crate: only the spot is far enough for the first placement.
  const h = rich(m, "uby", { x: crate.x + 300, y: crate.y });
  // One slot: B = BASE 1 + 0.6 × (0.5 + 0.5) = 1.6.
  const half = STAKE.FULL[STEPPE_BUDGET.TIER] * STAKE.TRADABLE_MIN;
  m.mint.credits.push({ stakeCents: half, atMs: 0, placeAt: 0 }, { stakeCents: half, atMs: 0, placeAt: 0 });
  jump(m, wall, 1000);
  assert.equal(m.mint.minted, 1);
  const uid = mintedUids(m)[0]!;
  const floor = () => [...m.ground.byId.values()].filter((g) => g.item.uid === uid);
  assert.equal(floor().length, 1, "on the spot's floor");
  assert.equal(m.containers.mintPlaced.size, 0);
  const spent = m.mint.spent;
  put(h, HOME.x, HOME.y);
  jump(m, wall, BUDGET.REPLACE_AFTER_MS + 2000);
  assert.equal(floor().length, 0, "gone from the floor");
  assert.deepEqual([...m.containers.mintPlaced], [0], "now in the crate");
  assert.deepEqual([m.mint.moved, m.mint.minted, m.mint.spent], [1, 1, spent], "the same item: nothing new created or charged");
  put(h, crate.x - 40, crate.y);
  assert.ok(m.openSearch(h.id, "c0"));
  advance(m, wall, 15_000);
  m.invTakeAll(h.id);
  assert.ok([...h.self.slots.values()].some((it) => it.uid === uid), "found where it moved");
  m.wipe();
  assert.deepEqual(m.ledgerGaps(), []);
});

test("class of a find (HW §10.8): fixed at the first human pick-up — a staked picker tradable, a free kit worn; the body keeps the class; finds ride in the exit report", () => {
  const boxes: ContainerSpot[] = [
    { x: 4300, y: 4300, kind: "weapon_box", tier: 3, zone: null },
    { x: 4300, y: 500, kind: "weapon_box", tier: 3, zone: null },
  ];
  const { m, wall } = richRoom(boxes);
  credit(m, 40);
  jump(m, wall, 1000);
  assert.equal(m.containers.mintPlaced.size, 2, "both boxes got a mint");
  const staked = rich(m, "ustake");
  const free = enter(m, "ufree");
  const loot = (rt: PlayerRuntime, i: number): ItemLike => {
    const c = boxes[i]!;
    put(rt, c.x - 40, c.y);
    assert.ok(m.openSearch(rt.id, `c${i}`));
    advance(m, wall, 15_000);
    m.invTakeAll(rt.id);
    const got = [...rt.self.slots.values()].find((it) => it.uid && m.mint.info.has(it.uid));
    assert.ok(got, "took the mint");
    return got!;
  };
  const t = loot(staked, 0);
  const w = loot(free, 1);
  assert.equal(m.mint.info.get(t.uid)!.cls, "tradable");
  assert.equal(m.mint.info.get(w.uid)!.cls, "worn");
  assert.equal(m.mint.info.get(t.uid)!.by, "ustake");
  // The free-kit picker dies; the staked one takes the worn find from the body: it stays worn.
  const rng = m.rng;
  m.rng = () => 0.999; // nothing breaks
  killPlayer(m, free, null, "rifle");
  m.rng = rng;
  const body = m.containers.corpseOf(free.rosterIndex)!;
  put(staked, body.x + 40, body.y);
  assert.ok(m.openSearch(staked.id, body.key));
  advance(m, wall, 15_000);
  m.invTakeAll(staked.id);
  assert.equal(m.mint.info.get(w.uid)!.cls, "worn", "a looted find keeps its class");
  assert.equal(m.mint.info.get(w.uid)!.by, "ufree", "and its finder");
  extractPlayer(m, staked);
  const rep = staked.exitReport!;
  const ft = rep.finds!.find((x) => x.uid === t.uid)!;
  const fw = rep.finds!.find((x) => x.uid === w.uid)!;
  assert.deepEqual([ft.src, ft.cls, ft.by, ft.tier], ["mint", "tradable", "ustake", STEPPE_BUDGET.TIER]);
  assert.equal(ft.entry, staked.entryId);
  assert.deepEqual([fw.src, fw.cls, fw.by], ["mint", "worn", "ufree"]);
  assert.equal(rep.alphaFound, undefined, "no alpha finds any more");
  assert.equal(rep.unplaced, undefined);
  // A worn find never counts toward the stake.
  assert.equal(free.exitReport!.finds, undefined, "a death reports no finds");
});

test("legendary (HW §10.5): never without the room's token, there it drops as epic; with it at most LEGENDARY_PER_T4_ROOM", () => {
  const radar: ContainerSpot[] = Array.from({ length: 12 }, (_, i) => ({ x: 3000 + (i % 4) * 400, y: 3000 + Math.floor(i / 4) * 400, kind: "weapon_box" as const, tier: 4 as const, zone: null }));
  let withToken = 0, asEpic = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const made: Record<string, Array<{ def: string; rarity: number }>> = {};
    for (const token of [null, "tok"]) {
      const { m, wall } = richRoom(radar, { lootSeed: seed });
      m.configureLoot({ legendaryToken: token, mintMult: 1 });
      credit(m, 40);
      jump(m, wall, 1000);
      // In mint order (rngFor(lootSeed, "mint:" + n)): the same seed draws the same n-th mint in both rooms.
      const list = mintedUids(m).map((uid) => {
        const it = m.containers.leftInside().find((x) => x.uid === uid)!;
        return { def: it.def, rarity: it.rarity };
      });
      made[token ?? "none"] = list;
      const legendary = list.filter((it) => itemDef(it.def)?.cat === "weapon" && it.rarity >= 3).length;
      if (!token) assert.equal(legendary, 0, `seed ${seed}: no token, no legendary`);
      else {
        assert.ok(legendary <= BUDGET.LEGENDARY_PER_T4_ROOM, `seed ${seed}: ${legendary} legendaries`);
        assert.equal(m.mint.legendary, legendary);
        withToken += legendary;
      }
    }
    // The first legendary of the token room: up to it both rooms minted the same; at it the room without
    // the token has the same weapon as an epic (an epic costs fewer slots, so it always fits).
    const i = made.tok!.findIndex((it) => itemDef(it.def)?.cat === "weapon" && it.rarity >= 3);
    if (i < 0) continue;
    assert.deepEqual(made.none!.slice(0, i), made.tok!.slice(0, i), `seed ${seed}: same draws before the legendary`);
    assert.deepEqual(made.none![i], { def: made.tok![i]!.def, rarity: 2 }, `seed ${seed}: the legendary drops as epic`);
    asEpic++;
  }
  assert.ok(withToken > 0, "the token does let a legendary through");
  assert.ok(asEpic > 0, "and without it the same draw is an epic");
});

test("backpack_4 (HW §10.9): a T4 room mints it only for clients of shell build #1 (LOOT_SHELL_BUILD); before that the same draw is a backpack_3", () => {
  const radar: ContainerSpot[] = Array.from({ length: 24 }, (_, i) => ({ x: 2600 + (i % 6) * 300, y: 2600 + Math.floor(i / 6) * 300, kind: "crate" as const, tier: 4 as const, zone: null }));
  const made = (seed: number, shellBuild: number) => {
    const { m, wall } = richRoom(radar, { lootSeed: seed, shellBuild });
    credit(m, 40);
    jump(m, wall, 1000);
    return mintedUids(m).map((uid) => m.containers.leftInside().find((x) => x.uid === uid)!.def);
  };
  let seen = 0;
  for (let seed = 1; seed <= 30; seed++) {
    const before = made(seed, 0);
    const after = made(seed, 1);
    assert.ok(!before.includes("backpack_4"), `seed ${seed}: never before build #1`);
    // The same draws up to the first backpack_4 (it costs more slots, so the rest of the room differs).
    const i = after.indexOf("backpack_4");
    if (i < 0) continue;
    seen++;
    assert.deepEqual(before.slice(0, i), after.slice(0, i), `seed ${seed}: same draws before it`);
    assert.equal(before[i], "backpack_3", `seed ${seed}: before build #1 the draw is a backpack_3`);
  }
  assert.ok(seen > 0, "T4 mints it from build #1");
  assert.equal(lootShellBuild({}), 0);
  assert.equal(lootShellBuild({ LOOT_SHELL_BUILD: "1" }), 1);
  assert.equal(lootShellBuild({ LOOT_SHELL_BUILD: "x" }), 0);
  assert.equal(lootShellBuild({ LOOT_SHELL_BUILD: "-2" }), 0);
});

test("mint_mult scales the budget; HARD_CAP_PER_ROOM stops the room (mint_overflow) and the end report says so", () => {
  const many: ContainerSpot[] = Array.from({ length: 45 }, (_, i) => ({ x: 2400 + (i % 9) * 250, y: 2400 + Math.floor(i / 9) * 250, kind: "crate" as const, tier: 1 as const, zone: null }));
  const { m, wall } = richRoom(many);
  credit(m, 40);
  assert.equal(m.mint.budget(), STEPPE_BUDGET.CAP);
  m.configureLoot({ mintMult: 0.5 });
  assert.equal(m.mint.budget(), STEPPE_BUDGET.CAP / 2);
  m.configureLoot({ mintMult: 1 });
  // T1 crates mint cheap items (1 slot): 24 slots < HARD_CAP 30 — lift the account to reach the cap.
  for (let k = 0; k < 4; k++) {
    credit(m, 40);
    m.mint.spent = Math.max(0, m.mint.spent - 20);
    jump(m, wall, BUDGET.RETRY_MS);
  }
  assert.equal(m.mint.minted, BUDGET.HARD_CAP_PER_ROOM);
  assert.equal(m.mint.overflow, true);
  m.wipe();
  assert.equal(m.report!.mint!.overflow, true);
  assert.equal(m.report!.mint!.minted, BUDGET.HARD_CAP_PER_ROOM);
});

test("boss bag (HW §10.7): reserved first as the budget grows; in the event boss's body at its death; no budget → a Worn weapon only", () => {
  const spot = { kind: "foreman" as const, zone: "z-elevator", x: 3500, y: 3800, guards: [], chance: 1 };
  for (const funded of [true, false]) {
    const { m, wall } = richRoom([], { map: { ...testMap(), bosses: [spot] }, bossEvent: "foreman", bosses: true, npcBrains: false });
    const boss = m.eventBoss()!;
    if (funded) {
      credit(m, 40);
      jump(m, wall, 1000);
    }
    const a = enter(m, "ua");
    killPlayer(m, boss, a, "rifle");
    const body = m.containers.corpseOf(boss.rosterIndex)!;
    const bag = body.items.filter((it) => it.uid && m.mint.info.has(it.uid));
    if (funded) {
      assert.equal(bag.length, 2, "weapon + gear");
      for (const it of bag) assert.equal(m.ledger.known.get(it.uid)?.origin, "mint");
      assert.ok(itemDef(bag[0]!.def)?.cat === "weapon" && bag[0]!.rarity >= 1, "Foreman: rare+ weapon");
      assert.equal(m.mint.spent, bag.reduce((s, it) => s + m.mint.info.get(it.uid)!.slots, 0));
    } else {
      assert.ok(bag.length <= 1);
      for (const it of bag) {
        assert.equal(m.ledger.known.get(it.uid)?.origin, "field");
        assert.equal(m.mint.info.get(it.uid)!.cls, "worn");
      }
      assert.equal(m.mint.spent, 0);
    }
    m.wipe();
    assert.deepEqual(m.ledgerGaps(), []);
  }
});

test("field finds (HW §10.8): Worn, outside the budget, the container's tier; never a stake; off without Match.mint", () => {
  // A container index whose field roll has a weapon at T2.
  let idx = -1;
  for (let i = 0; i < 2000 && idx < 0; i++) if (rollFieldFinds(42, i, 2).some((u) => itemDef(u.def)?.cat === "weapon")) idx = i;
  assert.ok(idx >= 0);
  const spots: ContainerSpot[] = Array.from({ length: idx + 1 }, (_, i) => ({ x: 1000 + (i % 20) * 60, y: 1000 + Math.floor(i / 20) * 60, kind: "crate" as const, tier: 2 as const, zone: null }));
  const m = testMatch(2, { map: testMap({ containers: spots }), lootSeed: 42, mint: true, mode: "live" });
  const [a] = ids(m);
  const rt = rtOf(m, a!);
  const c = spots[idx]!;
  rt.pub.x = c.x - 30;
  rt.pub.y = c.y;
  assert.ok(m.openSearch(a!, `c${idx}`));
  run(m, 15_000);
  const t = m.containers.targets.get(`c${idx}`)!;
  const f = t.items.filter((it) => it.uid);
  assert.ok(f.length >= 1);
  for (const it of f) {
    assert.equal(m.ledger.known.get(it.uid)?.origin, "field");
    assert.equal(m.mint.info.get(it.uid)!.cls, "worn");
    assert.equal(m.mint.info.get(it.uid)!.slots, 0);
    if (itemDef(it.def)?.cat === "weapon") assert.ok(it.dur >= LOOT_SOURCES.FIELD_FINDS.DUR[0] && it.dur <= LOOT_SOURCES.FIELD_FINDS.DUR[1]);
  }
  assert.equal(m.mint.spent, 0, "outside the budget");
  const off = testMatch(2, { map: testMap({ containers: spots }), lootSeed: 42, mode: "live" });
  const [b] = ids(off);
  rtOf(off, b!).pub.x = c.x - 30;
  rtOf(off, b!).pub.y = c.y;
  assert.ok(off.openSearch(b!, `c${idx}`));
  run(off, 15_000);
  assert.ok(off.containers.targets.get(`c${idx}`)!.items.every((it) => !it.uid), "no Match.mint: no unique at all");
});

test("stake (HW §10.2): bound loadout entries and worn finds never count; FREE never counts", () => {
  const { m } = richRoom([]);
  const bound = enter(m, "ubound", { snapshot: snapshotOf("ubound", [{ def: "rifle", key: "w1" as SlotKey, uid: "uid-bound-rifle", rarity: 2, bound: true } as never]) });
  assert.equal(stakeCentsOfRuntime(m, bound), 0, "a bound rifle is no stake");
  const ok = rich(m, "uok");
  assert.equal(stakeCentsOfRuntime(m, ok), 1000);
  // The same epic rifle as a Worn find: no stake.
  const worn = m.mint.field({ def: "rifle", rarity: 2, dur: 100 });
  ok.self.slots.set("w1", cloneItem(worn));
  assert.equal(m.mint.info.get(worn.uid)!.cls, "worn");
  assert.equal(stakeCentsOfRuntime(m, ok), 0, "a worn find is bound: no stake");
  // Worn below STAKE.MIN_DUR: no stake either.
  const low = rich(m, "ulow");
  low.self.slots.get("w1")!.dur = STAKE.MIN_DUR * 100 - 1;
  assert.equal(stakeCentsOfRuntime(m, low), 0);
});

test("junk bonus (CR_FLOW.JUNK_BONUS_CR): T1/T2 containers roll twice until the room's bonus is spent, then once", () => {
  const spots: ContainerSpot[] = Array.from({ length: 400 }, (_, i) => ({ x: 600 + (i % 20) * 180, y: 600 + Math.floor(i / 20) * 180, kind: "crate" as const, tier: 2 as const, zone: null }));
  const { m } = richRoom(spots);
  const cap = (CR_FLOW.JUNK_BONUS_CR as Record<number, number>)[STEPPE_BUDGET.TIER]!;
  assert.ok(m.mint.bonusLeft());
  for (let i = 0; i < spots.length && m.mint.bonusLeft(); i++) m.containers.roll(i);
  assert.ok(m.mint.bonusCr >= cap, `bonus ${m.mint.bonusCr} reached ${cap}`);
  assert.equal(m.mint.bonusLeft(), false);
});

test("weapon wear (HW §10.12): a weapon that fired loses ITEM_SINKS.WEAPON_WEAR_PER_RAID on the way out; at 0 it is destroyed (wornOut)", () => {
  assert.equal(WEAPON_WEAR_PTS, ITEM_SINKS.WEAPON_WEAR_PER_RAID * 100);
  const m = testMatch(2);
  const [a, b] = ids(m);
  const uidA = giveWeapon(m, a!, "w1", "rifle", 1, 30);
  const uidB = giveWeapon(m, b!, "w1", "rifle", 1, 30);
  rtOf(m, b!).self.slots.get("w1")!.dur = 2;
  for (const id of [a!, b!]) {
    rtOf(m, id).self.active = "w1";
    run(m, 400, { [id]: { fire: true, aim: 0 } });
  }
  assert.ok(rtOf(m, a!).firedUids.has(uidA) && rtOf(m, b!).firedUids.has(uidB));
  const ra = rtOf(m, a!);
  const rb = rtOf(m, b!);
  extractPlayer(m, ra);
  extractPlayer(m, rb);
  const outA = ra.exitReport!.extracted.find((s) => s.uid === uidA)!;
  assert.equal(outA.dur, 100 - WEAPON_WEAR_PTS);
  assert.deepEqual(ra.exitReport!.fired, [uidA]);
  assert.equal(rb.exitReport!.extracted.some((s) => s.uid === uidB), false, "worn to 0: not extracted");
  assert.ok(rb.exitReport!.destroyed.some((s) => s.uid === uidB && s.dur === 0));
  assert.deepEqual(rb.exitReport!.wornOut, [uidB]);
  assert.equal(m.ledger.resolved.get(uidB), "destroyed");
});

test("no resolution goes to a pool: every created uid ends extracted, lost, destroyed, left or expired", () => {
  const { m, wall } = richRoom(CORNERS);
  for (const u of ["ua", "ub", "uc"]) rich(m, u);
  jump(m, wall, BUDGET.CREDIT_AFTER_MS + BUDGET.PLACE_AFTER_MS + 2000);
  m.wipe();
  const allowed = new Set(["extract", "lost", "destroyed", "left", "expired"]);
  for (const how of m.ledger.resolved.values()) assert.ok(allowed.has(how), how);
  assert.equal(m.report!.expiredToPool, undefined);
  assert.ok(WORLD.MAP_MS > 0);
});

test("legendary (review): a reserve rolled while the room had its token (Commander's bag) never makes a second legendary — at delivery it drops as epic", () => {
  const spot = { kind: "commander" as const, zone: "z-radar", x: 3500, y: 3800, guards: [], chance: 1 };
  const radar: ContainerSpot[] = Array.from({ length: 12 }, (_, i) => ({ x: 600 + (i % 4) * 400, y: 2600 + Math.floor(i / 4) * 400, kind: "weapon_box" as const, tier: 4 as const, zone: null }));
  let both = 0;
  for (let seed = 1; seed <= 60; seed++) {
    const { m, wall } = richRoom(radar, { lootSeed: seed, map: { ...testMap({ containers: radar }), bosses: [spot] }, bossEvent: "commander", bosses: true, npcBrains: false });
    m.configureLoot({ legendaryToken: "tok", mintMult: 1 });
    credit(m, 40);
    jump(m, wall, 1000);
    const placedLegendary = m.mint.legendary;
    const boss = m.eventBoss()!;
    const a = enter(m, "ua");
    killPlayer(m, boss, a, "rifle");
    const created = mintedUids(m)
      .map((uid) => [...m.containers.leftInside(), ...m.containers.corpseOf(boss.rosterIndex)!.items].find((x) => x.uid === uid))
      .filter((it): it is ItemLike => !!it);
    const legendary = created.filter((it) => itemDef(it.def)?.cat === "weapon" && it.rarity >= 3).length;
    assert.ok(legendary <= BUDGET.LEGENDARY_PER_T4_ROOM, `seed ${seed}: ${legendary} legendaries in one room`);
    assert.ok(m.mint.legendary <= BUDGET.LEGENDARY_PER_T4_ROOM, `seed ${seed}: the account says ${m.mint.legendary}`);
    const bagRolledLegendary = placedLegendary > 0 && created.some((it) => m.containers.corpseOf(boss.rosterIndex)!.items.includes(it) && itemDef(it.def)?.cat === "weapon" && it.rarity === 2);
    if (bagRolledLegendary) both++;
  }
  assert.ok(both > 0, "some seed had a placed legendary and a bag weapon (the case under test)");
});
