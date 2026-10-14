/**
 * LOOT ECONOMY v4 ("risk drives reward"): container / floor zoning by tier, the risk-tied pool
 * release with the boss top-up, boss definitions and their pure rolls. Expected numbers come from
 * the static model (scratchpad econ4/v4model.mts) run on the real Steppe map.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BOSSES,
  BOSS_AI,
  CONSUMABLES_CR,
  CONTAINER,
  CONTAINER_LOOT,
  FLOOR_LOOT,
  bossSlotCount,
  containerEv,
  containerLootFor,
  effectiveHp,
  floorLootTable,
  raidBossSlots,
  rollBossJunk,
  rollBossSpawns,
  rollContainerFungibles,
  rollContainerFungiblesV2,
  rollFloorLoot,
  rollGuardLoot,
  GUARD_DROP,
  uniqueTierScore,
} from "./economy.js";
import { CR_FLOW } from "./tile-loot.js";
import { itemDef } from "./item-defs.js";
import { generateMap } from "./map/generate.js";
import { zoneAt } from "./map/query.js";
import { BOSS_CHANCE, BOSS_GUARD_COUNT } from "./map/steppe.js";
import { BOSS_KINDS, CONTAINER_KINDS, type LootTier } from "./map/types.js";
import { mulberry32 } from "./rng.js";
import { bossKindOfLootKey, bossLootKey } from "./types.js";

const m = generateMap("steppe");
/**
 * Map area in 24-block layouts (MAP_GEN_VERSION 3, where these numbers were tuned). Map v2 was 28
 * blocks (1.36×), map v3 is 20 (0.69×), both at the same loot density per km² (spots.ts
 * balanceTiers), so per-map totals are compared per 24-block area.
 */
const AREA_K = (m.width * m.height) / (24 * 1024 * 24 * 1024);
const junkCr = (def: string) => {
  const d = itemDef(def);
  return d?.cat === "junk" ? (d.value ?? 0) : 0;
};
const consCr = (def: string) => {
  const c = (CONSUMABLES_CR as Record<string, { qty: number; cr: number }>)[def];
  return c ? c.cr / c.qty : 0;
};
const near = (v: number, want: number, tol: number) => Math.abs(v - want) <= want * tol;

// ───────────────────────── containers

test("containerLootFor: junk capped by tier, medkits only T3+, ammo scaled, memoized", () => {
  for (const kind of CONTAINER_KINDS) {
    for (let tier = 0; tier <= 4; tier++) {
      const t = containerLootFor({ kind, tier });
      assert.equal(containerLootFor({ kind, tier }), t, "memoized");
      for (const e of t) {
        const d = itemDef(e.def)!;
        if (d.cat === "junk") assert.ok((d.value ?? 0) <= CONTAINER.JUNK_VALUE_CAP[tier]!, `${kind} T${tier} ${e.def}`);
        if (e.def === "medkit") assert.ok(tier >= CONTAINER.MEDKIT_MIN_TIER, `${kind} T${tier} medkit`);
        assert.ok(e.qty >= 1 && e.qty <= d.stack);
        assert.ok(CONTAINER_LOOT[kind].some((x) => x.def === e.def));
      }
    }
  }
  const ammo = (kind: "stash" | "weapon_box", tier: number, def: string) => containerLootFor({ kind, tier }).find((e) => e.def === def)!.qty;
  assert.equal(ammo("stash", 0, "ammo_light"), 10, "30 rounds → 10 in the wilds");
  assert.equal(ammo("weapon_box", 2, "ammo_light"), 15);
  assert.equal(ammo("weapon_box", 3, "ammo_light"), 5, "v5 iteration 2: T3 ammo × 0.15");
  assert.equal(ammo("weapon_box", 4, "ammo_light"), 3, "v5 iteration 2: T4 ammo × 0.1");
  assert.equal(ammo("weapon_box", 0, "ammo_shell"), 3);
  assert.deepEqual(containerLootFor({ kind: "safe", tier: 2 }), [], "a safe below T3 has nothing under the cap");
  assert.ok(containerLootFor({ kind: "med_case", tier: 3 }).some((e) => e.def === "medkit"));
  assert.ok(!containerLootFor({ kind: "med_case", tier: 2 }).some((e) => e.def === "medkit"));
});

