/**
 * First raid on the game server (first-raid.ts, spawn.ts pickFirstRaidSpawn): the quiet spawn, the
 * personal starter / marked crates (contents, owner only), the quest chain end to end with its
 * server-sent marks, graceful skips, the extract waiver for the first raider alone, party drops, and
 * no effect on normal entries. Also: the touch flag reaches the exit report, the skin reaches Player.skin.
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/game-server/src/sim/first-raid.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FIRST_RAID,
  MATCH,
  PARTY,
  PLAYER,
  SOLID,
  TREE_CANOPY_MULT,
  WORLD,
  circleIsFree,
  decodeQuest,
  firstRaidCrateId,
  generateMap,
  hasLineOfSight,
  isFirstRaidCrateId,
  type ContainerSpot,
  type LootTier,
  type MapData,
  type NpcPost,
  type SlotKey,
} from "@extract/shared";
import type { SearchTarget } from "./containers.js";
import { killPlayer } from "./death.js";
import { makeItem } from "./items.js";
import type { Match } from "./match.js";
import { firstRaidSpots, npcPoints } from "./spawn.js";
import { addExtract, advance, enter, giveItem, npcOpts, testMap, testPost, worldMatch, type WallClock } from "./test-utils.js";
import type { PlayerRuntime } from "./types.js";

const crate = (x: number, y: number, tier: LootTier = 1): ContainerSpot => ({ x, y, kind: "crate", tier, zone: null });

/** The open test arena with four corner spawns (NW, NE, SW, SE) and, by default, a lone T1 marauder in the middle. */
function arena(o: { containers?: ContainerSpot[]; posts?: NpcPost[]; spawns?: MapData["spawns"]; trees?: Array<{ x: number; y: number }>; bushes?: MapData["bushes"] } = {}) {
  const map = testMap({ containers: o.containers ?? [], bushes: o.bushes });
  for (const t of o.trees ?? []) map.circles.push({ x: t.x, y: t.y, r: 30, f: SOLID.ALL, k: "tree" });
  map.spawns = o.spawns ?? [
    { x: 800, y: 800, side: 0 },
    { x: 4000, y: 800, side: 0 },
    { x: 800, y: 4000, side: 0 },
    { x: 4000, y: 4000, side: 0 },
  ];
  return worldMatch({ map, ...npcOpts(o.posts ?? [testPost(0, 2400, 2400)]), npcBrains: false });
}

/** Three containers within reach of (x, y). */
const three = (x: number, y: number) => [crate(x - 300, y - 200), crate(x - 500, y), crate(x, y - 450)];

/** Personal crate `k` of `rt` (0 = starter, 1–2 = marked). */
function personal(m: Match, rt: PlayerRuntime, k: number): SearchTarget | undefined {
  return m.containers.targets.get(`k${firstRaidCrateId(rt.rosterIndex, k)}`);
}

function quest(rt: PlayerRuntime) {
  const q = decodeQuest(rt.self.quest);
  assert.ok(q, `a quest (${rt.self.quest})`);
  return q;
}

function put(rt: PlayerRuntime, x: number, y: number): void {
  rt.pub.x = rt.prevX = x;
  rt.pub.y = rt.prevY = y;
}

/** A free standing point 40–90 px from (x, y) with line of sight to it. */
function standNear(m: Match, x: number, y: number): { x: number; y: number } {
  for (const d of [44, 60, 76, 90]) {
    for (let k = 0; k < 32; k++) {
      const a = (k / 32) * Math.PI * 2;
      const px = Math.round(x + Math.cos(a) * d), py = Math.round(y + Math.sin(a) * d);
      if (circleIsFree(m.idx, px, py, PLAYER.RADIUS + 2, SOLID.MOVE) && hasLineOfSight(m.idx, px, py, x, y, SOLID.MOVE)) return { x: px, y: py };
    }
  }
  throw new Error(`no free point near ${x},${y}`);
}

