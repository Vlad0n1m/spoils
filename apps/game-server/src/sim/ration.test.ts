/**
 * Guild ration in a raid (WP-12, docs/GUILD_SEASON_RULES.md §4.4): a `ration_*` loadout entry is carried as
 * its base def with ITEM_FLAG.RATION — the clients' reload and heal use it as is, the HUD counts it — and the
 * server keeps it bound: it never merges with a bought stack, cannot be dropped, never reaches the corpse
 * (it vanishes at death), never goes on the ground when a swap displaces it (sim/containers.ts takeSlot: with
 * room it moves to another slot, still a ration; without room it vanishes), and leaves at the extract as
 * `ration_*` again (the web puts it back as a ration, never as bought ammo).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ITEM_FLAG, type ContainerSpot, type SlotKey } from "@extract/shared";
import { ammoCount, consumeUnits, placeItem } from "./bag.js";
import { takeFromLoot } from "./containers.js";
import { killPlayer } from "./death.js";
import { extractPlayer } from "./extraction.js";
import { makeItem, toSettled } from "./items.js";
import { advance, enter, giveItem, ids, place, rtOf, run, snapshotOf, testMap, testMatch, worldMatch } from "./test-utils.js";

const rationKit = (user: string) =>
  snapshotOf(user, [
    { def: "pistol", key: "w1" as SlotKey, uid: `uid-${user}-pistol` },
    { def: "ration_ammo_light", key: "p0" as SlotKey, qty: 60 },
    { def: "ammo_light", key: "p1" as SlotKey, qty: 30 },
    { def: "ration_bandage", key: "p2" as SlotKey, qty: 1 },
  ]);

test("ration: makeItem carries the base def with the RATION bit; toSettled reports the ration def again", () => {
  const it = makeItem("ration_ammo_light", { qty: 60 });
  assert.equal(it.def, "ammo_light");
  assert.equal(it.flags & ITEM_FLAG.RATION, ITEM_FLAG.RATION);
  assert.equal(toSettled(it).def, "ration_ammo_light");
  assert.equal(toSettled(makeItem("ammo_light", { qty: 5 })).def, "ammo_light");
});

test("ration: loaded from the loadout, never merged with bought ammo, counted and used first", () => {
  const { m, wall } = worldMatch();
  const rt = enter(m, "ru", { snapshot: rationKit("ru") });
  advance(m, wall, 100);
  const s = rt.self.slots;
  assert.equal(s.get("p0")!.def, "ammo_light");
  assert.ok(s.get("p0")!.flags & ITEM_FLAG.RATION);
  assert.equal(s.get("p1")!.flags & ITEM_FLAG.RATION, 0);
  assert.equal(s.get("p2")!.def, "bandage");
  // The free kit's FREE stacks fill empty spots; set them aside to look at the paid and ration stacks.
  for (const [k, it] of [...s.entries()]) if (it.flags & ITEM_FLAG.FREE && !it.uid) s.delete(k);
  assert.equal(ammoCount(rt, "light"), 90, "the HUD and the reload see both stacks");
  // A picked-up stack of bought ammo never joins the ration.
  placeItem(rt, makeItem("ammo_light", { qty: 5 }), 5);
  assert.equal(s.get("p0")!.qty, 60);
  assert.equal(consumeUnits(rt, "ammo_light", 10), 10);
  assert.equal(s.get("p0")!.qty, 50, "the ration goes first (it would vanish at death anyway)");
});

test("ration: INV_DROP is refused (bound) and nothing reaches the ground", () => {
  const { m, wall } = worldMatch();
  const rt = enter(m, "rd", { snapshot: rationKit("rd") });
  advance(m, wall, 100);
  assert.equal(m.invDrop(rt.id, { key: "p0", uid: "", def: "ammo_light" }), "bound");
  assert.equal(m.invDrop(rt.id, { key: "p0", uid: "", def: "ammo_light", qty: 1 }), "bound");
  assert.equal([...m.ground.all()].length, 0);
  assert.equal(rt.self.slots.get("p0")!.qty, 60);
  // Bought ammo still drops.
  assert.equal(m.invDrop(rt.id, { key: "p1", uid: "", def: "ammo_light" }), null);
  assert.equal([...m.ground.all()].length, 1);
});

test("ration: it vanishes at death — the body holds the bought ammo, never the ration", () => {
  const { m, wall } = worldMatch();
  const victim = enter(m, "rv", { snapshot: rationKit("rv") });
  const killer = enter(m, "rk", {});
  advance(m, wall, 100);
  m.rng = () => 0.99;
  killPlayer(m, victim, killer, "rifle");
  const body = m.containers.corpseOf(victim.rosterIndex)!;
  const inside = m.containers.remaining(body);
  assert.ok(inside.some((i) => i.def === "ammo_light" && i.qty === 30 && !(i.flags & ITEM_FLAG.RATION)));
  assert.ok(inside.every((i) => !(i.flags & ITEM_FLAG.RATION)), "no ration in the body");
  assert.ok(!inside.some((i) => i.def === "bandage"), "the ration bandage is gone too");
});

test("ration: the extract reports it as ration_* (back to the stash as a ration)", () => {
  const { m, wall } = worldMatch();
  const rt = enter(m, "rx", { snapshot: rationKit("rx") });
  advance(m, wall, 100);
  extractPlayer(m, rt);
  const out = rt.exitReport!.extracted;
  assert.deepEqual(
    out.filter((i) => !i.uid).map((i) => [i.def, i.qty]).sort(),
    [["ammo_light", 30], ["ration_ammo_light", 60], ["ration_bandage", 1]].sort(),
  );
});

/**
 * A one-player match with a crate of 30 bought light ammo next to the player, who carries a 60-round ration
 * in p0 and junk in the other pockets (`roomy`: p3 left empty); no backpack. The crate is open and searched.
 */