test("high-value junk left ordinary containers: GPU only in safes, cold wallet nowhere", () => {
  for (const kind of CONTAINER_KINDS) {
    const defs = CONTAINER_LOOT[kind].map((e) => e.def);
    assert.ok(!defs.includes("junk_coldwallet"), `${kind} cold wallet`);
    if (kind !== "safe") {
      assert.ok(!defs.includes("junk_gpu"), `${kind} gpu`);
      assert.ok(!defs.includes("junk_goldchain"), `${kind} gold chain`);
    }
  }
  assert.ok(CONTAINER_LOOT.safe.some((e) => e.def === "junk_gpu"));
});

test("10k random rolls never break the tier cap or put a medkit below T3", () => {
  const rng = mulberry32(77);
  for (let i = 0; i < 10_000; i++) {
    const kind = CONTAINER_KINDS[Math.floor(rng() * CONTAINER_KINDS.length)]!;
    const tier = Math.floor(rng() * 5) as LootTier;
    const out = rollContainerFungibles(Math.floor(rng() * 2 ** 31), i, { kind, tier });
    assert.ok(out.length <= CONTAINER.ROLLS[tier]!);
    for (const f of out) {
      const d = itemDef(f.def)!;
      if (d.cat === "junk") assert.ok((d.value ?? 0) <= CONTAINER.JUNK_VALUE_CAP[tier]!);
      if (f.def === "medkit") assert.ok(tier >= 3);
      assert.ok(f.qty >= 1 && f.qty <= d.stack);
    }
  }
});

test("loot v2 (HW §10.4): Steppe container EV per tier = CR_FLOW.CONTAINER_EV ±5 % (model exact, 400 seeds), value concentrates in T3/T4", () => {
  // The exact expectation (containerEv) averaged over each tier's containers is the calibration target.
  const model: Record<number, { n: number; junk: number; cons: number }> = {};
  for (const c of m.containers) {
    const e = containerEv(c);
    const a = (model[c.tier] ??= { n: 0, junk: 0, cons: 0 });
    a.n++;
    a.junk += e.junkCr;
    a.cons += e.consCr;
  }
  for (let t = 0; t <= 4; t++) {
    const [wj, wc] = CR_FLOW.CONTAINER_EV[t]!;
    const a = model[t]!;
    assert.ok(near(a.junk / a.n, wj, 0.05), `model T${t} junk ${(a.junk / a.n).toFixed(1)} vs ${wj}`);
    assert.ok(near(a.cons / a.n, wc, 0.05), `model T${t} consumables ${(a.cons / a.n).toFixed(2)} vs ${wc}`);
  }
  // 400 seeds of the real rolls (both rolls: the junk bonus still running): junk and the total value
  // ±5 % per tier. Consumables alone are a few CR-eq per container (one medkit is 220), so their
  // 400-seed mean stays within ±15 % of the model.
  const SEEDS = 400;
  const acc: Record<number, { n: number; junk: number; cons: number }> = {};
  let junk = 0, junkHot = 0, hv = 0, hvWild = 0;
  for (let s = 0; s < SEEDS; s++) {
    const seed = Math.imul(s + 1, 0x9e3779b1) >>> 0;
    m.containers.forEach((c, i) => {
      const a = (acc[c.tier] ??= { n: 0, junk: 0, cons: 0 });
      a.n++;
      for (const f of rollContainerFungibles(seed, i, c)) {
        const j = junkCr(f.def) * f.qty;
        a.junk += j;
        a.cons += consCr(f.def) * f.qty;
        junk += j;
        if (c.tier >= 3) junkHot += j;
        if (junkCr(f.def) >= 650) {
          hv += f.qty;
          if (!c.zone) hvWild += f.qty;
        }
      }
    });
  }
  for (let t = 0; t <= 4; t++) {
    const [wj, wc] = CR_FLOW.CONTAINER_EV[t]!;
    const a = acc[t]!;
    assert.ok(near(a.junk / a.n, wj, 0.05), `T${t} junk/container ${(a.junk / a.n).toFixed(1)} vs ${wj}`);
    assert.ok(near((a.junk + a.cons) / a.n, wj + wc, 0.05), `T${t} value/container ${((a.junk + a.cons) / a.n).toFixed(1)} vs ${wj + wc}`);
    assert.ok(near(a.cons / a.n, model[t]!.cons / model[t]!.n, 0.15), `T${t} consumables/container ${(a.cons / a.n).toFixed(2)}`);
  }
  assert.ok(junkHot / junk >= 0.6, `T3 + T4 share ${(junkHot / junk).toFixed(2)}`);
  assert.equal(hvWild, 0, "no 650+ CR junk in the wilds");
  assert.ok(hv > 0, "safes still hold a little high-value junk");
});