/** Walk up to `t` and search it until its open delay passed and everything inside is revealed. */
function search(m: Match, wall: WallClock, rt: PlayerRuntime, t: SearchTarget): void {
  const p = standNear(m, t.x, t.y);
  put(rt, p.x, p.y);
  assert.ok(m.openSearch(rt.id, t.key), `open ${t.key}`);
  advance(m, wall, t.openMs + 100);
  for (let i = 0; i < 40 && t.loot.revealed < t.loot.total; i++) advance(m, wall, 250);
}

test("spawn: the quiet entry spot with the most containers in reach; never stacked on another raider; a marauder nearby rules a spot out", () => {
  const containers = [...three(4000, 4000), crate(3700, 1100)];
  const { m } = arena({ containers });
  const a = enter(m, "newbie-a", { tutorial: true });
  assert.deepEqual([a.pub.x, a.pub.y], [4000, 4000], "three containers in reach");
  const b = enter(m, "newbie-b", { tutorial: true });
  assert.deepEqual([b.pub.x, b.pub.y], [4000, 800], "the next best (one container), not on top of the first raider");
  const { m: m2 } = arena({ containers });
  const mar = m2.npcs.squads[0]!.members[0]!;
  put(mar, 3700, 3600);
  const c = enter(m2, "newbie-c", { tutorial: true });
  assert.deepEqual([c.pub.x, c.pub.y], [4000, 800], "a marauder off its post next to the best spot");
  for (const p of npcPoints(m2)) assert.ok(Math.hypot(p.x - c.pub.x, p.y - c.pub.y) >= FIRST_RAID.NPC_CLEAR_PX);
});

test("starter crate: personal, in sight in front of the spawn, a blue smg / rifle, a stack of light ammo and bandages", () => {
  const { m } = arena({ containers: three(4000, 4000) });
  const rt = enter(m, "newbie", { tutorial: true });
  const t = personal(m, rt, 0);
  assert.ok(t, "a starter crate");
  assert.equal(t.kind, "personal");
  assert.ok(isFirstRaidCrateId(t.corpse!.id));
  const d = Math.hypot(t.x - rt.pub.x, t.y - rt.pub.y);
  assert.ok(d >= 100 && d <= 240, `right in front (${d.toFixed(0)} px)`);
  assert.ok((t.x - rt.pub.x) * (2400 - rt.pub.x) + (t.y - rt.pub.y) * (2400 - rt.pub.y) > 0, "facing into the map");
  assert.ok(hasLineOfSight(m.idx, rt.pub.x, rt.pub.y, t.x, t.y, SOLID.MOVE));
  const off = Math.abs(Math.atan2(Math.sin(Math.atan2(t.y - rt.pub.y, t.x - rt.pub.x) - rt.pub.aim), Math.cos(Math.atan2(t.y - rt.pub.y, t.x - rt.pub.x) - rt.pub.aim)));
  assert.ok(off < Math.PI / 4, `the raider faces into the map, the crate in view (${off.toFixed(2)} rad off)`);
  const [gun, ...rest] = t.items;
  assert.ok((FIRST_RAID.STARTER_GUNS as readonly string[]).includes(gun!.def), gun!.def);
  assert.equal(gun!.rarity, 1, "rare = blue");
  assert.ok(gun!.uid && m.ledger.known.get(gun!.uid)?.origin === "first_raid", "minted for the first raid (extractable)");
  assert.equal(m.firstRaid.ownerOf(gun!.uid), rt, "owned by this raider");
  assert.deepEqual(rest.map((it) => [it.def, it.qty, it.flags]), [["ammo_light", FIRST_RAID.STARTER_AMMO, 0], ["bandage", FIRST_RAID.STARTER_BANDAGES, 0]]);
  const q = quest(rt);
  assert.equal(q.step, "crate");
  assert.deepEqual(q.marks.map((p) => [p.x, p.y]), [[t.x, t.y]]);
  // Only its owner sees and opens it.
  const other = enter(m, "veteran");
  const p = standNear(m, t.x, t.y);
  put(other, p.x, p.y);
  assert.ok(m.aoi.allowed(t.corpse!, rt.rosterIndex));
  assert.ok(!m.aoi.allowed(t.corpse!, other.rosterIndex), "hidden from everyone else");
  assert.equal(m.openSearch(other.id, t.key), false);
  assert.equal(m.containers.nearestOpenable(other), -1);
});

