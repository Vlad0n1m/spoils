import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AUTOSELL,
  CONSUMABLES_CR,
  COSMETICS,
  CONTAINER,
  CR,
  MARKET,
  MARKET_CURRENCIES,
  armorPct,
  armorPoints,
  cosmeticDef,
  crCosmetics,
  crMarketFee,
  dogTagPairMult,
  junkSellCr,
  levelForXp,
  nextAutosellMult,
  rollContainerFungibles,
  templateKey,
  xpForExit,
  xpToNext,
} from "./economy.js";
import { CR_FLOW, ITEM_SINKS } from "./tile-loot.js";
import { DOG_TAG, JUNK_IDS, dogTagCr, itemDef, junkCredits } from "./item-defs.js";
import { ARMOR } from "./items.js";


/** The fungibles a container rolls (rollContainerFungibles items; bonus roll as the caller says). */
const containerFungibles = (...a: Parameters<typeof rollContainerFungibles>) => rollContainerFungibles(...a).items;
test("starting balance is 1000 CR", () => {
  assert.equal(CR.START_BALANCE, 1000);
});

test("nextAutosellMult (loot v2): ±5%/day inside [CR_FLOW.AUTOSELL.MIN, 1.0] on the 800–2 500 CR band, needs a sample of 50", () => {
  assert.equal(AUTOSELL.BAL_LO, CR_FLOW.AUTOSELL.BAL_LO);
  assert.equal(AUTOSELL.BAL_HI, CR_FLOW.AUTOSELL.BAL_HI);
  assert.equal(AUTOSELL.MIN, CR_FLOW.AUTOSELL.MIN);
  assert.equal(nextAutosellMult(1, 50_000, AUTOSELL.MIN_SAMPLE - 1), 1, "small sample: unchanged");
  assert.ok(Math.abs(nextAutosellMult(1, 3000, 100) - 0.95) < 1e-12);
  assert.ok(Math.abs(nextAutosellMult(0.5, 300, 100) - 0.525) < 1e-12);
  assert.equal(nextAutosellMult(1, 300, 100), AUTOSELL.MAX, "never above ×1");
  assert.equal(nextAutosellMult(0.8, 1600, 100), 0.8, "inside the band");
  assert.equal(nextAutosellMult(0.26, 9000, 100), AUTOSELL.MIN);
  assert.equal(nextAutosellMult(1.3, 600, 100), AUTOSELL.MAX, "an old stored 1.3 is clamped");
  assert.equal(nextAutosellMult(1.3, 600, 1), AUTOSELL.MAX, "clamped even on a small sample");
  // A long inflationary streak converges to the floor and stays there.
  let m = 1;
  for (let d = 0; d < 100; d++) m = nextAutosellMult(m, 20_000, 500);
  assert.equal(m, AUTOSELL.MIN);
});

test("junkSellCr: per-line floor, ignores non-junk, dog tags by level, pair rule, trader bonus", () => {
  const items = [
    { def: "junk_apple", qty: 3 },
    { def: "rifle", qty: 1 },
    { def: "junk_dogtag", qty: 1, lvl: 4, label: "bob" },
    { def: "junk_gpu", qty: 1 },
    { def: "nope", qty: 9 },
  ];
  const r = junkSellCr(items, 1);
  assert.deepEqual(r.lines, [
    { def: "junk_apple", qty: 3, cr: 60 },
    { def: "junk_dogtag", qty: 1, cr: dogTagCr(4), label: "bob" },
    { def: "junk_gpu", qty: 1, cr: 1500 },
  ]);
  assert.equal(r.total, 60 + dogTagCr(4) + 1500);
  assert.equal(r.total, junkCredits(items), "mult 1 equals the shared junkCredits");
  const low = junkSellCr([{ def: "junk_bolts", qty: 3 }], 0.97);
  assert.equal(low.total, Math.floor(30 * 3 * 0.97));
  assert.equal(junkSellCr([{ def: "junk_gpu", qty: 1 }], 1, 0.1).total, 1650);
  // The pair-repeat rule zeroes the third tag of the same victim inside the window.
  const tags = [0, 1, 2].map(() => ({ def: "junk_dogtag", qty: 1, lvl: 2, label: "alt" }));
  const paid = junkSellCr(tags, 1, 0, (i) => dogTagPairMult(i));
  assert.deepEqual(paid.lines.map((l) => l.cr), [dogTagCr(2), dogTagCr(2), 0]);
  assert.equal(dogTagPairMult(DOG_TAG.REPEAT_FREE - 1), 1);
  assert.equal(dogTagPairMult(DOG_TAG.REPEAT_FREE), 0);
  assert.deepEqual(junkSellCr([], 1), { total: 0, lines: [] });
});