test("loot v2 junk bonus: a T1/T2 container's second roll runs only with the bonus; T0/T3/T4 never change", () => {
  let twice = 0, bonusCr = 0;
  for (let s = 0; s < 200; s++) {
    m.containers.forEach((c, i) => {
      const full = rollContainerFungiblesV2(s * 31 + 7, i, c);
      const one = rollContainerFungiblesV2(s * 31 + 7, i, c, { bonus: false });
      if (!CONTAINER.BONUS_TIERS.includes(c.tier)) {
        assert.deepEqual(one, full, "no bonus roll outside T1/T2");
        assert.equal(full.bonusCr, 0);
        return;
      }
      assert.equal(one.bonusCr, 0);
      const n = (xs: ReadonlyArray<{ qty: number }>) => xs.reduce((a, x) => a + x.qty, 0);
      assert.ok(n(one.items) <= n(full.items), "the bonus roll only adds");
      if (full.bonusCr > 0) twice++;
      bonusCr += full.bonusCr;
    });
  }
  assert.ok(twice > 0 && bonusCr > 0);
});

// ───────────────────────── floor loot

test("floor loot: tiered spawn chance and tables; LOW has no medkit or heavy ammo", () => {
  assert.equal(FLOOR_LOOT.SPAWN_CHANCE.length, 5);
  for (const t of [FLOOR_LOOT.LOW, FLOOR_LOOT.MID]) assert.ok(!t.some((e) => e.def === "medkit"));
  assert.ok(!FLOOR_LOOT.LOW.some((e) => e.def === "ammo_heavy"));
  assert.ok(FLOOR_LOOT.HIGH.some((e) => e.def === "medkit"));
  assert.equal(floorLootTable(0), FLOOR_LOOT.LOW);
  assert.equal(floorLootTable(1), FLOOR_LOOT.LOW);
  assert.equal(floorLootTable(2), FLOOR_LOOT.MID);
  assert.equal(floorLootTable(4), FLOOR_LOOT.HIGH);
  for (const t of [FLOOR_LOOT.LOW, FLOOR_LOOT.MID, FLOOR_LOOT.HIGH]) {
    for (const e of t) {
      const d = itemDef(e.def)!;
      assert.ok(d && !d.unique && e.qty >= 1 && e.qty <= d.stack, e.def);
    }
  }
  const rng = mulberry32(5);
  const N = 20_000;
  for (let tier = 0; tier <= 4; tier++) {
    let spawned = 0;
    for (let i = 0; i < N; i++) {
      const r = rollFloorLoot(rng, tier);
      if (!r) continue;
      spawned++;
      assert.ok(floorLootTable(tier).some((e) => e.def === r.def && e.qty === r.qty));
    }
    const p = FLOOR_LOOT.SPAWN_CHANCE[tier]!;
    assert.ok(Math.abs(spawned / N - p) < 0.015, `tier ${tier} spawn ${(spawned / N).toFixed(3)} vs ${p}`);
  }
});