test("personal crates stand in the open when it fits: never under a tree crown or a bush, where the leaves would hide them", () => {
  const { m: open } = arena({ containers: three(4000, 4000) });
  const t0 = personal(open, enter(open, "newbie", { tutorial: true }), 0)!;
  // A tree right where the crate stood and a bush just past it: the crate moves out from under both.
  const tree = { x: t0.x, y: t0.y };
  const bush = { x: t0.x + (t0.x - 4000) * 0.6, y: t0.y + (t0.y - 4000) * 0.6, r: 70 };
  const { m } = arena({ containers: three(4000, 4000), trees: [tree], bushes: [bush] });
  const rt = enter(m, "newbie", { tutorial: true });
  const t = personal(m, rt, 0)!;
  assert.ok(t, "a starter crate");
  const crown = 30 * TREE_CANOPY_MULT + FIRST_RAID.CRATE_RADIUS;
  assert.ok(Math.hypot(t.x - tree.x, t.y - tree.y) >= crown, `clear of the crown (${t.x},${t.y})`);
  assert.ok(Math.hypot(t.x - bush.x, t.y - bush.y) >= bush.r + FIRST_RAID.CRATE_RADIUS, "clear of the bush");
  const d = Math.hypot(t.x - rt.pub.x, t.y - rt.pub.y);
  assert.ok(d >= 100 && d <= 240, `still right in front (${d.toFixed(0)} px)`);
  assert.ok(hasLineOfSight(m.idx, rt.pub.x, rt.pub.y, t.x, t.y, SOLID.MOVE));
});

test("the chain: crate → marauder (server-sent mark) → body → two marked crates (one backpack) → extract, open from the entry", () => {
  const { m, wall } = arena({ containers: three(4000, 4000) });
  const rt = enter(m, "newbie", { tutorial: true });
  assert.equal(rt.self.extractArmAt, rt.self.enteredAt, "the minimum stay is waived");
  const starter = personal(m, rt, 0)!;
  search(m, wall, rt, starter);
  assert.equal(m.invTakeAll(rt.id), null, "everything fits the free kit's pockets");
  const gunUid = starter.items[0]!.uid;
  assert.equal(rt.stats.containersSearched, 1, "counts as a container (XP, the tutorial pass task)");

  let q = quest(rt);
  assert.equal(q.step, "marauder");
  const mar = m.npcs.squads[0]!.members[0]!;
  assert.equal(m.firstRaid.runOf(rt)!.target, mar);
  assert.ok(Math.hypot(q.marks[0]!.x - mar.pub.x, q.marks[0]!.y - mar.pub.y) <= FIRST_RAID.POS_QUANT_PX, "where the marauder is (fog hides it)");
  assert.equal(q.marks[0]!.id, mar.id, "with its players key (the client follows its sprite in view)");
  put(mar, mar.pub.x + 200, mar.pub.y);
  advance(m, wall, FIRST_RAID.REFRESH_MS + 50);
  assert.ok(Math.abs(quest(rt).marks[0]!.x - mar.pub.x) <= FIRST_RAID.POS_QUANT_PX, "the mark follows it");

  killPlayer(m, mar, rt, "smg");
  q = quest(rt);
  assert.equal(q.step, "body");
  const body = m.containers.corpseOf(mar.rosterIndex)!;
  assert.deepEqual([q.marks[0]!.x, q.marks[0]!.y], [Math.round(body.x), Math.round(body.y)]);
  search(m, wall, rt, body);

  q = quest(rt);
  assert.equal(q.step, "crates");
  const marked = [personal(m, rt, 1)!, personal(m, rt, 2)!];
  assert.ok(marked[0] && marked[1], "two marked crates");
  for (const t of marked) {
    const d = Math.hypot(t.x - rt.pub.x, t.y - rt.pub.y);
    assert.ok(d >= FIRST_RAID.MARKED_MIN_PX && d <= FIRST_RAID.MARKED_MAX_PX, `${d.toFixed(0)} px away`);
    assert.ok(m.aoi.allowed(t.corpse!, rt.rosterIndex));
  }
  assert.deepEqual(q.marks.map((p) => [p.x, p.y, p.done]), marked.map((t) => [t.x, t.y, false]));
  const pack = marked[0]!.items.find((it) => it.def === FIRST_RAID.BACKPACK_DEF);
  assert.ok(pack?.uid, "the first marked crate always holds the basic backpack");
  // Any order: the second one first.
  search(m, wall, rt, marked[1]!);
  q = quest(rt);
  assert.equal(q.step, "crates");
  assert.deepEqual(q.marks.map((p) => p.done), [false, true], "a check per crate");
  search(m, wall, rt, marked[0]!);
  assert.equal(m.invTakeAll(rt.id), null);
  assert.equal(rt.self.slots.get("bp")?.def, FIRST_RAID.BACKPACK_DEF);

  const ex = addExtract(m, rt.pub.x + 600, rt.pub.y);
  advance(m, wall, FIRST_RAID.REFRESH_MS + 50);
  q = quest(rt);
  assert.equal(q.step, "extract");
  assert.deepEqual(q.marks.map((p) => [p.x, p.y]), [[ex.x, ex.y]]);
  assert.ok(m.clock - rt.self.enteredAt < WORLD.EXTRACT_ARM_MS, "well inside the usual minimum stay");
  put(rt, ex.x, ex.y);
  advance(m, wall, MATCH.EXTRACT_CHANNEL_MS + 200);
  assert.equal(rt.pub.alive, false);
  const rep = m.exitReports.find((r) => r.userId === "newbie")!;
  assert.equal(rep.exit, "extract");
  assert.equal(rep.firstRaid, 4, "left on the last step: the chain is complete");
  assert.deepEqual(new Set(rep.firstRaidFound), new Set([gunUid, pack.uid]), "the gun and the backpack are its own finds");
  assert.equal(rep.alphaFound, undefined, "no tradable alpha loot");
  assert.equal(quest(rt).step, "done");
});

