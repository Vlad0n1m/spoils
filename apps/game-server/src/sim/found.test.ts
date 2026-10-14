/**
 * GS P-2 "впервые найдено" for junk (sim/found.ts): an extract's junk lines carry foundQty — the units the extractor
 * first took from the game this session. A supply crate, a container, an NPC body and the map's floor are finds; a
 * human body and another raider's drop are not; one's own drop picked up again is.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { type SettledItem, type SlotKey } from "@extract/shared";
import { killPlayer } from "./death.js";
import { extractPlayer } from "./extraction.js";
import { FOUND_TRACKED_CATS, foundTracked, markFound } from "./found.js";
import { makeItem } from "./items.js";
import type { Match } from "./match.js";
import { advance, enter, giveItem, jump, testMap, worldMatch, type WallClock } from "./test-utils.js";
import type { PlayerRuntime } from "./types.js";

function put(rt: PlayerRuntime, x: number, y: number): void {
  rt.pub.x = rt.prevX = x;
  rt.pub.y = rt.prevY = y;
}

/** A raider with a big backpack (room for every test stack). */
function raider(m: Match, user: string): PlayerRuntime {
  const rt = enter(m, user);
  giveItem(m, rt.id, "backpack_3", "bp" as SlotKey);
  return rt;
}

function room(): { m: Match; wall: WallClock } {
  const r = worldMatch({ map: testMap(), mode: "live", mint: true });
  jump(r.m, r.wall, 1000);
  return r;
}

/** Open search target `key` next to `rt` and take everything. */
function takeAll(m: Match, wall: WallClock, rt: PlayerRuntime, key: string, x: number, y: number): void {
  put(rt, x - 30, y);
  assert.ok(m.openSearch(rt.id, key), `opened ${key}`);
  advance(m, wall, 15_000);
  assert.equal(m.invTakeAll(rt.id), null);
}

const junkLines = (rt: PlayerRuntime): SettledItem[] => (rt.exitReport?.extracted ?? []).filter((l) => foundTracked(l.def));
const qtyOf = (lines: SettledItem[], def: string) => lines.filter((l) => l.def === def).reduce((a, l) => a + l.qty, 0);
const foundOf = (lines: SettledItem[], def: string) => lines.filter((l) => l.def === def).reduce((a, l) => a + (l.foundQty ?? 0), 0);

test("found junk: a supply crate is a find; the extract line says so; dog tags are never found loot", () => {
  const { m, wall } = room();
  const a = raider(m, "uaaaaaaa-0000-4000-8000-000000000001");
  m.containers.addSupplyDrop("sdA", 2000, 2000, [makeItem("junk_bolts", { qty: 4 }), makeItem("junk_gpu", { qty: 1 })]);
  takeAll(m, wall, a, "ksdA", 2000, 2000);
  giveItem(m, a.id, "junk_dogtag", "b9" as SlotKey, { label: "X", lvl: 3 });
  extractPlayer(m, a);
  const lines = junkLines(a);
  assert.equal(foundOf(lines, "junk_bolts"), 4);
  assert.equal(foundOf(lines, "junk_gpu"), 1);
  const tag = a.exitReport!.extracted.find((l) => l.def === "junk_dogtag")!;
  assert.equal(tag.foundQty, undefined, "a dog tag carries no find mark");
  assert.ok(FOUND_TRACKED_CATS.has("junk"));
});