test("Steppe floor loot per match: ≈ 1.5k CR-eq total (v5 tuning), wilds ≈ 6 items, medkits only on T3/T4 spots", () => {
  const SEEDS = 300;
  const rng = mulberry32(99);
  let cons = 0, wildItems = 0, wildValue = 0, medkits = 0;
  for (let s = 0; s < SEEDS; s++) {
    for (const sp of m.lootSpots) {
      const r = rollFloorLoot(rng, sp.tier);
      if (!r) continue;
      const v = consCr(r.def) * r.qty;
      cons += v;
      if (r.def === "medkit") {
        medkits++;
        assert.ok(sp.tier >= 3);
      }
      if (!zoneAt(m, sp.x, sp.y)) {
        wildItems++;
        wildValue += v + junkCr(r.def) * r.qty;
      }
    }
  }
  // v5 iteration 2: T3/T4 spawn chance 0.15 / 0.2 → 0.1 / 0.12, HIGH heavy ammo 12 → 6, bandage 20 → 10,
  // medkit 8 → 4 (1.9k → 1.5k, medkits ≈ 1.0 → 0.33).
  // Map v2: per 24-block area (AREA_K).
  assert.ok(near(cons / SEEDS / AREA_K, 1_510, 0.15), `floor consumables per 24-block area ${(cons / SEEDS / AREA_K).toFixed(0)}`);
  assert.ok(wildItems / SEEDS / AREA_K < 14, `wild floor items per 24-block area ${(wildItems / SEEDS / AREA_K).toFixed(1)}`);
  assert.ok(wildValue / SEEDS / AREA_K < 350, `wild floor value per 24-block area ${(wildValue / SEEDS / AREA_K).toFixed(0)}`);
  assert.ok(near(medkits / SEEDS / AREA_K, 0.33, 0.3), `medkits per 24-block area ${(medkits / SEEDS / AREA_K).toFixed(2)}`);
});

// ───────────────────────── tier score

test("uniqueTierScore: top / rare / rest", () => {
  assert.equal(uniqueTierScore("rifle", 3), 2);
  assert.equal(uniqueTierScore("sniper", 2), 2);
  assert.equal(uniqueTierScore("shotgun", 1), 1);
  assert.equal(uniqueTierScore("pistol", 0), 0);
  assert.equal(uniqueTierScore("armor_3", 0), 2);
  assert.equal(uniqueTierScore("armor_2", 1), 1);
  assert.equal(uniqueTierScore("armor_1", 3), 0, "armor scores by level, not rarity");
  assert.equal(uniqueTierScore("backpack_3", 2), 2);
  assert.equal(uniqueTierScore("backpack_2", 1), 1);
  assert.equal(uniqueTierScore("backpack_1", 0), 0);
  assert.equal(uniqueTierScore("junk_gpu", 3), 0);
  assert.equal(uniqueTierScore("nope", 3), 0);
});

// ───────────────────────── bosses

test("BOSSES agree with the map (chance, guard posts) and reference real defs", () => {
  assert.deepEqual([...BOSS_KINDS].sort(), Object.keys(BOSSES).sort());
  for (const k of BOSS_KINDS) {
    const b = BOSSES[k];
    assert.equal(b.kind, k);
    assert.equal(b.spawnChance, BOSS_CHANCE[k]);
    assert.equal(b.guards.length, BOSS_GUARD_COUNT[k]);
    assert.ok(b.poolSlots.length >= 1);
    for (const j of b.junk) assert.equal(itemDef(j.def)?.cat, "junk", j.def);
    assert.ok(b.hp > 100 && b.ammo > 0);
  }
  assert.deepEqual(BOSSES.commander.poolSlots, [2, 1, 1]);
  assert.deepEqual(BOSSES.foreman.poolSlots, [2, 1]);
  assert.deepEqual(BOSSES.warden.poolSlots, [1]);
  assert.ok(BOSS_AI.NO_BREAK);
});