test("the crates' uniques belong to their first raider: picked up and extracted by anyone else they are never reported as found", () => {
  const { m, wall } = arena({ containers: three(4000, 4000) });
  const rt = enter(m, "newbie", { tutorial: true });
  const vet = enter(m, "veteran");
  const starter = personal(m, rt, 0)!;
  search(m, wall, rt, starter);
  assert.equal(m.invTakeAll(rt.id), null);
  const gun = starter.items[0]!;
  const key = [...rt.self.slots.entries()].find(([, it]) => it.uid === gun.uid)![0] as SlotKey;
  // The newcomer drops the gun; the veteran picks it up and extracts with it.
  assert.equal(m.invDrop(rt.id, { key, uid: gun.uid, def: gun.def }), null);
  const g = [...m.ground.all()].find((x) => x.item.uid === gun.uid)!;
  put(vet, g.schema.x + 20, g.schema.y);
  assert.ok(m.interact(vet.id));
  assert.ok([...vet.self.slots.values()].some((it) => it.uid === gun.uid), "the veteran carries it");
  const ex = addExtract(m, vet.pub.x + 400, vet.pub.y);
  advance(m, wall, WORLD.EXTRACT_ARM_MS);
  put(vet, ex.x, ex.y);
  advance(m, wall, MATCH.EXTRACT_CHANNEL_MS + 200);
  const rep = m.exitReports.find((r) => r.userId === "veteran")!;
  assert.equal(rep.exit, "extract");
  assert.ok(rep.extracted.some((s) => s.uid === gun.uid), "carried out (the ledger is closed)");
  assert.equal(rep.firstRaidFound, undefined, "not the veteran's find");
  assert.equal(rep.alphaFound, undefined, "never tradable alpha loot either");
  assert.deepEqual(m.ledgerGaps(), []);
});

