import { test } from "node:test";
import assert from "node:assert/strict";
import { AUTOSELL, CONTAINER, MARKET, REPAIR_CR_PER_POINT, REPAIR_MAX_DECAY } from "./economy.js";
import { ITEM_FLAG, type ItemLike } from "./inventory.js";
import {
  BUDGET,
  CR_FLOW,
  ITEM_SINKS,
  repairQuote,
  LOOT_SOURCES,
  MINT_TABLES,
  REGULATOR,
  RV,
  STAKE,
  STEPPE_BUDGET,
  TILE_SPOTS,
  budgetSlots,
  budgetTaper,
  expectedMintRv,
  flarePriceCr,
  mintClassFor,
  regulatorStep,
  rvCents,
  rvTierClass,
  slotPrice,
  stakeCentsOf,
  stakeItemsOf,
  stakeShare,
  steppeBudgetParams,
  tileBudget,
  tileBudgetParams,
} from "./tile-loot.js";
import { EVENT_BUDGET, LATE_REFILL } from "./world-events.js";
import { TILE_TIERS, type TileTier } from "./world-rules.js";

const near = (a: number, b: number, eps: number, msg?: string) => assert.ok(Math.abs(a - b) <= eps, msg ?? `${a} ≉ ${b}`);

test("tile loot: RV table (HW §10.2)", () => {
  assert.equal(rvCents("pistol", 0), 50);
  assert.equal(rvCents("smg", 0), 150);
  assert.equal(rvCents("rifle", 0), 250);
  assert.equal(rvCents("sniper", 0), 400);
  assert.equal(rvCents("rifle", 3), 2_000);
  // LMG and crossbow: only from rare — 400 / 800 / 1 600; a common roll counts as rare.
  assert.equal(rvCents("lmg", 1), 400);
  assert.equal(rvCents("crossbow", 2), 800);
  assert.equal(rvCents("lmg", 3), 1_600);
  assert.equal(rvCents("lmg", 0), 400);
  assert.deepEqual([1, 2, 3].map((l) => rvCents(`armor_${l}`, 0)), [75, 200, 400]);
  assert.deepEqual([1, 2, 3, 4].map((l) => rvCents(`backpack_${l}`, 0)), [50, 150, 300, 600]);
  assert.equal(rvCents("junk_gpu", 3), 0);
  assert.equal(rvCents("res_oil", 0), 0);
});

test("tile loot: RV.AVG_MINT is the expected RV of MINT_TABLES", () => {
  for (const t of TILE_TIERS) near(expectedMintRv(t), RV.AVG_MINT[t], 1, `T${t}: ${expectedMintRv(t)} vs ${RV.AVG_MINT[t]}`);
});

test("Steppe budget (WP-3): STEPPE_BUDGET is a budget room of its tier; the CI invariant holds; tileBudget = budgetSlots", () => {
  const p = steppeBudgetParams();
  assert.deepEqual(p, { tier: STEPPE_BUDGET.TIER, base: STEPPE_BUDGET.BASE, perArrival: STEPPE_BUDGET.PER_ARRIVAL, cap: STEPPE_BUDGET.CAP });
  assert.ok(
    STEPPE_BUDGET.PER_ARRIVAL * RV.AVG_MINT[STEPPE_BUDGET.TIER] <= BUDGET.ARRIVAL_STAKE_SHARE_MAX * STAKE.FULL[STEPPE_BUDGET.TIER],
    "a Steppe arrival mints less than half its stake",
  );
  const full = STAKE.FULL[STEPPE_BUDGET.TIER];
  // One player: no BASE; 0.6 × s.
  assert.equal(budgetSlots(p, [{ stakeCents: full }]), STEPPE_BUDGET.PER_ARRIVAL);
  // Two full stakes: BASE min(4, 1) = 1 + 2 × 0.6.
  assert.ok(Math.abs(budgetSlots(p, [{ stakeCents: full }, { stakeCents: full }]) - (1 + 2 * STEPPE_BUDGET.PER_ARRIVAL)) < 1e-9);
  // 40 full stakes hit the cap; mint_mult scales it.
  const many = Array.from({ length: 40 }, () => ({ stakeCents: full }));
  assert.equal(budgetSlots(p, many), STEPPE_BUDGET.CAP);
  assert.equal(budgetSlots(p, many, 0.5), STEPPE_BUDGET.CAP / 2);
  // Free kits (stake 0) add nothing and open no BASE.
  assert.equal(budgetSlots(p, Array.from({ length: 10 }, () => ({ stakeCents: 0 }))), 0);
  for (const t of TILE_TIERS) {
    const arr = [{ stakeCents: STAKE.FULL[t] }, { stakeCents: STAKE.FULL[t] / 2 }, { stakeCents: 0 }];
    assert.equal(tileBudget({ tier: t, arrivals: arr }), budgetSlots(tileBudgetParams(t), arr));
  }
});