test("effective HP and boss junk EV match the design", () => {
  // v5 tuning: Commander 400 HP / armor 3 → 310 / armor 2 → (iteration 2) 250 / armor 1, Foreman 300 → 240,
  // Warden 250 → 300 (harness boss-kill bands).
  assert.equal(Math.round(effectiveHp(BOSSES.commander.hp, BOSSES.commander.armor)), 313);
  assert.equal(Math.round(effectiveHp(BOSSES.foreman.hp, BOSSES.foreman.armor)), 369);
  assert.equal(Math.round(effectiveHp(BOSSES.warden.hp, BOSSES.warden.armor)), 375);
  assert.equal(effectiveHp(100, 0), 100);
  const ev = (k: keyof typeof BOSSES) => BOSSES[k].junk.reduce((a, j) => a + j.chance * j.qty * junkCr(j.def), 0);
  assert.equal(Math.round(ev("commander")), 2980);
  assert.equal(Math.round(ev("foreman")), 2150);
  assert.equal(Math.round(ev("warden")), 925);
  // Rolled EV converges to the table EV.
  let sum = 0;
  const N = 4000;
  for (let s = 0; s < N; s++) for (const f of rollBossJunk(s * 2654435761, "commander")) sum += junkCr(f.def) * f.qty;
  assert.ok(near(sum / N, 2980, 0.06), `commander junk ${(sum / N).toFixed(0)}`);
});

test("rollBossSpawns: deterministic per seed, frequency ≈ chance, expected slots ≈ 4.3", () => {
  assert.deepEqual(rollBossSpawns(1234, m.bosses), rollBossSpawns(1234, m.bosses));
  const N = 20_000;
  const count: Record<string, number> = {};
  let slots = 0;
  for (let s = 0; s < N; s++) {
    const sp = rollBossSpawns(s * 7919, m.bosses);
    for (const b of sp) count[b.kind] = (count[b.kind] ?? 0) + 1;
    slots += bossSlotCount(raidBossSlots(sp));
  }
  for (const k of BOSS_KINDS) assert.ok(Math.abs(count[k]! / N - BOSS_CHANCE[k]) < 0.015, `${k} ${(count[k]! / N).toFixed(3)}`);
  assert.ok(Math.abs(slots / N - 4.3) < 0.08, `slots ${(slots / N).toFixed(2)}`);
  assert.deepEqual(rollBossSpawns(1, []), []);
  assert.deepEqual(raidBossSlots([{ kind: "foreman" }]), [{ kind: "foreman", slots: [2, 1] }]);
});

test("boss and guard drops are deterministic and non-empty where promised", () => {
  for (const k of BOSS_KINDS) assert.deepEqual(rollBossJunk(42, k), rollBossJunk(42, k));
  for (let s = 0; s < 200; s++) {
    assert.ok(rollBossJunk(s, "commander").some((f) => f.def === "junk_keycard"), "keycard 100 %");
    assert.ok(rollBossJunk(s, "foreman").some((f) => f.def === "junk_hdd" && f.qty === 2));
    assert.ok(rollBossJunk(s, "warden").some((f) => f.def === "junk_battery" && f.qty === 3));
  }
  const g = rollGuardLoot(42, "commander", 2, 4);
  assert.deepEqual(rollGuardLoot(42, "commander", 2, 4), g);
  assert.ok(g.some((f) => f.def === "ammo_light" && f.qty >= GUARD_DROP.AMMO.light), "rifle guard (v5: no sniper guard): light ammo");
  const w = rollGuardLoot(7, "warden", 0, 2);
  assert.ok(w.some((f) => f.def === "ammo_light" && f.qty >= GUARD_DROP.AMMO.light));
  for (const f of w) if (itemDef(f.def)!.cat === "junk") assert.ok(junkCr(f.def) <= CONTAINER.JUNK_VALUE_CAP[2]!);
});

test("boss loot keys", () => {
  assert.equal(bossLootKey("commander"), "boss:commander");
  assert.equal(bossKindOfLootKey("boss:warden"), "warden");
  assert.equal(bossKindOfLootKey("boss"), null);
  assert.equal(bossKindOfLootKey("boss:nobody"), null);
  assert.equal(bossKindOfLootKey("12"), null);
});