test("target: an isolated low-tier marauder beats a nearer squad, a nearer lone one next to that squad and a nearer higher tier; one killed by someone else is replaced; none left skips to the crates", () => {
  const { m, wall } = arena({
    spawns: [{ x: 800, y: 2400, side: 0 }],
    posts: [
      testPost(0, 1500, 3300, { size: [3, 3] }),
      testPost(1, 2600, 2400),
      testPost(2, 1500, 1500, { tier: 3, kind: "poi" }),
      // A lone post four times nearer, but next to the squad (the Quarry, E2E 12.10): the squad joins in.
      testPost(3, 1250, 2700),
    ],
  });
  const rt = enter(m, "newbie", { tutorial: true });
  const vet = enter(m, "veteran");
  search(m, wall, rt, personal(m, rt, 0)!);
  put(rt, 800, 2400);
  const run = m.firstRaid.runOf(rt)!;
  // The first pick happened at the crate (rt stood there): re-pick from the spawn.
  (run as { target: PlayerRuntime | null }).target = null;
  advance(m, wall, FIRST_RAID.REFRESH_MS + 50);
  const lone = m.npcs.squads.find((s) => s.post?.id === 1)!.members[0]!;
  assert.equal(run.target, lone, "the isolated T1 marauder");
  killPlayer(m, lone, vet, "rifle");
  advance(m, wall, FIRST_RAID.REFRESH_MS + 50);
  assert.ok(run.target && run.target !== lone && run.target.pub.alive, "another target");
  assert.equal(quest(rt).step, "marauder");
  for (const n of m.npcs.runtimes()) if (n.pub.alive) killPlayer(m, n, vet, "rifle");
  advance(m, wall, FIRST_RAID.REFRESH_MS + 50);
  assert.equal(quest(rt).step, "crates", "nothing left to take down (and no body of its own to search)");
});

test("body: skipped once someone else emptied it", () => {
  const { m, wall } = arena();
  const rt = enter(m, "newbie", { tutorial: true });
  const vet = enter(m, "veteran");
  search(m, wall, rt, personal(m, rt, 0)!);
  const mar = m.npcs.squads[0]!.members[0]!;
  killPlayer(m, mar, rt, "smg");
  assert.equal(quest(rt).step, "body");
  const body = m.containers.corpseOf(mar.rosterIndex)!;
  // Bodies always carry ammo (npc-econ): one here whatever this marauder's bag rolled.
  assert.ok(m.containers.addToUntouched(body, makeItem("ammo_light", { qty: 30 })));
  giveItem(m, vet.id, "backpack_3", "bp");
  search(m, wall, vet, body);
  advance(m, wall, FIRST_RAID.REFRESH_MS + 50);
  assert.equal(quest(rt).step, "body", "only searched by someone else: still there");
  m.invTakeAll(vet.id);
  assert.ok(body.emptied);
  advance(m, wall, FIRST_RAID.REFRESH_MS + 50);
  assert.equal(quest(rt).step, "crates");
});

test("normal entries: no quest, no personal crates, the usual extract arm, no firstRaid in the report — next to a first raider", () => {
  const { m, wall } = arena({ containers: three(4000, 4000) });
  const vet = enter(m, "veteran");
  assert.equal(vet.self.quest, "");
  assert.equal(vet.self.extractArmAt, vet.self.enteredAt + WORLD.EXTRACT_ARM_MS);
  assert.ok(![...m.state.corpses.keys()].some(isFirstRaidCrateId));
  const n = enter(m, "newbie", { tutorial: true });
  assert.equal(n.self.extractArmAt, n.self.enteredAt, "the first raider alone");
  assert.equal(vet.self.extractArmAt, vet.self.enteredAt + WORLD.EXTRACT_ARM_MS);
  const ex = addExtract(m, 2400, 1200);
  put(vet, ex.x - 30, ex.y);
  put(n, ex.x + 30, ex.y);
  advance(m, wall, MATCH.EXTRACT_CHANNEL_MS + 200);
  assert.equal(vet.pub.alive, true, "the veteran waits out the minimum stay");
  assert.equal(n.pub.alive, false, "the first raider is out");
  const rep = m.exitReports.find((r) => r.userId === "newbie")!;
  assert.deepEqual([rep.exit, rep.firstRaid], ["extract", 0]);
  const gun = personal(m, n, 0)!.items[0]!;
  m.wipe();
  assert.equal(m.exitReports.find((r) => r.userId === "veteran")!.firstRaid, undefined);
  assert.ok(m.report!.leftOnMap.some((s) => s.uid === gun.uid), "an unopened starter crate's gun is left on the map (strict ledger)");
});

