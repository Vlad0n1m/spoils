/**
 * First raid contract: the SelfState.quest wire format, the personal crate ids, the crates' contents
 * (a blue rifle, light ammo, FREE bandages; the basic backpack in the first marked crate).
 * Run (in packages/shared): ../../apps/game-server/node_modules/.bin/tsx --test src/first-raid.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { ALPHA_LOOT } from "./alpha-loot.js";
import { FREE_KIT } from "./constants.js";
import {
  FIRST_RAID,
  QUEST_STEPS,
  decodeQuest,
  encodeQuest,
  firstRaidCrateId,
  firstRaidCrateName,
  firstRaidCrateSlot,
  isFirstRaidCrateId,
  isFirstRaidCrateKey,
  markedCrateLoot,
  questHint,
  questPassed,
  starterCrateLoot,
} from "./first-raid.js";
import { itemDef } from "./item-defs.js";
import { RARITY_COLORS, WEAPONS } from "./items.js";
import { npcAmmoDrop } from "./npc.js";
import { SelfState } from "./schema.js";

test("quest wire format: round trip, integer px, at most two marks, malformed → null", () => {
  for (const step of QUEST_STEPS) {
    const q = { step, marks: [{ x: 1200, y: 840, done: false }, { x: 16, y: 32, done: true }] };
    assert.deepEqual(decodeQuest(encodeQuest(q)), q);
  }
  assert.equal(encodeQuest({ step: "marauder", marks: [{ x: 10.4, y: 20.6, done: false }] }), "1|10,21,0");
  // The marauder's players key rides along (the client pins the marker on its sprite when it draws it).
  const target = { step: "marauder" as const, marks: [{ x: 16, y: 32, done: false, id: "npc12" }] };
  assert.equal(encodeQuest(target), "1|16,32,0,npc12");
  assert.deepEqual(decodeQuest(encodeQuest(target)), target);
  assert.deepEqual(decodeQuest("1|16,32,0,bad id!"), { step: "marauder", marks: [{ x: 16, y: 32, done: false }] }, "a malformed id is dropped");
  assert.equal(encodeQuest({ step: "marauder", marks: [{ x: 1, y: 2, done: false, id: "a;b" }] }), "1|1,2,0", "never breaks the format");
  assert.deepEqual(decodeQuest("4|"), { step: "extract", marks: [] });
  const three = encodeQuest({ step: "crates", marks: [1, 2, 3].map((i) => ({ x: i, y: i, done: false })) });
  assert.equal(decodeQuest(three)!.marks.length, 2);
  for (const bad of ["", "x|", "9|", "-1|", "1", "1|a,b,0", "|1,2,0"]) assert.equal(decodeQuest(bad), null, bad);
  assert.equal(new SelfState().quest, "", "no quest by default");
});

test("questPassed follows QUEST_STEPS; every step has a hint in both wordings", () => {
  assert.ok(questPassed("body", "marauder"));
  assert.ok(questPassed("extract", "crate"));
  assert.ok(!questPassed("crates", "crates"));
  assert.ok(!questPassed("crate", "extract"));
  for (const s of QUEST_STEPS) {
    assert.ok(questHint(s, false).length > 0 && questHint(s, true).length > 0);
  }
  assert.match(questHint("crate", true), /USE/);
  assert.match(questHint("crate", false), /F/);
});

test("personal crate ids: fr<rosterIndex>.<k>, never a supply drop / cache / body id", () => {
  assert.equal(firstRaidCrateId(12, 0), "fr12.0");
  assert.ok(isFirstRaidCrateId("fr12.0") && isFirstRaidCrateId("fr3.2"));
  for (const id of ["12", "sd1", "hc2", "fr", "fr1", "fr1.", "frx.1", "fr1.10"]) assert.ok(!isFirstRaidCrateId(id), id);
  assert.ok(isFirstRaidCrateKey("kfr4.1") && !isFirstRaidCrateKey("fr4.1") && !isFirstRaidCrateKey("c4"));
  assert.deepEqual([firstRaidCrateSlot("fr4.0"), firstRaidCrateSlot("fr4.2"), firstRaidCrateSlot("sd1")], [0, 2, -1]);
  assert.deepEqual([firstRaidCrateName("fr4.0"), firstRaidCrateName("fr4.1")], ["Starter crate", "Marked crate"]);
});

test("starter crate: a blue (rare) rifle, light ammo below a full stack, FREE bandages; with the free kit it leaves room for the first body", () => {
  const loot = starterCrateLoot();
  assert.deepEqual(loot.uniques, [{ def: "rifle", rarity: 1 }]);
  assert.equal(RARITY_COLORS[loot.uniques[0]!.rarity], 0x3d8bff, "blue");
  assert.equal(WEAPONS.rifle.ammo, "light");
  assert.deepEqual(loot.fungibles, [
    { def: "ammo_light", qty: FIRST_RAID.STARTER_AMMO },
    { def: "bandage", qty: FIRST_RAID.STARTER_BANDAGES, free: true },
  ]);
  assert.ok(FIRST_RAID.STARTER_AMMO >= WEAPONS.rifle.magSize, "a magazine more than the free kit's");
  // The free kit's FREE rounds never merge with found ones: the first (low-class) body's light rounds
  // go onto this stack, so it stays below the stack by at least that much.
  const lowBody = npcAmmoDrop("low", "pistol");
  assert.equal(lowBody.def, "ammo_light");
  assert.ok(FIRST_RAID.STARTER_AMMO + lowBody.qty <= itemDef("ammo_light")!.stack, "the first body's rounds merge in");
  // FREE bandages merge into the free kit's: one pocket for all of them.
  assert.ok(FIRST_RAID.STARTER_BANDAGES + FREE_KIT.BANDAGES <= itemDef("bandage")!.stack);
});

test("marked crates: never empty; the first always holds the basic backpack (level 1)", () => {
  const one = markedCrateLoot(1);
  assert.deepEqual(one.uniques, [{ def: FIRST_RAID.BACKPACK_DEF, rarity: 0 }]);
  assert.equal(itemDef(FIRST_RAID.BACKPACK_DEF)!.bpLevel, 1);
  const two = markedCrateLoot(2);
  for (const l of [one, two]) {
    assert.ok(l.uniques.length + l.fungibles.length >= 2);
    for (const f of l.fungibles) assert.ok(itemDef(f.def) && f.qty >= 1 && f.qty <= itemDef(f.def)!.stack, f.def);
  }
  assert.ok(one.uniques.length + two.uniques.length <= ALPHA_LOOT.MAX_PER_EXIT);
});