test("junk table: 16 ids, economy CR prices, all real defs", () => {
  assert.equal(JUNK_IDS.length, 16);
  const prices = JUNK_IDS.filter((id) => id !== "junk_dogtag").map((id) => itemDef(id)!.value!);
  assert.ok(Math.min(...prices) === 20 && Math.max(...prices) === 2800, "economy memo range 20–2800 CR");
  assert.equal(dogTagCr(0), DOG_TAG.BASE_CR);
  assert.equal(dogTagCr(3.9), DOG_TAG.BASE_CR + 3 * DOG_TAG.PER_LEVEL_CR);
  assert.equal(dogTagCr(-5), DOG_TAG.BASE_CR);
});

test("market: the fee is the rules book's ITEM_SINKS.MARKET_FEE; CR lots are back since 21.10 (whole CR, crMarketFee rounds down)", () => {
  assert.equal(MARKET.FEE_BPS, Math.round(ITEM_SINKS.MARKET_FEE * 10_000));
  assert.equal(MARKET.FEE_BPS, 500);
  assert.deepEqual(Object.keys(MARKET).sort(), ["CR_PRICE_MAX", "FEE_BPS", "LISTING_TTL_MS", "MAX_ACTIVE_LISTINGS", "SELL_UNLOCK_LEVEL"]);
  assert.deepEqual(MARKET_CURRENCIES, ["cr", "spoils"]);
  assert.deepEqual([crMarketFee(1), crMarketFee(19), crMarketFee(20), crMarketFee(2_000)], [0, 0, 1, 100]);
});

test("CR cosmetics (HW §10.11): titles, kill-feed sprays and banners, priced within CR_FLOW.COSMETIC_CR, never a store category", () => {
  const list = crCosmetics();
  const [lo, hi] = CR_FLOW.COSMETIC_CR;
  const storeKinds = new Set(Object.values(COSMETICS).filter((c) => c.grant === "store").map((c) => c.kind));
  for (const c of list) {
    assert.ok(c.kind === "title" || c.kind === "spray" || c.kind === "banner", `${c.id}: CR buys only titles, sprays and banners`);
    if (c.kind === "banner") assert.ok(c.hex && c.hex2 && c.pattern, `${c.id}: a banner has its colours and pattern`);
    assert.ok(!storeKinds.has(c.kind), `${c.id}: the store sells ${c.kind}`);
    assert.equal(c.grant, "cr");
    assert.ok(c.cr! >= lo && c.cr! <= hi, `${c.id} ${c.cr}`);
    assert.equal(cosmeticDef(c.id), c);
    if (c.kind === "spray") assert.match(c.icon ?? "", /^\/sprites\/sprays\/[a-z0-9-]+\.png$/, `${c.id}: a spray has its image`);
  }
  assert.ok(["title", "spray", "banner"].every((k) => list.some((c) => c.kind === k)), "every category on sale");
  // Sprays and banners are CR-only for now: no cosmetic of another grant is one.
  assert.ok(Object.values(COSMETICS).every((c) => (c.kind !== "spray" && c.kind !== "banner") || c.grant === "cr"));
});

test("progression: xpToNext grows, levelForXp inverts it", () => {
  assert.equal(levelForXp(0), 1);
  assert.equal(levelForXp(xpToNext(1) - 1), 1);
  assert.equal(levelForXp(xpToNext(1)), 2);
  let xp = 0;
  for (let l = 1; l < 30; l++) {
    assert.equal(levelForXp(xp), l);
    assert.ok(xpToNext(l + 1) > xpToNext(l));
    xp += xpToNext(l);
  }
  // WORLD v6 calibration (xpForExit): 40 % extracts after 15 min (400 CR haul, 8 containers, 1 marauder),
  // 60 % deaths (5 containers, 1 marauder) → ~150 XP per entry → level 5 after roughly 17 entries.
  const base = { onMapMs: 15 * 60_000, guards: 0, bosses: 0, rankedPvp: 0, grindToday: 0, firstExtractToday: false };
  const ext = xpForExit({ ...base, exit: "extract", haulCr: 400, containers: 8, marauders: 1 }).total;
  const dead = xpForExit({ ...base, exit: "dead", haulCr: 0, containers: 5, marauders: 1 }).total;
  const perEntry = 0.4 * ext + 0.6 * dead;
  const entriesToL5 = Math.ceil([1, 2, 3, 4].reduce((a, l) => a + xpToNext(l), 0) / perEntry);
  assert.ok(entriesToL5 >= 10 && entriesToL5 <= 20, String(entriesToL5));
});