test("rvTierClass: the tier with the nearest RV.AVG_MINT, ties to the lower tier", () => {
  for (const t of TILE_TIERS) assert.equal(rvTierClass(RV.AVG_MINT[t]), t);
  assert.equal(rvTierClass(0), 1);
  assert.equal(rvTierClass(50), 1);
  assert.equal(rvTierClass(10_000), 4);
  assert.equal(rvTierClass(Number.NaN), 1);
  assert.equal(rvTierClass((RV.AVG_MINT[1] + RV.AVG_MINT[2]) / 2), 1);
});

test("tile loot: only T4 has legendary and backpack_4 (HW §10.9)", () => {
  for (const t of [1, 2, 3] as TileTier[]) {
    const tab = MINT_TABLES.TIERS[t];
    assert.ok(tab.rarity.every((r) => r.rarity < 3), `mint T${t}`);
    assert.ok(tab.gear.every((g) => g.def !== "backpack_4"), `gear T${t}`);
    const drop = LOOT_SOURCES.AIRDROPS[t];
    if (drop) assert.ok(drop.weapon.every((r) => r.rarity < 3), `airdrop T${t}`);
  }
  assert.ok(LOOT_SOURCES.STASH[2].weapon.every((r) => r.rarity < 3));
  assert.ok(LOOT_SOURCES.STASH[3].weapon.every((r) => r.rarity < 3));
  assert.ok(LOOT_SOURCES.BOSS_BAGS.warden.weapon.every((r) => r.rarity < 3));
  assert.ok(LOOT_SOURCES.BOSS_BAGS.foreman.weapon.every((r) => r.rarity < 3));
  assert.ok(MINT_TABLES.TIERS[4].rarity.some((r) => r.rarity === 3));
  assert.ok(MINT_TABLES.TIERS[4].gear.some((g) => g.def === "backpack_4"));
  for (const t of TILE_TIERS) {
    const sum = MINT_TABLES.TIERS[t].rarity.reduce((s, r) => s + r.weight, 0);
    assert.equal(sum, 100, `rarity T${t}`);
    near(MINT_TABLES.TIERS[t].gear.reduce((s, g) => s + g.weight, 0), 100, 1e-9, `gear T${t}`);
  }
});

test("tile loot: budget invariant PER_ARRIVAL · AVG_MINT ≤ 0.55 · STAKE.FULL (HW §10.5)", () => {
  const got: number[] = [];
  for (const t of TILE_TIERS) {
    const lhs = BUDGET.PER_ARRIVAL[t] * RV.AVG_MINT[t];
    assert.ok(lhs <= BUDGET.ARRIVAL_STAKE_SHARE_MAX * STAKE.FULL[t], `T${t}: ${lhs}`);
    got.push(Math.round(lhs));
  }
  assert.deepEqual(got, [36, 204, 541, 931]);
});