test("party drop: a first raider lands with its drop and still gets its own crate and chain", () => {
  const { m } = arena();
  const lead = enter(m, "leader", { partyId: "p1", dropId: "d1" });
  const n = enter(m, "newbie", { partyId: "p1", dropId: "d1", tutorial: true });
  const d = Math.hypot(n.pub.x - lead.pub.x, n.pub.y - lead.pub.y);
  assert.ok(d >= PARTY.SPAWN_MIN_PX - 1 && d <= PARTY.SPAWN_NEAR_PX + 1, `with the drop (${d.toFixed(0)} px)`);
  const t = personal(m, n, 0)!;
  assert.ok(t);
  assert.ok(!m.aoi.allowed(t.corpse!, lead.rosterIndex), "the mate does not see it");
  assert.equal(quest(n).step, "crate");
  assert.equal(lead.self.quest, "");
});

test("Steppe: a quiet spawn, a starter crate in sight, a marauder target and marked crates within reach", () => {
  const steppe = generateMap("steppe");
  const { m, wall } = worldMatch({ map: steppe, lootSeed: 11, emptyWorld: false, npcBrains: false, worldEvents: false });
  const quietSpot = (p: { x: number; y: number }) => npcPoints(m).every((q) => Math.hypot(q.x - p.x, q.y - p.y) >= FIRST_RAID.NPC_CLEAR_PX);
  // Map-agnostic: the layout (and its posts) may change; whenever a quiet entry spot exists it is taken.
  const anyQuiet = m.entrySpots().some(quietSpot);
  const rt = enter(m, "newbie", { tutorial: true });
  if (anyQuiet) assert.ok(quietSpot(rt.pub), "no NPC near the spawn");
  const near = steppe.containers.filter((c) => c.kind !== "stash" && Math.hypot(c.x - rt.pub.x, c.y - rt.pub.y) <= FIRST_RAID.CONTAINER_REACH_PX);
  assert.ok(near.length >= 1, `${near.length} containers in reach`);
  assert.ok(firstRaidSpots(m, m.entrySpots()).some((s) => s.x === rt.pub.x && s.y === rt.pub.y), "one of the quiet spots with the most containers");
  const starter = personal(m, rt, 0)!;
  assert.ok(starter, "a starter crate");
  assert.ok(hasLineOfSight(m.idx, rt.pub.x, rt.pub.y, starter.x, starter.y, SOLID.MOVE));
  search(m, wall, rt, starter);
  const target = m.firstRaid.runOf(rt)!.target;
  assert.ok(target?.pub.alive, "a marauder to take down");
  killPlayer(m, target, rt, "smg");
  search(m, wall, rt, m.containers.corpseOf(target.rosterIndex)!);
  assert.equal(quest(rt).step, "crates");
  const marked = [personal(m, rt, 1), personal(m, rt, 2)].filter((t): t is SearchTarget => !!t);
  assert.equal(marked.length, 2);
  for (const t of marked) {
    const d = Math.hypot(t.x - rt.pub.x, t.y - rt.pub.y);
    assert.ok(d >= FIRST_RAID.MARKED_MIN_PX && d <= FIRST_RAID.MARKED_MAX_PX);
    standNear(m, t.x, t.y);
  }
  advance(m, wall, 1_000);
});

test("touch flag → exit report; skin → Player.skin", () => {
  const { m, wall } = worldMatch({ map: testMap() });
  const a = enter(m, "phone", { skin: "s-alpha-veteran" });
  const b = enter(m, "desk");
  assert.equal(a.pub.skin, 1);
  assert.equal(b.pub.skin, 0);
  a.touch = true;
  wall.t += 1;
  m.wipe();
  assert.equal(m.exitReports.find((r) => r.userId === "phone")?.touch, true);
  assert.equal(m.exitReports.find((r) => r.userId === "desk")?.touch, undefined);
});