test("armorPoints / armorPct convert at the API boundary and clamp", () => {
  const max = ARMOR[2].durability;
  assert.equal(armorPoints(max, 50), max / 2);
  assert.equal(armorPct(max, max / 2), 50);
  assert.equal(armorPoints(max, 150), max);
  assert.equal(armorPoints(max, -3), 0);
  assert.equal(armorPct(max, max * 2), 100);
  assert.equal(armorPct(0, 10), 0);
  for (let p = 0; p <= 100; p += 7) assert.ok(Math.abs(armorPct(max, armorPoints(max, p)) - p) < 1e-9);
});

test("templateKey: weapons by type and rarity, armor/backpacks by level, others none", () => {
  assert.equal(templateKey({ def: "rifle", rarity: 2 }), "weapon:rifle:2");
  assert.equal(templateKey({ def: "sniper", rarity: 9 }), "weapon:sniper:3", "rarity clamped");
  assert.equal(templateKey({ def: "armor_3", rarity: 0 }), "armor:3");
  assert.equal(templateKey({ def: "backpack_1", rarity: 0 }), "backpack:1");
  assert.equal(templateKey({ def: "junk_gpu", rarity: 3 }), null);
  assert.equal(templateKey({ def: "bandage", rarity: 0 }), null);
  assert.equal(templateKey({ def: "missing", rarity: 0 }), null);
});

test("tables reference real item defs with valid quantities", () => {
  for (const [id, o] of Object.entries(CONSUMABLES_CR)) {
    const d = itemDef(id);
    assert.ok(d && (d.cat === "ammo" || d.cat === "med" || d.cat === "throwable"), id);
    assert.ok(o.qty >= 1 && o.cr > 0);
  }
  // One entry per LootTier 0..4; the rolls are the rules book's (loot v2).
  assert.deepEqual([...CONTAINER.ROLLS], [...CR_FLOW.CONTAINER_ROLLS]);
  assert.equal(CONTAINER.FILL_CHANCE.length, 5);
  assert.equal(CONTAINER.CONS_MULT.length, 5);
  for (const p of CONTAINER.FILL_CHANCE) assert.ok(p > 0 && p <= 1);
  for (const c of CONTAINER.CONS_MULT) assert.ok(c > 0);
});

test("container fungibles: wilds mostly empty, T3/T4 mostly full and hold more lines", () => {
  // No safe: below T3 its whole table is above the junk cap, so a T0–T2 safe is always empty
  // (the Steppe has none there).
  const kinds = ["crate", "toolbox", "fridge", "pc", "med_case", "weapon_box", "stash"] as const;
  const empty = [0, 0, 0, 0, 0];
  const lines = [0, 0, 0, 0, 0];
  const n = 4000;
  for (let tier = 0; tier <= 4; tier++) {
    for (let i = 0; i < n; i++) {
      const f = containerFungibles(7919 + i * 31, tier * 100_000 + i, { kind: kinds[i % kinds.length]!, tier: tier as 0 });
      if (f.length === 0) empty[tier]!++;
      lines[tier]! += f.length;
    }
  }
  // Empty = 1 − FILL × (1 − EMPTY^ROLLS) (loot v2: FILL calibrated to CR_FLOW.CONTAINER_EV).
  const want = CONTAINER.FILL_CHANCE.map((f, t) => 1 - f * (1 - CONTAINER.EMPTY_CHANCE ** CONTAINER.ROLLS[t]!));
  want.forEach((w, t) => assert.ok(Math.abs(empty[t]! / n - w) < 0.03, `T${t} empty ${(empty[t]! / n).toFixed(3)} vs ${w}`));
  assert.ok(lines[3]! / n > lines[0]! / n + 0.8, "T3 has clearly more lines than T0");
});