test("tile loot: the stake counts only equipped unbound non-free gear with ≥ 30 % durability", () => {
  assert.equal(stakeCentsOf([]), 0);
  assert.equal(stakeCentsOf([{ def: "rifle", rarity: 1, durPct: 100 }, { def: "armor_2", rarity: 1, durPct: 50 }]), 500 + 100);
  assert.equal(stakeCentsOf([{ def: "rifle", rarity: 1, durPct: 29 }]), 0);
  assert.equal(stakeCentsOf([{ def: "rifle", rarity: 1, durPct: 30 }]), 150);
  assert.equal(stakeCentsOf([{ def: "rifle", rarity: 1, durPct: 100, bound: true }]), 0);
  assert.equal(stakeCentsOf([{ def: "pistol", rarity: 0, durPct: 100, free: true }]), 0);
  // The free kit is a pistol: 0, below SERVER.ACTIVE and every gate minimum.
  const slots = new Map<string, ItemLike>([
    ["w1", { uid: "u1", def: "smg", qty: 1, rarity: 0, dur: 80, mag: 0, flags: 0, label: "" }],
    ["w2", { uid: "", def: "pistol", qty: 1, rarity: 0, dur: 100, mag: 0, flags: ITEM_FLAG.FREE, label: "" }],
    ["armor", { uid: "u3", def: "armor_2", qty: 1, rarity: 1, dur: 65, mag: 0, flags: 0, label: "" }],
    ["bp", { uid: "u4", def: "backpack_1", qty: 1, rarity: 0, dur: 100, mag: 0, flags: 0, label: "" }],
    ["b0", { uid: "u5", def: "sniper", qty: 1, rarity: 3, dur: 100, mag: 0, flags: 0, label: "" }],
  ]);
  const items = stakeItemsOf(slots, (it) => it.uid === "u4", true);
  assert.equal(items.length, 4);
  // armor_2 has 130 points: 65 points = 50 %.
  assert.equal(stakeCentsOf(items), 120 + 100);
  assert.equal(stakeShare(220, 2), 0.55);
  assert.equal(stakeShare(10_000, 1), 1);
  assert.equal(mintClassFor(stakeShare(200, 2)), "tradable");
  assert.equal(mintClassFor(stakeShare(199, 2)), "worn");
});

test("tile loot review fix: a broken rarity reads as the lowest, never NaN in the stake", () => {
  assert.equal(rvCents("pistol", Number.NaN), 50);
  assert.equal(rvCents("lmg", Number.NaN), 400);
  assert.equal(rvCents("rifle", Number.POSITIVE_INFINITY), 250);
  // Before the fix one NaN rarity turned the whole stake into NaN — every gate and P-7 check failed silently.
  assert.equal(stakeCentsOf([{ def: "pistol", rarity: Number.NaN, durPct: 100 }, { def: "armor_2", rarity: 0, durPct: 100 }]), 250);
});

test("tile loot: tile budget formula and its calibration table (HW §10.5)", () => {
  const norm = (t: TileTier) =>
    tileBudget({ tier: t, arrivals: Array.from({ length: BUDGET.NORM_ARRIVALS[t] }, () => ({ stakeCents: BUDGET.NORM_S[t] * STAKE.FULL[t] })) });
  near(norm(1), 3.7, 1e-9);
  near(norm(2), 10.64, 1e-9);
  near(norm(3), 10.64, 1e-9);
  near(norm(4), 9.84, 1e-9);
  // RV per cycle ≈ $4.5 / $24 / $48 / $65.
  assert.deepEqual(TILE_TIERS.map((t) => Math.round((norm(t) * RV.AVG_MINT[t]) / 100)), [4, 24, 48, 65]);
  // Low population (lowpop60): T2 with 4 credited arrivals ≈ 4.2 slots.
  near(tileBudget({ tier: 2, arrivals: Array.from({ length: 4 }, () => ({ stakeCents: 240 })) }), 4.16, 1e-9);
  // BASE needs q ≥ 2 and never exceeds q − 1: a solo player or stakeless players get none.
  assert.equal(tileBudget({ tier: 2, arrivals: [{ stakeCents: 400 }] }), 0.9);
  assert.equal(tileBudget({ tier: 2, arrivals: [{ stakeCents: 400 }, { stakeCents: 400 }] }), 1 + 1.8);
  assert.equal(tileBudget({ tier: 2, arrivals: Array.from({ length: 30 }, () => ({ stakeCents: 0 })) }), 0);
  // The cap, the multiplier and the taper.
  assert.equal(tileBudget({ tier: 4, arrivals: Array.from({ length: 40 }, () => ({ stakeCents: 9_999 })) }), BUDGET.CAP[4]);
  assert.equal(tileBudget({ tier: 4, arrivals: Array.from({ length: 40 }, () => ({ stakeCents: 9_999 })), mintMult: 0.5 }), BUDGET.CAP[4] * 0.5);
  const wipe = 45 * 60_000;
  assert.equal(budgetTaper(10 * 60_000, wipe), 1);
  assert.equal(budgetTaper(wipe - 3 * 60_000 - 6 * 60_000, wipe), 0.5);
  assert.equal(budgetTaper(wipe - 60_000, wipe), 0);
  near(tileBudget({ tier: 2, arrivals: [{ stakeCents: 400, atMs: wipe - 9 * 60_000 }], wipeAtMs: wipe }), 0.45, 1e-9);
});

