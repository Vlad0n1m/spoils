/**
 * Loot v2 rolls (alpha-loot.ts; HW §10.5–§10.9, WP-3): budget mints by mint table, field finds,
 * airdrops, stashes, boss bags, the downgrade step and fitting a roll into the free budget slots.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  LOOT_V2,
  downgradeUnique,
  fitSlots,
  liveDef,
  liveUnique,
  mintRng,
  mintTableTier,
  rollAirdropCrate,
  rollAirdropUniques,
  rollBossBag,
  rollFieldFinds,
  rollMint,
  rollStashUniques,
  slotsOf,
  type LootUnique,
} from "./alpha-loot.js";
import { itemDef } from "./item-defs.js";
import { WEAPONS } from "./items.js";
import { BOSS_KINDS } from "./map/types.js";
import { mulberry32 } from "./rng.js";
import { LOOT_SOURCES, MINT_TABLES, RV, rvCents, slotPrice } from "./tile-loot.js";
import { TILE, TILE_TIERS, type TileTier } from "./world-rules.js";
import { DROP, planSupplyDrops, planTileAirdrops } from "./world-events.js";

const isWeapon = (u: LootUnique) => itemDef(u.def)?.cat === "weapon";
const legal = (u: LootUnique) => {
  const d = itemDef(u.def);
  assert.ok(d?.unique, `${u.def} is a live unique`);
  if (d!.weapon) assert.ok(u.rarity >= (WEAPONS[d!.weapon].minRarity ?? 0), `${u.def} r${u.rarity} below minRarity`);
  else assert.equal(u.rarity, d!.rarity, `${u.def}: gear rarity = level − 1`);
};

test("rollMint: deterministic, live defs, weapon share and durability by MINT_TABLES; legendary only with the token", () => {
  for (const t of TILE_TIERS) {
    const tab = MINT_TABLES.TIERS[t];
    let weapons = 0, legendary = 0, legendaryNoToken = 0;
    const N = 6000;
    for (let n = 0; n < N; n++) {
      const a = rollMint(mintRng(42, n), t, true);
      assert.deepEqual(rollMint(mintRng(42, n), t, true), a, "deterministic");
      legal(a);
      assert.ok(a.dur! >= tab.dur[0] && a.dur! <= tab.dur[1], `T${t} dur ${a.dur}`);
      if (isWeapon(a)) weapons++;
      if (a.rarity === 3 && isWeapon(a)) legendary++;
      const b = rollMint(mintRng(42, n), t, false);
      if (b.rarity === 3 && isWeapon(b)) legendaryNoToken++;
      if (t < 4) assert.notEqual(a.def, "backpack_4", "backpack_4 only on T4 (HW §10.9)");
    }
    assert.ok(Math.abs(weapons / N - tab.weaponShare) < 0.03, `T${t} weapon share ${(weapons / N).toFixed(3)}`);
    assert.equal(legendaryNoToken, 0, "no token, no legendary");
    if (t < 4) assert.equal(legendary, 0, `T${t} never mints a legendary`);
    else assert.ok(legendary > 0, "T4 with the token can");
  }
});

test("legendary without the token drops as epic (HW §10.5): same draws, same weapon, rarity 2", () => {
  // The token changes nothing but the legendary step: every draw that is a legendary with the token is the
  // same weapon type as an epic without it, and every other draw is identical.
  const check = (label: string, roll: (n: number, token: boolean) => readonly LootUnique[]) => {
    let seen = 0;
    for (let n = 0; n < 4000; n++) {
      const a = roll(n, true);
      const b = roll(n, false);
      assert.equal(b.length, a.length, `${label} #${n}: same count`);
      a.forEach((u, i) => {
        const v = b[i]!;
        if (u.rarity === 3 && isWeapon(u)) {
          seen++;
          assert.deepEqual(v, { ...u, rarity: 2 }, `${label} #${n}: the legendary ${u.def} comes out epic`);
        } else assert.deepEqual(v, u, `${label} #${n}: the rest is the same draw`);
      });
    }
    assert.ok(seen > 0, `${label}: the token made legendaries`);
  };
  check("mint T4", (n, t) => [rollMint(mintRng(7, n), 4, t)]);
  check("airdrop T4", (n, t) => rollAirdropUniques(mintRng(8, n), 4, t));
  check("stash T4", (n, t) => rollStashUniques(mintRng(9, n), 4, t));
  check("Commander bag", (n, t) => rollBossBag(mintRng(10, n), "commander", t));
});

test("budget mints average RV.AVG_MINT of their tier (backpack_4 at its own RV; before shell build #1 it is a backpack_3)", () => {
  for (const t of TILE_TIERS) {
    let rv = 0, rvLive = 0;
    const N = 8000;
    for (let n = 0; n < N; n++) {
      const u = rollMint(mintRng(7, n), t, true);
      rv += rvCents(u.def, u.rarity);
      const l = liveUnique(u, 0);
      rvLive += rvCents(l.def, l.rarity);
    }
    const mean = rv / N;
    assert.ok(Math.abs(mean / RV.AVG_MINT[t] - 1) < 0.05, `T${t} mean RV ${mean.toFixed(0)} vs ${RV.AVG_MINT[t]}`);
    if (t < 4) assert.equal(rvLive, rv, "below T4 nothing waits for a shell build");
    else assert.ok(rvLive < rv && Math.abs(rvLive / N / RV.AVG_MINT[t] - 1) < 0.08, `T4 before build #1 ${(rvLive / N).toFixed(0)}`);
  }
  assert.equal(liveDef("backpack_4"), "backpack_4");
  assert.equal(liveDef("rifle"), "rifle");
  assert.equal(liveDef("nope"), null);
});

test("liveUnique: backpack_4 needs shell build #1; before it the same draw is a backpack_3, durability kept", () => {
  const bp4 = { def: "backpack_4", rarity: 3 as const, dur: 91 };
  assert.deepEqual(liveUnique(bp4, 0), { def: "backpack_3", rarity: 2, dur: 91 });
  assert.deepEqual(liveUnique(bp4, LOOT_V2.SHELL_BUILD_OF.backpack_4!), bp4);
  assert.deepEqual(liveUnique({ def: "rifle", rarity: 3 }, 0), { def: "rifle", rarity: 3 });
  const d = itemDef("backpack_4")!;
  assert.deepEqual([d.cat, d.bpLevel, d.rarity, d.unique], ["backpack", 4, 3, true]);
  assert.equal(slotsOf([bp4], 4), slotsOf([{ def: "backpack_4", rarity: 3 }], 4));
});

test("downgradeUnique steps rarity / level down to the bottom; fitSlots fits the free budget or gives null", () => {
  assert.deepEqual(downgradeUnique({ def: "rifle", rarity: 3 }), { def: "rifle", rarity: 2 });
  assert.equal(downgradeUnique({ def: "rifle", rarity: 0 }), null);
  assert.equal(downgradeUnique({ def: "lmg", rarity: 1 }), null, "LMG exists only from rare");
  assert.deepEqual(downgradeUnique({ def: "armor_3", rarity: 2, dur: 90 }), { def: "armor_2", rarity: 1, dur: 90 });
  assert.equal(downgradeUnique({ def: "backpack_1", rarity: 0 }), null);
  for (const t of TILE_TIERS) {
    for (let n = 0; n < 500; n++) {
      const u = rollMint(mintRng(3, n), 4, true);
      for (const free of [0, 0.9, 1, 2, 3, 5, 9]) {
        const f = fitSlots(u, free, t as TileTier);
        if (free < 1) {
          assert.equal(f, null);
          continue;
        }
        if (!f) continue;
        legal(f);
        assert.ok(slotPrice(rvCents(f.def, f.rarity), t as TileTier) <= free, `${f.def} r${f.rarity} > ${free} slots at T${t}`);
        assert.ok(rvCents(f.def, f.rarity) <= rvCents(u.def, u.rarity), "never a dearer item");
      }
    }
  }
  // One slot at T1 (121 ¢): an epic rifle (1 000 ¢) ends as a common pistol (50 ¢), the only weapon that fits.
  assert.deepEqual(fitSlots({ def: "rifle", rarity: 2, dur: 80 }, 1, 1), { def: "pistol", rarity: 0, dur: 80 });
  // One slot at T2 (227 ¢): a common rifle (250 ¢, 2 slots) becomes the dearest type that fits — an SMG or a
  // shotgun (150 ¢), picked by the roll's durability — never the pistol; a common SMG keeps its type.
  const t2 = [60, 61, 62, 63].map((dur) => fitSlots({ def: "rifle", rarity: 0, dur }, 1, 2));
  assert.deepEqual(new Set(t2.map((x) => x!.def)), new Set(["shotgun", "smg"]));
  for (const [i, x] of t2.entries()) assert.deepEqual(x, { def: x!.def, rarity: 0, dur: 60 + i });
  assert.deepEqual(fitSlots({ def: "rifle", rarity: 0, dur: 60 }, 1, 2), t2[0], "deterministic");
  assert.deepEqual(fitSlots({ def: "lmg", rarity: 1, dur: 70 }, 1, 2)?.rarity, 0, "an LMG (rare at least) steps to a common type");
  assert.deepEqual(fitSlots({ def: "smg", rarity: 1, dur: 70 }, 1, 2), { def: "smg", rarity: 0, dur: 70 }, "the rarity steps first");
  assert.equal(fitSlots({ def: "armor_1", rarity: 0 }, 0.5, 2), null);
  assert.equal(slotsOf([{ def: "rifle", rarity: 2 }, { def: "armor_1", rarity: 0 }], 2), slotPrice(1_000, 2) + 1);
});

test("field finds (HW §10.8): none in the wilds, chances and rarity by tier, durability 35–65, deterministic", () => {
  const f = LOOT_SOURCES.FIELD_FINDS;
  assert.deepEqual(rollFieldFinds(1, 2, 0), []);
  for (const t of [1, 2, 3, 4] as const) {
    let w = 0, g = 0;
    const N = 20_000;
    for (let i = 0; i < N; i++) {
      const out = rollFieldFinds(99, i, t);
      assert.deepEqual(rollFieldFinds(99, i, t), out);
      for (const u of out) {
        legal(u);
        assert.ok(u.dur! >= f.DUR[0] && u.dur! <= f.DUR[1]);
        if (isWeapon(u)) {
          w++;
          if (t === 3) assert.ok(u.rarity >= 1, "T3 field weapons are rare");
          if (t === 1) assert.ok(["pistol", "smg", "shotgun", "rifle"].includes(u.def), "T1: the light guns");
        } else {
          g++;
          assert.ok(u.def === "armor_1" || u.def === "backpack_1");
        }
      }
    }
    assert.ok(Math.abs(w / N - f.WEAPON_CHANCE[t]) < 0.006, `T${t} weapons ${(w / N).toFixed(4)}`);
    assert.ok(Math.abs(g / N - f.GEAR_L1_CHANCE[t]) < 0.006, `T${t} gear ${(g / N).toFixed(4)}`);
  }
  assert.equal(mintTableTier(0), 1);
  assert.equal(mintTableTier(7), 4);
});

test("airdrops (HW §10.7): T1 none; T2 one with p 0.5; T3 one; T4 one or two; mixes and legendary rules", () => {
  const rng = mulberry32(5);
  assert.deepEqual(rollAirdropUniques(rng, 1, true), []);
  const N = 4000;
  for (const t of [2, 3, 4] as const) {
    const a = LOOT_SOURCES.AIRDROPS[t]!;
    let hits = 0, pairs = 0, legendary = 0;
    for (let i = 0; i < N; i++) {
      const out = rollAirdropUniques(rng, t, t === 4);
      if (out.length > 0) hits++;
      pairs += out.length / 2;
      for (let k = 0; k < out.length; k += 2) {
        legal(out[k]!);
        legal(out[k + 1]!);
        assert.ok(isWeapon(out[k]!) && /^armor_/.test(out[k + 1]!.def));
        assert.ok(a.armor.some((x) => x.def === out[k + 1]!.def));
        if (out[k]!.rarity === 3) legendary++;
      }
      assert.ok(out.filter((u) => u.rarity === 3 && isWeapon(u)).length <= 1, "one legendary per drop at most");
    }
    assert.ok(Math.abs(hits / N - a.chance) < 0.03, `T${t} drop chance ${(hits / N).toFixed(3)}`);
    const meanCount = (a.count[0] + a.count[1]) / 2;
    assert.ok(Math.abs(pairs / Math.max(1, hits) - meanCount) < 0.06, `T${t} count ${(pairs / hits).toFixed(2)}`);
    if (t === 4) assert.ok(legendary > 0);
    else assert.equal(legendary, 0);
  }
});

test("hex tile airdrops (HW §9.10, §10.7): chance and count per tile cycle, not per crate; one airdrop per crate", () => {
  const N = 4000;
  const from = DROP.FIRST_ANNOUNCE_MS + DROP.WARN_MS;
  const to = TILE.CYCLE_MS - DROP.NO_LAND_LAST_MS;
  for (const t of TILE_TIERS) {
    const a = LOOT_SOURCES.AIRDROPS[t];
    const counts = new Map<number, number>();
    for (let s = 1; s <= N; s++) {
      const plan = planTileAirdrops(s, t, TILE.CYCLE_MS);
      assert.deepEqual(planTileAirdrops(s, t, TILE.CYCLE_MS), plan, "deterministic from the loot seed");
      counts.set(plan.length, (counts.get(plan.length) ?? 0) + 1);
      plan.forEach((d, i) => {
        assert.equal(d.n, i + 1);
        assert.equal(d.announceAt, d.landAt - DROP.WARN_MS);
        assert.ok(d.landAt >= from && d.landAt <= to, `T${t} landing ${d.landAt} inside the cycle window`);
        if (i > 0) assert.ok(d.landAt > plan[i - 1]!.landAt);
      });
    }
    if (!a) {
      assert.deepEqual([...counts.keys()], [0], "T1: no airdrops (and no consumable crates)");
      continue;
    }
    const [lo, hi] = a.count;
    for (const c of counts.keys()) assert.ok(c === 0 ? a.chance < 1 : c >= lo && c <= hi, `T${t}: ${c} airdrops`);
    const hits = N - (counts.get(0) ?? 0);
    assert.ok(Math.abs(hits / N - a.chance) < 0.03, `T${t} airdrop chance ${(hits / N).toFixed(3)}`);
    if (hi > lo) for (let c = lo; c <= hi; c++) assert.ok((counts.get(c) ?? 0) > N * 0.4 * a.chance, `T${t}: ${c} airdrops seen`);
  }
  // The Steppe keeps its 2–3 crates (HW §10.17).
  for (let s = 1; s < 200; s++) {
    const n = planSupplyDrops(s).length;
    assert.ok(n >= DROP.COUNT_MIN && n <= DROP.COUNT_MAX);
  }
  // A crate is one airdrop: a weapon of the tier's mix and an armor of its mix, no chance or count roll.
  assert.deepEqual(rollAirdropCrate(mulberry32(1), 1, true), []);
  for (const t of [2, 3, 4] as const) {
    const a = LOOT_SOURCES.AIRDROPS[t]!;
    for (let s = 1; s < 500; s++) {
      const out = rollAirdropCrate(mulberry32(s), t, t === 4);
      assert.deepEqual(rollAirdropCrate(mulberry32(s), t, t === 4), out);
      assert.equal(out.length, 2);
      legal(out[0]!);
      legal(out[1]!);
      assert.ok(isWeapon(out[0]!) && a.armor.some((x) => x.def === out[1]!.def));
      assert.ok(out[0]!.rarity >= Math.min(...a.weapon.map((r) => r.rarity)), `T${t} rarity ${out[0]!.rarity}`);
      if (t !== 4) assert.ok(out[0]!.rarity < 3);
    }
  }
});

test("stashes and boss bags: rare+ weapons; T3 stash never legendary; gear one level up; deterministic", () => {
  for (const tier of [1, 2, 3, 4]) {
    for (let s = 1; s < 400; s++) {
      const out = rollStashUniques(mulberry32(s), tier, true);
      assert.deepEqual(rollStashUniques(mulberry32(s), tier, true), out);
      assert.equal(out.length, 2);
      legal(out[0]!);
      legal(out[1]!);
      assert.ok(isWeapon(out[0]!) && out[0]!.rarity >= 1, "rare+");
      if (tier <= 3) assert.ok(out[0]!.rarity <= 2, `T${tier} stash: no legendary`);
      const lvl = Number(/_(\d)$/.exec(out[1]!.def)![1]);
      assert.ok(lvl >= Math.min(3, tier <= 2 ? 2 : 3), `T${tier} stash gear level ${lvl}`);
    }
  }
  for (const kind of BOSS_KINDS) {
    const bag = LOOT_SOURCES.BOSS_BAGS[kind];
    for (let s = 1; s < 300; s++) {
      const out = rollBossBag(mulberry32(s), kind, false);
      assert.equal(out.length, 2);
      out.forEach(legal);
      assert.ok(isWeapon(out[0]!) && out[0]!.rarity >= 1 && out[0]!.rarity <= 2, "no token: never legendary");
      assert.ok(bag.gear.some((g) => g.def === out[1]!.def), `${kind} gear ${out[1]!.def}`);
    }
  }
});

test("LOOT_V2 caps the finds of one exit report", () => {
  assert.ok(LOOT_V2.MAX_PER_EXIT >= 16);
});