test("found junk: a human body and another raider's drop are not the taker's finds; one's own drop comes back", () => {
  const { m, wall } = room();
  const a = raider(m, "uaaaaaaa-0000-4000-8000-000000000002");
  const b = raider(m, "ubbbbbbb-0000-4000-8000-000000000002");
  // A finds 5 bolts in a crate, drops 2 at its feet; B picks them up: not B's find.
  m.containers.addSupplyDrop("sdB", 1500, 1500, [makeItem("junk_bolts", { qty: 5 })]);
  takeAll(m, wall, a, "ksdB", 1500, 1500);
  const key = [...a.self.slots.entries()].find(([, it]) => it.def === "junk_bolts")![0] as SlotKey;
  assert.equal(m.invDrop(a.id, { key, qty: 2, uid: "", def: "junk_bolts" }), null);
  const pile = [...m.ground.byId.values()].find((g) => g.item.def === "junk_bolts")!;
  put(b, pile.schema.x + 10, pile.schema.y);
  assert.ok(m.pickupItem(b.id, pile.schema.id));
  // B also carries 3 gpus it found itself; B dies, A takes B's body: nothing in it is A's find.
  m.containers.addSupplyDrop("sdC", 3000, 1500, [makeItem("junk_gpu", { qty: 3 })]);
  takeAll(m, wall, b, "ksdC", 3000, 1500);
  const rng = m.rng;
  m.rng = () => 0.999;
  killPlayer(m, b, a, "rifle");
  m.rng = rng;
  const body = m.containers.corpseOf(b.rosterIndex)!;
  takeAll(m, wall, a, body.key, body.x, body.y);
  extractPlayer(m, a);
  const lines = junkLines(a);
  assert.equal(qtyOf(lines, "junk_bolts"), 5, "A's 3 bolts and B's 2 from the body");
  assert.equal(foundOf(lines, "junk_bolts"), 3, "only the 3 A kept count: the 2 it dropped left its book with the drop");
  assert.equal(qtyOf(lines, "junk_gpu"), 3);
  assert.equal(foundOf(lines, "junk_gpu"), 0, "B's finds from B's body are not A's");

  // Own drop, picked up again: found again.
  const { m: m2, wall: w2 } = room();
  const c = raider(m2, "ucccccccc-0000-4000-8000-00000000003");
  m2.containers.addSupplyDrop("sdD", 1500, 1500, [makeItem("junk_bolts", { qty: 5 })]);
  takeAll(m2, w2, c, "ksdD", 1500, 1500);
  const k2 = [...c.self.slots.entries()].find(([, it]) => it.def === "junk_bolts")![0] as SlotKey;
  assert.equal(m2.invDrop(c.id, { key: k2, qty: 5, uid: "", def: "junk_bolts" }), null);
  const own = [...m2.ground.byId.values()].find((g) => g.item.def === "junk_bolts")!;
  put(c, own.schema.x + 10, own.schema.y);
  assert.ok(m2.pickupItem(c.id, own.schema.id));
  extractPlayer(m2, c);
  assert.equal(foundOf(junkLines(c), "junk_bolts"), 5);
});

test("found junk: the map's own floor is a find; markFound allocates in line order and never above qty", () => {
  const { m } = room();
  const a = raider(m, "uaaaaaaa-0000-4000-8000-000000000004");
  m.ground.add(m, makeItem("junk_wires", { qty: 2 }), a.pub.x + 10, a.pub.y);
  const g = [...m.ground.byId.values()].find((x) => x.item.def === "junk_wires")!;
  assert.equal(g.by, "", "a world spawn");
  assert.ok(m.pickupItem(a.id, g.schema.id));
  extractPlayer(m, a);
  assert.equal(foundOf(junkLines(a), "junk_wires"), 2);

  const rt = { found: { have: new Map([["junk_bolts", 3]]), dropped: new Map() }, isNpc: false } as unknown as PlayerRuntime;
  const out = markFound(rt, [
    { uid: "", def: "junk_bolts", qty: 2, rarity: 0, dur: 0 },
    { uid: "", def: "junk_bolts", qty: 4, rarity: 0, dur: 0 },
    { uid: "u1", def: "rifle", qty: 1, rarity: 0, dur: 90 },
    { uid: "", def: "ammo_light", qty: 30, rarity: 0, dur: 0 },
  ]);
  assert.deepEqual(out.map((l) => l.foundQty), [2, 1, undefined, undefined]);
});