test("tile loot: slot price, flare price, regulator, density", () => {
  // A legendary rifle on T4 costs 4 slots, armor L3 one.
  assert.equal(slotPrice(rvCents("rifle", 3), 4), 4);
  assert.equal(slotPrice(rvCents("armor_3", 0), 4), 1);
  assert.equal(slotPrice(0, 1), 1);
  assert.deepEqual([0, 1, 2].map(flarePriceCr), [800, 1_200, 1_600]);
  assert.equal(CR_FLOW.FLARE.FIND_CHANCE, 0.015);
  // M/D above 0.95 → × 0.95, below 0.8 → × 1.05, in the band or < 50 destroyed — no move; range 0.5–1.2.
  assert.equal(regulatorStep(1, 100, 100, 60), 0.95);
  assert.equal(regulatorStep(1, 70, 100, 60), 1.05);
  assert.equal(regulatorStep(1, 90, 100, 60), 1);
  assert.equal(regulatorStep(1, 200, 100, 49), 1);
  assert.equal(regulatorStep(0.51, 200, 100, 60), REGULATOR.RANGE[0]);
  assert.equal(regulatorStep(1.19, 10, 100, 60), REGULATOR.RANGE[1]);
  for (const t of TILE_TIERS) {
    const row = TILE_SPOTS.TIERS[t];
    assert.equal(row.containers.reduce((s, v) => s + v, 0), row.total, `T${t}`);
  }
});

// ---------------------------------------------------------------- transition: Steppe constants WP-3 moves to the book

/**
 * Old constants Steppe callers still read whose rule the book changes (HEX_WORLD_PLAN.md WP-3,
 * «Переход»). Each pair must DIFFER: once WP-3 points the callers at the book (the old name becomes a
 * re-export or goes), the pair matches and its line leaves this list; an old number changed without
 * the list fails too. Empty at the end of WP-3: every old name below now reads the book.
 */