function rationSwap(roomy: boolean) {
  const crate: ContainerSpot = { x: 1100, y: 1500, kind: "crate", tier: 1, zone: null };
  const m = testMatch(1, { map: testMap({ containers: [crate] }) });
  m.containers.roll = () => [makeItem("ammo_light", { qty: 30 })];
  const [a] = ids(m);
  place(m, a!, 1040, 1500);
  const rt = rtOf(m, a!);
  const s = rt.self.slots;
  for (const k of [...s.keys()]) if (/^(p\d|b\d+|bp)$/.test(k)) s.delete(k);
  giveItem(m, a!, "ration_ammo_light", "p0" as SlotKey, { qty: 60 });
  for (const k of roomy ? ["p1", "p2"] : ["p1", "p2", "p3"]) giveItem(m, a!, "junk_gpu", k as SlotKey);
  assert.ok(m.interact(a!));
  run(m, 5_000);
  const loot = m.state.loot.get("c0")!;
  const key = [...loot.slots.keys()][0]!;
  return { m, rt, s, key };
}

test("ration: a take onto its slot moves it to a free slot, still a ration", () => {
  const { m, rt, s, key } = rationSwap(true);
  assert.equal(takeFromLoot(m, rt, { from: "loot", key, uid: "", def: "ammo_light", to: "p0" as SlotKey }), null);
  assert.equal(s.get("p0")!.qty, 30);
  assert.equal(s.get("p0")!.flags & ITEM_FLAG.RATION, 0, "the bought stack sits in p0");
  assert.equal(s.get("p3")!.qty, 60);
  assert.equal(s.get("p3")!.flags & ITEM_FLAG.RATION, ITEM_FLAG.RATION, "the ration moved, still bound");
  assert.equal(m.ground.byId.size, 0);
});

test("ration: displaced by a take with no room left, it vanishes and never reaches the ground", () => {
  const { m, rt, s, key } = rationSwap(false);
  assert.equal(takeFromLoot(m, rt, { from: "loot", key, uid: "", def: "ammo_light", to: "p0" as SlotKey }), null);
  assert.equal(s.get("p0")!.def, "ammo_light");
  assert.equal(s.get("p0")!.qty, 30);
  assert.equal(s.get("p0")!.flags & ITEM_FLAG.RATION, 0);
  assert.equal([...s.values()].filter((i) => i.flags & ITEM_FLAG.RATION).length, 0, "the ration is gone");
  assert.equal(m.ground.byId.size, 0, "nothing on the ground (a bought stack would have dropped there)");
});