const TRANSITION: ReadonlyArray<{ old: string; book: string; read: () => [unknown, unknown] }> = [];
/** Old names that read the book since WP-3 (or kept its number): they must stay equal. */
const SAME: ReadonlyArray<{ old: string; book: string; read: () => [unknown, unknown] }> = [
  { old: "economy CONTAINER.ROLLS", book: "CR_FLOW.CONTAINER_ROLLS", read: () => [[...CONTAINER.ROLLS], [...CR_FLOW.CONTAINER_ROLLS]] },
  { old: "world-events EVENT_BUDGET.JUNK_CR", book: "CR_FLOW.EVENT_JUNK_CR", read: () => [EVENT_BUDGET.JUNK_CR, CR_FLOW.EVENT_JUNK_CR] },
  {
    old: "world-events LATE_REFILL (containers, CR)", book: "CR_FLOW.LATE_REFILL",
    read: () => [[LATE_REFILL.MAX_PER_CYCLE, LATE_REFILL.JUNK_CR_MAX], [CR_FLOW.LATE_REFILL.MAX_CONTAINERS, CR_FLOW.LATE_REFILL.MAX_CR]],
  },
  {
    old: "economy AUTOSELL (BAL_LO, BAL_HI, MIN)", book: "CR_FLOW.AUTOSELL",
    read: () => [[AUTOSELL.BAL_LO, AUTOSELL.BAL_HI, AUTOSELL.MIN], [CR_FLOW.AUTOSELL.BAL_LO, CR_FLOW.AUTOSELL.BAL_HI, CR_FLOW.AUTOSELL.MIN]],
  },
  { old: "economy MARKET.FEE_BPS", book: "ITEM_SINKS.MARKET_FEE", read: () => [MARKET.FEE_BPS, Math.round(ITEM_SINKS.MARKET_FEE * 10_000)] },
  { old: "world-events LATE_REFILL.START_MS / MAX_TIER", book: "CR_FLOW.LATE_REFILL", read: () => [[LATE_REFILL.START_MS, LATE_REFILL.MAX_TIER], [CR_FLOW.LATE_REFILL.FROM_MS, CR_FLOW.LATE_REFILL.MAX_TIER]] },
];

test("transition (WP-3 done): no Steppe constant differs from the book any more; the old names read it", () => {
  assert.equal(TRANSITION.length, 0, "WP-3 empties the transition list");
  for (const t of TRANSITION) {
    const [old, book] = t.read();
    assert.notDeepEqual(old, book, `${t.old} = ${t.book} now: WP-3 moved it — drop the TRANSITION line`);
  }
  for (const t of SAME) {
    const [old, book] = t.read();
    assert.deepEqual(old, book, `${t.old} drifted from ${t.book}`);
  }
  // The unused v1 repair names already read the book (no second copy).
  assert.equal(REPAIR_CR_PER_POINT, ITEM_SINKS.REPAIR_CR_PER_POINT);
  assert.equal(REPAIR_MAX_DECAY, ITEM_SINKS.REPAIR_MAX_DECAY);
});

test("repair quote (HW §10.12): CR per restored point by weapon rarity / armor and backpack level; the maximum drops by REPAIR_MAX_DECAY", () => {
  const w = ITEM_SINKS.REPAIR_CR_PER_POINT;
  assert.deepEqual(repairQuote("rifle", 3, 25, 100), { restored: 75, cr: 75 * w.weapon[3]!, maxAfter: 100 - 75 * ITEM_SINKS.REPAIR_MAX_DECAY });
  assert.deepEqual(repairQuote("pistol", 0, 99.5, 100), { restored: 0.5, cr: Math.ceil(0.5 * w.weapon[0]!), maxAfter: 99.88 });
  assert.equal(repairQuote("armor_2", 0, 40, 80)!.cr, Math.ceil(40 * w.armor[2]!), "armor by level, up to its current maximum");
  assert.equal(repairQuote("armor_2", 0, 40, 80)!.maxAfter, 80 - 40 * ITEM_SINKS.REPAIR_MAX_DECAY);
  assert.equal(repairQuote("backpack_3", 0, 0, 100)!.cr, 100 * w.backpack[3]!, "backpacks by level");
  assert.equal(repairQuote("rifle", 1, 100, 100), null, "nothing to restore");
  assert.equal(repairQuote("junk_gpu", 3, 0, 100), null, "not a unique");
  assert.equal(repairQuote("rifle", 1, Number.NaN, 100)!.restored, 100, "a broken durability reads as 0");
  // Repairing twice never climbs back: every repair lowers the ceiling.
  const first = repairQuote("smg", 2, 20, 100)!;
  const second = repairQuote("smg", 2, 20, first.maxAfter)!;
  assert.ok(second.maxAfter < first.maxAfter && first.maxAfter < 100);
});
