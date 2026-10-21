/**
 * Economy constants and pure functions of the engine (economy memo, trimmed per critique).
 * Two currencies:
 * - CR: soft, in-game only, never converts to money. Junk autosell, trader consumables, repairs,
 *   CR cosmetics (HW §10.11).
 * - SPOILS: the player market, the store, the guild and the season pass (apps/web lib/p2p, lib/store,
 *   lib/spoils-pay; docs/SPOILS_ECONOMY_V2.md).
 * DB durability is a percentage 0..100 plus max_durability; in a raid InvItem.dur is weapon % or
 * armor absorb points — convert at the API boundary with armorPoints / armorPct.
 * Junk values, DOG_TAG and dogTagCr live in item-defs.ts (one source for the server and the API).
 * LOOT v2 (docs/HEX_WORLD.md §10, WP-3): the lost pool, the bound gear for CR, the SOL starter kit and
 * the CR market are gone. CONTAINER / CONTAINER_LOOT / containerLootFor zone the fungibles by tier
 * (the rules book's CR_FLOW), FLOOR_LOOT / rollFloorLoot the floor; every tradable unique comes from
 * a room's budget (tile-loot.ts, alpha-loot.ts rolls); BOSSES carry the high-value junk.
 */

import { DOG_TAG, dogTagCr, itemDef } from "./item-defs.js";
import { ARMOR, WEAPONS, type AmmoType, type Rarity, type WeaponId } from "./items.js";
import { BOSS_CHANCE } from "./map/steppe.js";
import { BOSS_KINDS, type BossKind, type BossSpot, type ContainerKind, type LootTier } from "./map/types.js";
import { mulberry32, pickWeighted, type Rng } from "./rng.js";
import { CR_FLOW, ITEM_SINKS } from "./tile-loot.js";
import type { ExitType } from "./types.js";

export const CR = { CODE: "CR", START_BALANCE: 1000 } as const;

// ---------------------------------------------------------------- junk autosell

/**
 * Junk autosell regulator. Loot v2 (HW §10.10, WP-3): the band and the floor are the rules book's
 * CR_FLOW.AUTOSELL — 800–2 500 CR on the geared veterans' median, floor ×0.25 (the main CR valve once
 * the bound gear for CR is gone) — with ±5 %/day and no move below MIN_SAMPLE veterans. Never above ×1:
 * the regulator only drains. A stored multiplier outside the range is clamped on the next step.
 */
export const AUTOSELL = {
  BAL_LO: CR_FLOW.AUTOSELL.BAL_LO,
  BAL_HI: CR_FLOW.AUTOSELL.BAL_HI,
  STEP: 0.05,
  MIN: CR_FLOW.AUTOSELL.MIN,
  MAX: 1.0,
  MIN_SAMPLE: 50,
} as const;

/** Daily regulator: veterans' median CR balance steers the autosell multiplier (±STEP a day, clamped to MIN..MAX). */
export function nextAutosellMult(cur: number, veteranMedianCr: number, sample: number): number {
  const c = Math.min(AUTOSELL.MAX, Math.max(AUTOSELL.MIN, cur));
  if (sample < AUTOSELL.MIN_SAMPLE) return c;
  if (veteranMedianCr > AUTOSELL.BAL_HI) return Math.max(AUTOSELL.MIN, c * (1 - AUTOSELL.STEP));
  if (veteranMedianCr < AUTOSELL.BAL_LO) return Math.min(AUTOSELL.MAX, c * (1 + AUTOSELL.STEP));
  return c;
}

export interface JunkSellLine {
  def: string;
  qty: number;
  cr: number;
  /** Dog tags only: victim nickname (receipt line). */
  label?: string;
}

/**
 * CR paid for extracted junk at settlement (applyExit). Values come from ITEM_DEFS; dog tags use
 * dogTagCr(lvl) and may be zeroed by the caller's pair-repeat rule via `dogTagMult` (0 or 1 per
 * line, same order as `items`). Non-junk items are ignored. Floors per line, so the receipt sums.
 */
export function junkSellCr(
  items: ReadonlyArray<{ def: string; qty: number; lvl?: number; label?: string }>,
  mult: number,
  traderBonus = 0,
  dogTagMult?: (index: number) => number,
): { total: number; lines: JunkSellLine[] } {
  const k = mult * (1 + traderBonus);
  const lines: JunkSellLine[] = [];
  items.forEach((it, i) => {
    const d = itemDef(it.def);
    if (d?.cat !== "junk") return;
    const unit = d.id === "junk_dogtag" ? dogTagCr(it.lvl ?? 0) * (dogTagMult ? dogTagMult(i) : 1) : (d.value ?? 0);
    const line: JunkSellLine = { def: d.id, qty: it.qty, cr: Math.floor(unit * it.qty * k) };
    if (it.label) line.label = it.label;
    lines.push(line);
  });
  return { total: lines.reduce((a, l) => a + l.cr, 0), lines };
}

/**
 * Dog-tag pair-repeat rule (applyExit, web-side): the same extractor bringing out tags of the same
 * victim within DOG_TAG.REPEAT_WINDOW_MS gets paid for the first REPEAT_FREE only (alt feeding).
 * `priorSamePair` = tags of this pair already paid inside the window. Use as junkSellCr's dogTagMult.
 */
export function dogTagPairMult(priorSamePair: number): 0 | 1 {
  return priorSamePair < DOG_TAG.REPEAT_FREE ? 1 : 0;
}

/**
 * Container contents rolls, LOOT v2 (HW §10.4; WP-3), on top of the v4 zoning: indexed by LootTier 0..4
 * (zone class: 0 wilds, 1 dachas / fuel / hunter cabins, 2 ordinary POIs, 3 Grain Elevator, 4 Radar
 * Base). The ALPHA LOOT layer is gone: containers hold fungibles only (uniques come from the room's
 * budget or are Worn field finds, alpha-loot.ts).
 * - ROLLS = CR_FLOW.CONTAINER_ROLLS [1, 2, 2, 2, 2]. The second roll of a T1/T2 container (BONUS_TIERS)
 *   is the junk bonus: it runs while the room's bonus junk is under CR_FLOW.JUNK_BONUS_CR (the caller
 *   counts it, rollContainerFungibles bonusCr), then those containers roll once.
 * - FILL_CHANCE: the container rolls empty otherwise; then ROLLS rolls, each empty with EMPTY_CHANCE.
 * - CONS_MULT: the consumable entries' weights × this by tier (junk weights unchanged), so the junk and
 *   the consumables of a tier land on the book's EV each (CR_FLOW.CONTAINER_EV: junk CR / consumables
 *   CR-eq at CONSUMABLES_CR prices, per container of the tier on the Steppe, both rolls; the economy
 *   test checks ±5 % over 400 seeds). Calibrated on the Steppe container mix by tier.
 * - JUNK_VALUE_CAP: junk entries whose unit value is above the tier cap are dropped from the table
 *   (weights renormalise over what is left; the draw count stays the same).
 * - AMMO_QTY_MULT: ammo stacks are scaled, qty = max(1, round(qty × mult)).
 * - MEDKIT_MIN_TIER: medkits come only from T3/T4 containers.
 */
export const CONTAINER = {
  ROLLS: CR_FLOW.CONTAINER_ROLLS as readonly number[],
  /** Container tiers whose second roll is the junk bonus (CR_FLOW.JUNK_BONUS_CR). */
  BONUS_TIERS: [1, 2] as readonly number[],
  FILL_CHANCE: [0.39, 0.65, 0.641, 0.814, 0.879] as readonly number[],
  /** Chance an individual roll is empty. */
  EMPTY_CHANCE: 0.08,
  /** Consumable weight multiplier by tier (calibration to CR_FLOW.CONTAINER_EV). */
  CONS_MULT: [0.902, 5.058, 1.192, 1.065, 0.56] as readonly number[],
  /** Max junk unit value (CR) a container of this tier can hold. */
  JUNK_VALUE_CAP: [55, 55, 110, Infinity, Infinity] as readonly number[],
  /** Ammo stack multiplier by tier. */
  AMMO_QTY_MULT: [0.34, 0.5, 0.5, 0.15, 0.1] as readonly number[],
  /** Medkits only in containers of at least this tier. */
  MEDKIT_MIN_TIER: 3,
  /** Weapons v2: hand grenades only in containers of at least this tier (WEAPONS_V2 §7). */
  GRENADE_MIN_TIER: 2,
  /** Demo mode: CHEST_TABLES unique rolls only in containers of at least this tier. */
  DEMO_UNIQUE_MIN_TIER: 3,
} as const;

/** One weighted fungible entry of a container table (junk, ammo or meds; qty per roll). */
export interface ContainerLootEntry {
  def: string;
  weight: number;
  qty: number;
}

/**
 * Fungibles by container kind (map memo §7: "a fridge gives food and a PC gives computer parts").
 * v4: high-value junk (gold chain, GPU, cold wallet) left the ordinary containers — it drops from
 * bosses (BOSSES[kind].junk), and a little gold chain / GPU stays in safes (T3/T4 only on the
 * Steppe). Per-tier filtering and ammo scaling: containerLootFor. Uniques never come from here: loot v2
 * places budget mints into containers and rolls Worn field finds (alpha-loot.ts); demo mode rolls
 * CHEST_TABLES (tier >= CONTAINER.DEMO_UNIQUE_MIN_TIER).
 */
export const CONTAINER_LOOT: Readonly<Record<ContainerKind, readonly ContainerLootEntry[]>> = {
  // Generic cache: village + industrial junk, a little ammo.
  crate: [
    { def: "junk_apple", weight: 100, qty: 1 }, { def: "junk_water", weight: 80, qty: 1 },
    { def: "junk_canned", weight: 70, qty: 1 }, { def: "junk_bolts", weight: 90, qty: 1 },
    { def: "junk_wires", weight: 60, qty: 1 }, { def: "junk_battery", weight: 40, qty: 1 },
    { def: "junk_fuel", weight: 25, qty: 1 },
    // Weapons v2: bolts (4) replace part of the light ammo (40 → 36); the table weight stays 537.
    { def: "ammo_light", weight: 36, qty: 30 }, { def: "ammo_shell", weight: 20, qty: 10 },
    { def: "bandage", weight: 12, qty: 1 }, { def: "ammo_bolt", weight: 4, qty: 6 },
  ],
  // Industrial.
  toolbox: [
    { def: "junk_bolts", weight: 90, qty: 1 }, { def: "junk_wires", weight: 60, qty: 1 },
    { def: "junk_battery", weight: 40, qty: 1 }, { def: "junk_fuel", weight: 25, qty: 1 },
    { def: "junk_circuit", weight: 20, qty: 1 }, { def: "junk_toolbox", weight: 12, qty: 1 },
  ],
  // Village kitchens.
  fridge: [
    { def: "junk_apple", weight: 100, qty: 1 }, { def: "junk_water", weight: 80, qty: 1 },
    { def: "junk_canned", weight: 70, qty: 1 }, { def: "junk_pills", weight: 40, qty: 1 },
  ],
  // Office: computer parts (GPU / cold wallet moved to bosses).
  pc: [
    { def: "junk_wires", weight: 60, qty: 1 }, { def: "junk_circuit", weight: 20, qty: 1 },
    { def: "junk_hdd", weight: 14, qty: 1 }, { def: "junk_keycard", weight: 5, qty: 1 },
  ],
  // v5 iteration 2: medical weights cut here (bandage 40 → 10, medkit 8 → 2, pills 50 → 100: the
  // radar base's many med cases were 70 % of its consumables), in crate (bandage 25 → 12) and in
  // stash (bandage 15 → 8).
  med_case: [
    { def: "bandage", weight: 10, qty: 1 }, { def: "medkit", weight: 2, qty: 1 },
    { def: "junk_pills", weight: 100, qty: 1 },
  ],
  // Military.
  weapon_box: [
    // v5 iteration 2: heavy (sniper) ammo 15 → 8: high CR-eq, no use to the rifle / shotgun kits.
    // Weapons v2: bolts 4 and grenades 4 (T2+ only, GRENADE_MIN_TIER) replace light 40 → 36 and
    // shells 25 → 21; the table weight stays 148 (value per tier: docs/WEAPONS_V2.md §6).
    { def: "ammo_light", weight: 36, qty: 30 }, { def: "ammo_shell", weight: 21, qty: 10 },
    { def: "ammo_heavy", weight: 8, qty: 10 }, { def: "junk_bolts", weight: 30, qty: 1 },
    { def: "junk_battery", weight: 40, qty: 1 }, { def: "junk_keycard", weight: 5, qty: 1 },
    { def: "ammo_bolt", weight: 4, qty: 6 }, { def: "grenade", weight: 4, qty: 1 },
  ],
  // Long search, valuables only (T3/T4 safes keep a little gold chain and GPU).
  safe: [
    { def: "junk_keycard", weight: 5, qty: 1 }, { def: "junk_hdd", weight: 14, qty: 1 },
    { def: "junk_goldchain", weight: 4, qty: 1 }, { def: "junk_gpu", weight: 2, qty: 1 },
  ],
  // Wilderness ground stash: survival kit only.
  stash: [
    { def: "junk_apple", weight: 100, qty: 1 }, { def: "junk_water", weight: 80, qty: 1 },
    { def: "junk_canned", weight: 70, qty: 1 }, { def: "ammo_light", weight: 15, qty: 30 },
    { def: "bandage", weight: 8, qty: 1 },
  ],
};

const lootForCache = new Map<string, readonly ContainerLootEntry[]>();

/**
 * The effective fungible table of a container of `kind` in a `tier` zone: CONTAINER_LOOT[kind]
 * without junk above CONTAINER.JUNK_VALUE_CAP[tier] and without medkits below MEDKIT_MIN_TIER,
 * ammo quantities scaled by AMMO_QTY_MULT[tier], consumable weights × CONS_MULT[tier]. Memoized; may be
 * empty (then the container is always empty). pickWeighted renormalises the weights.
 */
export function containerLootFor(spot: { kind: ContainerKind; tier: number }): readonly ContainerLootEntry[] {
  const tier = Math.max(0, Math.min(4, Math.floor(spot.tier)));
  const key = `${spot.kind}:${tier}`;
  let t = lootForCache.get(key);
  if (!t) {
    const out: ContainerLootEntry[] = [];
    for (const e of CONTAINER_LOOT[spot.kind]) {
      const d = itemDef(e.def);
      if (!d) continue;
      if (d.cat === "junk" && (d.value ?? 0) > CONTAINER.JUNK_VALUE_CAP[tier]!) continue;
      if (e.def === "medkit" && tier < CONTAINER.MEDKIT_MIN_TIER) continue;
      if (d.cat === "throwable" && tier < CONTAINER.GRENADE_MIN_TIER) continue;
      const qty = d.cat === "ammo" ? Math.max(1, Math.round(e.qty * CONTAINER.AMMO_QTY_MULT[tier]!)) : e.qty;
      const weight = d.cat === "junk" ? e.weight : e.weight * CONTAINER.CONS_MULT[tier]!;
      out.push({ def: e.def, weight, qty: Math.min(qty, d.stack) });
    }
    t = Object.freeze(out);
    lootForCache.set(key, t);
  }
  return t;
}

/** A fungible rolled into a container (uid "" — never a DB item). */
export interface RolledFungible {
  def: string;
  qty: number;
  rarity: Rarity;
}

/** Adds `qty` of `def` to `out`, merging into a stack with room (never two half stacks of apples). */
function addFungible(out: RolledFungible[], def: string, qty: number): void {
  const d = itemDef(def);
  if (!d || qty <= 0) return;
  const prev = out.find((o) => o.def === def && o.qty + qty <= d.stack);
  if (prev) prev.qty += qty;
  else out.push({ def, qty: Math.min(qty, d.stack), rarity: d.rarity });
}

/**
 * Contents of static container `idx` for this match, fungibles only (LOOT v2). Rolled lazily on first
 * open and deterministic in (matchSeed, idx, bonus): the order containers are opened in changes only
 * whether a T1/T2 container still gets its bonus roll. Draw order: fill roll, then per roll an empty
 * roll and a pickWeighted over containerLootFor(spot). Same-def rolls merge up to the def's stack size.
 * `opts.bonus` false: the room's junk bonus is spent (CR_FLOW.JUNK_BONUS_CR), a BONUS_TIERS container
 * rolls once. `bonusCr` = the junk CR its bonus roll gave (the caller adds it to the room's count).
 */
export function rollContainerFungibles(
  matchSeed: number,
  idx: number,
  spot: { kind: ContainerKind; tier: LootTier },
  opts: { bonus?: boolean } = {},
): { items: RolledFungible[]; bonusCr: number } {
  // Mix seed and index (FNV-style) so neighbouring indexes get unrelated streams.
  const rng = mulberry32((Math.imul((matchSeed ^ 0x9e3779b9) >>> 0, 0x01000193) ^ Math.imul(idx + 1, 0x85ebca6b)) >>> 0);
  const tier = Math.max(0, Math.min(4, spot.tier));
  if (rng() >= CONTAINER.FILL_CHANCE[tier]!) return { items: [], bonusCr: 0 };
  const table = containerLootFor({ kind: spot.kind, tier });
  if (table.length === 0) return { items: [], bonusCr: 0 };
  const bonusTier = CONTAINER.BONUS_TIERS.includes(tier);
  const rolls = bonusTier && opts.bonus === false ? 1 : CONTAINER.ROLLS[tier]!;
  const out: RolledFungible[] = [];
  let bonusCr = 0;
  for (let i = 0; i < rolls; i++) {
    if (rng() < CONTAINER.EMPTY_CHANCE) continue;
    const e = pickWeighted(rng, table);
    addFungible(out, e.def, e.qty);
    if (bonusTier && i >= 1) {
      const d = itemDef(e.def);
      if (d?.cat === "junk") bonusCr += (d.value ?? 0) * e.qty;
    }
  }
  return { items: out, bonusCr };
}

/**
 * The exact expectation of one container's fungibles (both rolls): junk CR at item value and
 * consumables in CR-eq at CONSUMABLES_CR prices. The model behind CONTAINER's calibration to the
 * rules book's CR_FLOW.CONTAINER_EV (averaged over a tier's container kinds).
 */
export function containerEv(spot: { kind: ContainerKind; tier: number }): { junkCr: number; consCr: number } {
  const tier = Math.max(0, Math.min(4, Math.floor(spot.tier)));
  const table = containerLootFor({ kind: spot.kind, tier });
  const w = table.reduce((s, e) => s + e.weight, 0);
  if (w <= 0) return { junkCr: 0, consCr: 0 };
  const k = (CONTAINER.FILL_CHANCE[tier]! * CONTAINER.ROLLS[tier]! * (1 - CONTAINER.EMPTY_CHANCE)) / w;
  let junkCr = 0;
  let consCr = 0;
  for (const e of table) {
    const d = itemDef(e.def);
    if (d?.cat === "junk") junkCr += e.weight * (d.value ?? 0) * e.qty;
    else {
      const c = (CONSUMABLES_CR as Readonly<Record<string, { qty: number; cr: number }>>)[e.def];
      if (c) consCr += (e.weight * c.cr * e.qty) / c.qty;
    }
  }
  return { junkCr: junkCr * k, consCr: consCr * k };
}

// ---------------------------------------------------------------- floor loot (MapData.lootSpots)

/** One weighted floor-loot entry (one ground stack). */
export interface FloorLootEntry {
  def: string;
  qty: number;
  weight: number;
}

/**
 * Loose floor loot, v4 (moved here from the game server's match.ts). Most spots stay empty: each
 * spot spawns with SPAWN_CHANCE[spot.tier], then rolls its tier's table. Loot spots are tier 0 in
 * the wilds, tier zone−1 outdoors in a POI and the zone tier indoors, so floor loot concentrates
 * inside contested buildings. Per match (Steppe): wilds ≈ 9 items / ≈ 200 CR-eq (was 185 items /
 * 15.6k), whole map ≈ 1.9k CR-eq of consumables (v4 3.5k, pre-v4 46k), medkits only on tier 3/4
 * spots (≈ 1.0). v5 tuning: SPAWN_CHANCE [0.05, 0.12, 0.2, 0.4, 0.45] → [0.03, 0.1, 0.16, 0.15, 0.2]
 * (rat yield, T2 / T3 / T4 consumable surplus; wilds ≈ 6 items). v5 iteration 2 (K3): T3/T4
 * 0.15 / 0.2 → 0.1 / 0.12, and HIGH heavy ammo 12 → 6, bandage 20 → 10, medkit 8 → 4 (whole map
 * ≈ 1.5k CR-eq, medkits ≈ 0.33 per match).
 * Demo mode: the common floor gun only on spots of tier >= DEMO_GUN_MIN_TIER.
 */
export const FLOOR_LOOT = {
  SPAWN_CHANCE: [0.03, 0.1, 0.16, 0.1, 0.12] as readonly number[],
  /** Tiers 0–1. */
  LOW: [
    { def: "ammo_light", qty: 10, weight: 45 }, { def: "ammo_shell", qty: 4, weight: 20 },
    { def: "bandage", qty: 1, weight: 15 }, { def: "junk_apple", qty: 1, weight: 10 },
    { def: "junk_bolts", qty: 1, weight: 10 },
  ] as readonly FloorLootEntry[],
  /** Tier 2. Weapons v2: bolts 3 replace light 40 → 37 (weight 92 kept). */
  MID: [
    { def: "ammo_light", qty: 15, weight: 37 }, { def: "ammo_shell", qty: 5, weight: 20 },
    { def: "ammo_heavy", qty: 5, weight: 5 }, { def: "bandage", qty: 1, weight: 12 },
    { def: "junk_wires", qty: 1, weight: 10 }, { def: "junk_pills", qty: 1, weight: 5 },
    { def: "ammo_bolt", qty: 3, weight: 3 },
  ] as readonly FloorLootEntry[],
  /** Tiers 3–4. Weapons v2: bolts 3 + grenade 2 replace light 35 → 32 and shells 18 → 16 (weight 80 kept). */
  HIGH: [
    { def: "ammo_light", qty: 30, weight: 32 }, { def: "ammo_shell", qty: 10, weight: 16 },
    { def: "ammo_heavy", qty: 10, weight: 6 }, { def: "bandage", qty: 1, weight: 10 },
    { def: "medkit", qty: 1, weight: 4 }, { def: "junk_battery", qty: 1, weight: 7 },
    { def: "ammo_bolt", qty: 3, weight: 3 }, { def: "grenade", qty: 1, weight: 2 },
  ] as readonly FloorLootEntry[],
  /** Demo mode: chance of a common rifle/shotgun instead, on spots of tier >= DEMO_GUN_MIN_TIER. */
  DEMO_GUN_CHANCE: 0.1,
  DEMO_GUN_MIN_TIER: 3,
} as const;

/** The floor table of a loot spot tier (LOW for 0–1, MID for 2, HIGH for 3–4). */
export function floorLootTable(tier: number): readonly FloorLootEntry[] {
  return tier <= 1 ? FLOOR_LOOT.LOW : tier === 2 ? FLOOR_LOOT.MID : FLOOR_LOOT.HIGH;
}

/**
 * Floor loot of one spot: a spawn roll, then (if it spawned) a pickWeighted over the tier's table.
 * Uses the caller's match rng (two draws when it spawns, one otherwise). null = nothing spawns.
 */
export function rollFloorLoot(rng: Rng, tier: number): { def: string; qty: number } | null {
  const t = Math.max(0, Math.min(4, Math.floor(tier)));
  if (rng() >= FLOOR_LOOT.SPAWN_CHANCE[t]!) return null;
  const e = pickWeighted(rng, floorLootTable(t));
  return { def: e.def, qty: e.qty };
}

// ---------------------------------------------------------------- items & durability

export type EconKind = "weapon" | "armor" | "backpack";
export type TemplateKey = `weapon:${WeaponId}:${Rarity}` | `armor:${1 | 2 | 3}` | `backpack:${1 | 2 | 3 | 4}`;

/** Market template of a unique: weapons by type and rarity, armor/backpacks by level. */
export function templateKey(item: { def: string; rarity: number }): TemplateKey | null {
  const d = itemDef(item.def);
  if (!d) return null;
  if (d.cat === "weapon" && d.weapon) return `weapon:${d.weapon}:${Math.max(0, Math.min(3, item.rarity)) as Rarity}`;
  if (d.cat === "armor" && d.armorLevel) return `armor:${d.armorLevel}`;
  if (d.cat === "backpack" && d.bpLevel) return `backpack:${d.bpLevel}`;
  return null;
}

/**
 * Weapons v2 (docs/WEAPONS_V2.md §9): guns whose market templates have NO reference price in the
 * market currency yet — Vlad sets them. Until then the demo seed never lists them (apps/web
 * economy/seed.ts npcPriceMinor → null) and the market shows "no reference price yet"; trades still
 * work and build the price index like any template. Remove a gun from here once it is priced.
 */
export const UNPRICED_WEAPONS: ReadonlySet<WeaponId> = new Set<WeaponId>(["smg", "lmg", "revolver", "crossbow"]);

/** Does this market template have a reference price (false = a Weapons v2 gun not priced yet)? */
export function templateRefPriced(template: string): boolean {
  const [cat, w] = template.split(":");
  return !(cat === "weapon" && w !== undefined && UNPRICED_WEAPONS.has(w as WeaponId));
}

/**
 * Every weapon template that exists in live play (WeaponDef.minRarity: no common LMG or crossbow),
 * in WEAPON_IDS × rarity order, with its reference-price status.
 */
export function liveWeaponTemplates(): Array<{ template: TemplateKey; weapon: WeaponId; rarity: Rarity; priced: boolean }> {
  const out: Array<{ template: TemplateKey; weapon: WeaponId; rarity: Rarity; priced: boolean }> = [];
  for (const w of Object.keys(WEAPONS) as WeaponId[]) {
    for (const r of [0, 1, 2, 3] as const) {
      if (r < (WEAPONS[w].minRarity ?? 0)) continue;
      out.push({ template: `weapon:${w}:${r}`, weapon: w, rarity: r, priced: !UNPRICED_WEAPONS.has(w) });
    }
  }
  return out;
}

/** DB % → in-raid armor absorb points. */
export function armorPoints(maxPoints: number, durPct: number): number {
  return (maxPoints * Math.max(0, Math.min(100, durPct))) / 100;
}
/** In-raid armor absorb points → DB %. */
export function armorPct(maxPoints: number, points: number): number {
  return maxPoints > 0 ? Math.max(0, Math.min(100, (points / maxPoints) * 100)) : 0;
}

/** Economy view of a unique (DB row). */
export interface EconItem {
  uid: string;
  def: string;
  rarity: Rarity;
  /** 0..100 percent. */
  dur: number;
  /** Starts at 100, only goes down (repairs). */
  maxDur: number;
  /** Bound (Worn find, repaired, ration, first-raid crate, pre-v2 trader gear): never listable. */
  bound: boolean;
  /** Giveaway lock: raids the ITEM must still be extracted in (by anyone) before listing. */
  lockRaids: number;
}

// ---------------------------------------------------------------- traders (consumables only in v2)

export type ConsumableId = "bandage" | "medkit" | "ammo_light" | "ammo_shell" | "ammo_heavy" | "ammo_bolt" | "grenade";
/**
 * Junker offers (CR only, never SOL). Weapons v2: bolts and the hand grenade at the CR prices
 * proposed in docs/WEAPONS_V2.md §7 (Vlad to confirm).
 */
export const CONSUMABLES_CR: Readonly<Record<ConsumableId, { qty: number; cr: number }>> = {
  bandage: { qty: 1, cr: 60 },
  medkit: { qty: 1, cr: 220 },
  ammo_light: { qty: 30, cr: 45 },
  ammo_shell: { qty: 10, cr: 60 },
  ammo_heavy: { qty: 10, cr: 110 },
  ammo_bolt: { qty: 5, cr: 90 },
  grenade: { qty: 1, cr: 180 },
};

/**
 * Unused since v2 (cut list 2); the loot v2 repair (HW §10.12) lives in the rules book and these
 * names read it, so no second copy can drift (WP-3 wires the repair to ITEM_SINKS). Index: weapon by
 * rarity, armor/backpack by level.
 */
export const REPAIR_CR_PER_POINT = ITEM_SINKS.REPAIR_CR_PER_POINT;
export const REPAIR_MAX_DECAY = ITEM_SINKS.REPAIR_MAX_DECAY;

// ---------------------------------------------------------------- tier score

/**
 * Tier score of a unique: 2 = top (weapon of rarity >= 2, armor_3, backpack_3), 1 = rare (weapon r1,
 * armor_2, backpack_2), 0 = everything else (incl. non-uniques). Pool-era name kept for the boss's
 * wielding order and the harness; loot v2 prices items in RV (tile-loot.ts rvCents) instead.
 */
export function uniqueTierScore(def: string, rarity: number): 0 | 1 | 2 {
  const d = itemDef(def);
  if (!d?.unique) return 0;
  if (d.cat === "weapon") return rarity >= 2 ? 2 : rarity >= 1 ? 1 : 0;
  const lvl = d.cat === "armor" ? d.armorLevel : d.cat === "backpack" ? d.bpLevel : undefined;
  return lvl === 3 ? 2 : lvl === 2 ? 1 : 0;
}

// ---------------------------------------------------------------- bosses (v4: top loot on bosses)

/** A boss guard's kit. Its gear is FREE (vanishes on death); it drops rollGuardLoot. */
export interface BossGuardDef {
  weapon: WeaponId;
  rarity: Rarity;
  /** Armor level 0..3 (0 = none). */
  armor: 0 | 1 | 2 | 3;
  hp: number;
}

/** One boss-only junk roll: `qty` of `def` with `chance`. */
export interface BossJunkRoll {
  def: string;
  qty: number;
  chance: number;
}

export interface BossDef {
  kind: BossKind;
  /** Display name (Player.nickname of the boss). */
  name: string;
  /** Display name of its guards. */
  guardName: string;
  /** false = the boss never spawns (rollBossSpawns still draws for it, so others do not shift). */
  enabled: boolean;
  /** Spawn chance per match (= BOSS_CHANCE[kind], copied into BossSpot.chance by the generator). */
  spawnChance: number;
  /** Max HP (above PLAYER.MAX_HP: needs the per-runtime maxHp; heals cap at this). */
  hp: number;
  /** Armor level 1..3; the boss's armor is FREE (vanishes), so no pool item ever breaks on it. */
  armor: 1 | 2 | 3;
  /** Weapon it uses when no pool weapon sits in its bag (FREE). */
  weapon: WeaponId;
  weaponRarity: Rarity;
  guards: readonly BossGuardDef[];
  /** Boss-only junk (rollBossJunk), the only map source of cold wallets. */
  junk: readonly BossJunkRoll[];
  /** Meds it carries (uses medkits below BOSS_AI.HEAL_BELOW_FRAC; leftovers drop, non-FREE). */
  meds: { medkit: number; bandage: number };
  /**
   * Rounds of its weapon's ammo in its bag: non-FREE and never fired (11.10), so its body always yields
   * them. It fights with a FREE reserve of BOSS_FREE_AMMO + this (game-server boss.ts bossFreeAmmo).
   */
  ammo: number;
}

/**
 * The three Steppe bosses (scratchpad design §2). Spawn is rolled once per match from the match
 * seed (rollBossSpawns), never respawns, never extracts, never loots. Effective HP (damage to kill,
 * effectiveHp): Commander 313, Foreman 369, Warden 375. v5 tuning (harness boss-kill bands with the
 * marauder squads at the POI): Commander 400 HP / armor 3 → 310 / armor 2 and three rifle guards
 * (armor 1, 100 HP, 80 since iteration 2; the sniper guard is gone; its kill rate is set by the guards and the radar
 * marauders, not by its HP: 250–310 HP all measure ≈ 3 % for a hunter kit), Foreman 300 → 240 HP with rifle + pistol guards
 * (armor 1, 90 HP), Warden 250 → 300 HP. v5 iteration 2 (lever C4, with NPC_CAMPS.radar.squads 2 → 1):
 * Commander 310 / armor 2 → 250 / armor 1 and its guards 100 → 80 HP. 250 HP with 100 HP guards
 * measured 16.4 % on 100 seeds but only 5.9 % on 180 seeds once the K3 loot cuts took the radar
 * floor ammo a hunter refills from; with 80 HP guards a hunter kit kills it in 14.7 % of the raids
 * it spawns in (180 seeds, target 12–25 %, survival 0.59), a starter kit 0 %, a free kit 0 %.
 * (Loot v2: the event boss's bag is LOOT_SOURCES.BOSS_BAG from the room's budget, sim/mint.ts.)
 * Boss junk EV: Commander ≈ 2,980 CR, Foreman ≈ 2,150 CR, Warden ≈ 925 CR.
 */
export const BOSSES: Readonly<Record<BossKind, BossDef>> = {
  commander: {
    kind: "commander", name: "Commander", guardName: "Radar guard", enabled: true,
    spawnChance: BOSS_CHANCE.commander, hp: 250, armor: 1, weapon: "rifle", weaponRarity: 2,
    // Weapons v2 (WEAPONS_V2 §8): the third guard carries a FREE light machine gun (never drops).
    guards: [
      { weapon: "rifle", rarity: 1, armor: 1, hp: 80 },
      { weapon: "rifle", rarity: 0, armor: 1, hp: 80 },
      { weapon: "lmg", rarity: 0, armor: 1, hp: 80 },
    ],
    junk: [
      { def: "junk_coldwallet", qty: 1, chance: 0.35 }, { def: "junk_gpu", qty: 1, chance: 0.5 },
      { def: "junk_goldchain", qty: 1, chance: 0.6 }, { def: "junk_keycard", qty: 1, chance: 1 },
    ],
    meds: { medkit: 2, bandage: 0 },
    ammo: 90,
  },
  foreman: {
    kind: "foreman", name: "Foreman", guardName: "Elevator thug", enabled: true,
    spawnChance: BOSS_CHANCE.foreman, hp: 240, armor: 2, weapon: "shotgun", weaponRarity: 1,
    // Weapons v2 (WEAPONS_V2 §8): the second guard's pistol becomes a FREE revolver.
    guards: [
      { weapon: "rifle", rarity: 0, armor: 1, hp: 90 },
      { weapon: "revolver", rarity: 0, armor: 1, hp: 90 },
    ],
    junk: [
      { def: "junk_goldchain", qty: 1, chance: 0.6 }, { def: "junk_gpu", qty: 1, chance: 0.35 },
      { def: "junk_keycard", qty: 1, chance: 0.5 }, { def: "junk_hdd", qty: 2, chance: 1 },
    ],
    meds: { medkit: 1, bandage: 0 },
    ammo: 30,
  },
  warden: {
    kind: "warden", name: "Warden", guardName: "Depot watchman", enabled: true,
    spawnChance: BOSS_CHANCE.warden, hp: 300, armor: 1, weapon: "shotgun", weaponRarity: 0,
    guards: [
      { weapon: "rifle", rarity: 0, armor: 0, hp: 100 },
      { weapon: "pistol", rarity: 0, armor: 0, hp: 100 },
    ],
    junk: [
      { def: "junk_goldchain", qty: 1, chance: 0.4 }, { def: "junk_keycard", qty: 1, chance: 0.3 },
      { def: "junk_battery", qty: 3, chance: 1 },
    ],
    meds: { medkit: 0, bandage: 2 },
    ammo: 20,
  },
};

/** Boss / guard AI tuning (server sim/boss.ts). */
export const BOSS_AI = {
  /**
   * Aim sloppiness (marauders 1.26–2.24, npc.ts MARAUDER). Alpha softening (2026-10, Vlad): boss
   * 0.7 → 0.84 (× 1.2), guards 0.85 → 1.19 (× 1.4), reaction [300, 550] → [500, 750] ms.
   */
  BOSS_SLOPPINESS: 0.84,
  GUARD_SLOPPINESS: 1.19,
  REACT_MS: [500, 750] as readonly [number, number],
  /** Leash around the BossSpot (boss) / the guard's post (guards). */
  LEASH_BOSS_PX: 600,
  LEASH_GUARD_PX: 900,
  /** A gunshot within this distance of a group member alerts the whole group… */
  ALERT_HEAR_PX: 1200,
  /** …for this long, with the last-known position. */
  ALERT_MS: 25_000,
  /** The boss heals (medkit) below this HP fraction. */
  HEAL_BELOW_FRAC: 0.5,
  /**
   * @deprecated NPC MODEL v5 removed the PMC player-bots that used it; delete with the bot code
   * (game-server sim/bot.ts).
   */
  BOT_AVOID_PX: 1500,
  /**
   * @deprecated alias of NPC.NO_BREAK (npc.ts): every NPC role (boss, guard, marauder) is exempt
   * from BREAK_CHANCE_ON_DEATH. Kept for one release.
   */
  NO_BREAK: true,
} as const;

/** Salt of the boss spawn roll: mulberry32(matchSeed ^ BOSS_SALT). */
export const BOSS_SALT = 0xb055_5a17;

/**
 * Which of the map's boss spots spawn this match. One draw per spot in array order (also for a
 * disabled boss, so toggling one never shifts the others): spawned when BOSSES[kind].enabled and
 * the draw < spot.chance. Deterministic in matchSeed. Legacy roster matches and the sim harness only:
 * WORLD v6 spawns exactly the event boss of bossEventOf.
 */
export function rollBossSpawns(matchSeed: number, spots: readonly BossSpot[]): BossSpot[] {
  const rng = mulberry32((matchSeed ^ BOSS_SALT) >>> 0);
  const out: BossSpot[] = [];
  for (const s of spots) {
    const r = rng();
    if (BOSSES[s.kind]?.enabled && r < s.chance) out.push(s);
  }
  return out;
}

// ---------------------------------------------------------------- boss events (WORLD v6, D12–D14)

/**
 * WORLD v6 boss events: exactly one boss map per block of BLOCK_CYCLES cycles; an event boss that
 * took no damage and has no human within its leash returns to full HP after RESET_AFTER_MS.
 */
export const BOSS_EVENT = { BLOCK_CYCLES: 3, RESET_AFTER_MS: 180_000 } as const;

/**
 * Boss fights (docs/GAME_DESIGN.md §7c, server sim/boss-fight.ts + npc.ts): two phases and one
 * signature move per boss. Phase 2 starts once at PHASE2_FRAC of the boss's max HP (announced to the
 * humans within ARENA_PX of the boss: roar + toast) and ends only when the HP reset rule (BOSS_EVENT)
 * puts it back to full. Every move is telegraphed (Player.bossTell) for its TELL_MS before it lands.
 * Index [0] / [1] of a pair = phase 1 / phase 2. Nothing here mints value beyond rounds: thrown
 * grenades come from a FREE stock that is never in the corpse, reinforcements carry FREE gear plus
 * the guard ammo line (11.10: every guard body holds ammo; once per boss life).
 */
export const BOSS_FIGHT = {
  PHASE2_FRAC: 0.5,
  /** Humans within this distance of the boss get the phase / call events (toast + roar). */
  ARENA_PX: 1400,
  /** Phase 2: semi-auto press interval × this (never below the weapon's own fire interval)… */
  PHASE2_FIRE_MULT: 0.7,
  /** …and reaction delay × this. */
  PHASE2_REACT_MULT: 0.7,
  /** Foreman: server-authoritative grenades (the shared grenade system: fuse, bounces, walls, warning ring). */
  FOREMAN: {
    TELL_MS: 500,
    COOLDOWN_MS: [10_000, 7_000] as readonly [number, number],
    /** Throws only at a target point this far away (never at its own feet)… */
    MIN_PX: 200,
    /** …and within the hand-grenade range. */
    MAX_PX: 540,
    /** Only at someone it saw within this long (no throwing at sounds). */
    SEEN_MS: 3_000,
    /** FREE grenades per boss life (never in the corpse). */
    STOCK: 5,
  },
  /** Commander: radios for reinforcements once per boss life, in phase 2, while fighting. */
  COMMANDER: {
    TELL_MS: 1_200,
    CALL_COUNT: 2,
    /** FREE kit; the corpse holds the guard ammo line only (guardAmmoDrop: no crate roll, no bandage). */
    GUARD: { weapon: "rifle" as WeaponId, rarity: 0 as Rarity, armor: 1 as const, hp: 80 },
  },
  /** Warden: a telegraphed straight charge, then the shotgun; it ducks into cover between bursts. */
  WARDEN: {
    TELL_MS: 600,
    DASH_MS: 550,
    /** Walking speed × this while dashing (≈ 680 px/s, ≈ 370 px at most; walls and its leash stop it). */
    SPEED_MULT: 2.6,
    /** Charges at a visible target with a clear line between this far… */
    MIN_PX: 170,
    /** …and this far. */
    MAX_PX: 520,
    /** The dash stops this close to the target. */
    STOP_PX: 80,
    COOLDOWN_MS: [8_000, 5_000] as readonly [number, number],
    /** Cover after each shotgun shot before peeking again. */
    COVER_MS: [1_100, 700] as readonly [number, number],
  },
} as const;

/** Player.bossTell: the move a boss is winding up (or running) right now. */
export const BOSS_TELL = { NONE: 0, THROW: 1, CALL: 2, CHARGE: 3, DASH: 4 } as const;
export type BossTell = (typeof BOSS_TELL)[keyof typeof BOSS_TELL];

/** Permanent title granted for killing `kind` (killer + party mates who damaged it), COSMETICS id. */
export function bossTrophyId(kind: BossKind): string {
  return `t-${kind}-slayer`;
}

/** Seeded Fisher–Yates shuffle (mulberry32 of `seed`). */
function shuffleSeeded<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  const rng = mulberry32(seed >>> 0);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const t = out[i]!;
    out[i] = out[j]!;
    out[j] = t;
  }
  return out;
}

/**
 * The boss of `cycle`, or null. hash(label) → uint32 (the game server passes an HMAC of its world
 * secret; tests pass any deterministic function). Pure; same answer for every caller with the same hash.
 *   kinds = BOSS_KINDS.filter(k => BOSSES[k].enabled); none → null
 *   b = floor(cycle / 3); raw(b) = hash("pos|" + b) % 3
 *   pos(b) = raw(b) === 0 && raw(b − 1) === 2 ? 1 : raw(b)        (no two boss maps in a row)
 *   cycle % 3 !== pos(b) → null
 *   r = floor(b / kinds.length); perm(r) = seeded shuffle of kinds by hash("perm|" + r)
 *   if perm(r)[0] === perm(r − 1)[last] swap perm(r)[0] and perm(r)[1]   (length ≥ 3; the swap never
 *   touches the last element, so perm(r − 1)'s raw shuffle is the one to compare with)
 *   return perm(r)[b % kinds.length]
 * Two enabled kinds alternate (ordered by hash("perm|0")); one enabled kind is every boss map.
 * Gap between boss maps: 2–5 cycles.
 */
export function bossEventOf(cycle: number, hash: (label: string) => number): BossKind | null {
  const kinds = BOSS_KINDS.filter((k) => BOSSES[k].enabled);
  if (kinds.length === 0) return null;
  const B = BOSS_EVENT.BLOCK_CYCLES;
  const c = Math.floor(cycle);
  const b = Math.floor(c / B);
  const raw = (blk: number): number => (hash(`pos|${blk}`) >>> 0) % B;
  const rb = raw(b);
  const pos = rb === 0 && raw(b - 1) === B - 1 ? 1 : rb;
  if (((c % B) + B) % B !== pos) return null;
  const L = kinds.length;
  if (L === 1) return kinds[0]!;
  const idx = ((b % L) + L) % L;
  if (L === 2) {
    const base = shuffleSeeded(kinds, hash("perm|0"));
    return base[idx]!;
  }
  const r = Math.floor(b / L);
  const perm = shuffleSeeded(kinds, hash(`perm|${r}`));
  const prev = shuffleSeeded(kinds, hash(`perm|${r - 1}`));
  if (perm[0] === prev[L - 1]) {
    const t = perm[0]!;
    perm[0] = perm[1]!;
    perm[1] = t;
  }
  return perm[idx]!;
}

function bossRng(matchSeed: number, kind: BossKind, salt: number): Rng {
  const k = BOSS_KINDS.indexOf(kind) + 1;
  return mulberry32((Math.imul((matchSeed ^ BOSS_SALT) >>> 0, 0x01000193) ^ Math.imul(k * 31 + salt, 0x85ebca6b)) >>> 0);
}

/** Boss-only junk on the boss's corpse: one draw per BOSSES[kind].junk entry; deterministic in (matchSeed, kind). */
export function rollBossJunk(matchSeed: number, kind: BossKind): RolledFungible[] {
  const rng = bossRng(matchSeed, kind, 0);
  const out: RolledFungible[] = [];
  for (const j of BOSSES[kind].junk) if (rng() < j.chance) addFungible(out, j.def, j.qty);
  return out;
}

/**
 * Non-FREE guard drop: rounds of its weapon's ammo per kind and a bandage with BANDAGE_CHANCE (was
 * always 1). NPC MODEL v5 trim ("found < consumed"): ammo 30 / 10 / 10 → 15 / 5 / 5. FTUE (11.10,
 * Vlad: "a killed bot always drops ammo"): 15 / 5 / 5 → 30 / 12 / 10, the high-class marauder stack
 * (npc.ts NPC_LOOT); a weapon with no entry here (bolts) drops FALLBACK_AMMO instead, so a guard
 * body always holds ammo. The Commander's reinforcements drop the ammo line alone (guardAmmoDrop).
 */
export const GUARD_DROP = {
  AMMO: { light: 30, shell: 12, heavy: 10, bolt: 0 } as const,
  FALLBACK_AMMO: "light" as AmmoType,
  BANDAGE_CHANCE: 0.5,
} as const;

/** The ammo line of a guard wielding `weapon` (GUARD_DROP.AMMO, else FALLBACK_AMMO). */
export function guardAmmoDrop(weapon: WeaponId): RolledFungible {
  const own = WEAPONS[weapon].ammo;
  const type = GUARD_DROP.AMMO[own] > 0 ? own : GUARD_DROP.FALLBACK_AMMO;
  return { def: `ammo_${type}`, qty: GUARD_DROP.AMMO[type], rarity: 0 };
}

/**
 * Non-FREE drop of guard `guardIdx` of `kind` standing in a `tier` zone: one roll of the tier's
 * crate table (containerLootFor), its ammo line (guardAmmoDrop) and a bandage with
 * GUARD_DROP.BANDAGE_CHANCE (that draw comes last, so the crate roll is the same as in v4). Its own
 * gear is FREE and vanishes. Deterministic in (matchSeed, kind, guardIdx).
 */
export function rollGuardLoot(matchSeed: number, kind: BossKind, guardIdx: number, tier: number): RolledFungible[] {
  const rng = bossRng(matchSeed, kind, 1 + guardIdx);
  const out: RolledFungible[] = [];
  const table = containerLootFor({ kind: "crate", tier });
  if (table.length > 0) {
    const e = pickWeighted(rng, table);
    addFungible(out, e.def, e.qty);
  }
  const g = BOSSES[kind].guards[guardIdx];
  if (g) {
    const a = guardAmmoDrop(g.weapon);
    addFungible(out, a.def, a.qty);
  }
  if (rng() < GUARD_DROP.BANDAGE_CHANCE) addFungible(out, "bandage", 1);
  return out;
}

/**
 * Damage needed to kill `hp` behind fresh armor of `armorLevel` (ARMOR absorb / durability):
 * the armor takes `absorb` of each hit until its points run out, the rest goes to HP.
 */
export function effectiveHp(hp: number, armorLevel: 0 | 1 | 2 | 3): number {
  if (armorLevel === 0) return hp;
  const a = ARMOR[armorLevel];
  const hpWhileArmored = (a.durability / a.absorb) * (1 - a.absorb);
  return hp <= hpWhileArmored ? hp / (1 - a.absorb) : hp + a.durability;
}

// ---------------------------------------------------------------- player market (SPOILS, lib/p2p)

/**
 * The player market's rules that outlive the CR market (GAME_DESIGN §17; the market itself trades in
 * SPOILS, apps/web lib/p2p). The fee is the rules book's ITEM_SINKS.MARKET_FEE; listing needs
 * durability ≥ ITEM_SINKS.LIST_MIN_DUR. Loot v2 (WP-3) removed the CR lots, their listing fees, price
 * bands and buy limits.
 */
export const MARKET = {
  /** ITEM_SINKS.MARKET_FEE in basis points (5 %). */
  FEE_BPS: Math.round(ITEM_SINKS.MARKET_FEE * 10_000),
  LISTING_TTL_MS: 7 * 24 * 3600_000,
  MAX_ACTIVE_LISTINGS: 20,
  /** Alpha (06.10, Vlad): selling opens at level 1. Was 5. */
  SELL_UNLOCK_LEVEL: 1,
  /**
   * Pivot 21.10 (Vlad): a lot is priced in CR (settled on the CR ledger at once, the fee burned) or in SPOILS (the
   * wallet-to-wallet rails). The highest CR price of one lot.
   */
  CR_PRICE_MAX: 10_000_000,
} as const;

/** The currencies a player-market lot may be priced in (pivot 21.10). */
export type MarketCurrency = "cr" | "spoils";
export const MARKET_CURRENCIES: readonly MarketCurrency[] = ["cr", "spoils"];

/** The CR fee of a CR lot of `price` (MARKET.FEE_BPS, rounded down; a sink — nobody receives it). */
export function crMarketFee(price: number): number {
  return Math.floor((Math.max(0, Math.floor(price)) * MARKET.FEE_BPS) / 10_000);
}


// ---------------------------------------------------------------- progression

/**
 * WORLD v6 XP (D23), granted only by the web at exit (xpForExit). Extract and haul XP need an
 * extract after ≥ MIN_ONMAP_MS on the map; no XP for time alive or for entering. The grind lines
 * (extract, haul, containers, marauders, guards) are soft-capped per UTC day; boss and ranked PvP
 * kills are not. PVP_PAIR_PER_DAY: ranked kills per (killer, victim) pair per 24 h (D24).
 */
/** WORLD v6 hot zones (world-events.ts HOT.XP_MULT): container XP multiple inside an active hot zone. */
export const HOT_ZONE_XP_MULT = 1.5;

export const XP = {
  EXTRACT_BASE: 100,
  EXTRACT_PER_MIN: 10,
  EXTRACT_MAX_MIN: 25,
  MIN_ONMAP_MS: 8 * 60_000,
  HAUL_CR_PER_XP: 10,
  HAUL_MAX: 150,
  CONTAINER: 2,
  CONTAINER_MAX: 30,
  NPC: 20,
  GUARD: 40,
  /** In-raid objectives (objectives.ts): a room unlocked, a safe cracked, a hidden cache opened. */
  OBJECTIVE: 30,
  /** Objectives that pay per entry (the rest count 0). */
  OBJECTIVE_MAX: 5,
  BOSS: 400,
  PVP: 80,
  PVP_PAIR_PER_DAY: 2,
  /**
   * Ranked PvP (D24, review fix): the victim's account is at least this old and at least
   * PVP_VICTIM_MIN_LEVEL, so fresh unverified alts are never ranked victims (XP and Kills board).
   */
  PVP_VICTIM_MIN_AGE_MS: 72 * 3600_000,
  PVP_VICTIM_MIN_LEVEL: 5,
  /** Ranked kills per killer per UTC day that pay the pvp line (the Kills board counts them all). */
  PVP_DAILY_MAX: 10,
  FIRST_EXTRACT_MAX: 300,
  DAILY_SOFT_CAP: 2_500,
  /** Above the daily cap the activity lines (containers, marauders, guards) pay this share. */
  DAILY_OVER_MULT: 0.25,
  /**
   * Above the daily cap the time lines (extract, haul) pay this share: 0 = a hard cap, so a bot that
   * only hides and extracts all day stops earning once the day's grind is full (review fix).
   */
  DAILY_TIME_OVER_MULT: 0,
} as const;

/**
 * "quest" = daily tasks completed by this exit (quests.ts): added by the web after xpForExit, outside
 * the daily soft cap (xp_grind) and the first-extract bonus; qty = tasks completed.
 */
export type XpKey = "extract" | "haul" | "containers" | "objectives" | "npc" | "guard" | "boss" | "pvp" | "first_extract" | "daily_cap" | "quest";
/** One line of the XP receipt: `qty` units of `key` worth `xp` (daily_cap is negative). */
export interface XpLine {
  key: XpKey;
  qty: number;
  xp: number;
}
export const XP_LINE_LABEL: Readonly<Record<XpKey, string>> = {
  extract: "Extracted",
  haul: "Haul",
  containers: "Containers searched",
  objectives: "Objectives",
  npc: "Marauders",
  guard: "Guards",
  boss: "Boss",
  pvp: "Raiders",
  first_extract: "First extract today",
  daily_cap: "Daily limit",
  quest: "Daily task",
};

export interface XpInput {
  exit: ExitType;
  onMapMs: number;
  /** Junk CR of this exit's autosell receipt, dog tags excluded. */
  haulCr: number;
  /** RaidStats.containersSearched. */
  containers: number;
  /** RaidStats.hotContainers: of those, searched inside an active hot zone (× HOT_ZONE_XP_MULT). Default 0. */
  hotContainers?: number;
  /** RaidStats.objectives: rooms unlocked, safes cracked, caches opened (XP.OBJECTIVE each, ≤ OBJECTIVE_MAX). Default 0. */
  objectives?: number;
  /** npcKillCount(report) − guardKills. */
  marauders: number;
  guards: number;
  bosses: number;
  rankedPvp: number;
  /** Σ raid_exits.xp_grind today (UTC), this entry excluded. */
  grindToday: number;
  firstExtractToday: boolean;
}

const cnt = (v: number): number => (Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0);

/**
 * XP of one exit (D23):
 *   qualifies = exit === "extract" && onMapMs ≥ MIN_ONMAP_MS
 *   extract = qualifies ? EXTRACT_BASE + EXTRACT_PER_MIN × min(EXTRACT_MAX_MIN, floor(onMapMs / 60000)) : 0
 *   haul    = qualifies ? min(HAUL_MAX, floor(haulCr / HAUL_CR_PER_XP)) : 0
 *   containers = CONTAINER × min(CONTAINER_MAX, containers); npc = NPC × marauders; guard = GUARD × guards
 *   objectives = OBJECTIVE × min(OBJECTIVE_MAX, objectives)
 *   (exit "mia": containers = objectives = 0 — D9, a wiped player gets the kill lines only)
 *   time = extract + haul; act = containers + objectives + npc + guard; raw = time + act
 *   room = max(0, DAILY_SOFT_CAP − grindToday); the time lines fill the room first (the split that
 *   pays the player most): timeIn = min(time, room), actIn = min(act, room − timeIn)
 *   grind = timeIn + actIn + floor((time − timeIn) × DAILY_TIME_OVER_MULT) + floor((act − actIn) × DAILY_OVER_MULT)
 *   subtotal = grind + BOSS × bosses + PVP × rankedPvp   (rankedPvp: the caller applies PVP_DAILY_MAX)
 *   first = qualifies && firstExtractToday ? min(FIRST_EXTRACT_MAX, subtotal) : 0
 * Lines: every non-zero term in that order; "daily_cap" = grind − raw (negative) when the cap bit.
 * `grind` is what raid_exits.xp_grind stores (counts toward later grindToday).
 */
export function xpForExit(i: XpInput): { total: number; grind: number; lines: XpLine[] } {
  const onMap = Number.isFinite(i.onMapMs) ? Math.max(0, i.onMapMs) : 0;
  const qualifies = i.exit === "extract" && onMap >= XP.MIN_ONMAP_MS;
  const minutes = Math.min(XP.EXTRACT_MAX_MIN, Math.floor(onMap / 60_000));
  const extract = qualifies ? XP.EXTRACT_BASE + XP.EXTRACT_PER_MIN * minutes : 0;
  const haulCr = cnt(i.haulCr);
  const haul = qualifies ? Math.min(XP.HAUL_MAX, Math.floor(haulCr / XP.HAUL_CR_PER_XP)) : 0;
  const nCont = i.exit === "mia" ? 0 : Math.min(XP.CONTAINER_MAX, cnt(i.containers));
  // WORLD v6 hot zones: the hot ones among the counted containers pay × HOT_ZONE_XP_MULT.
  const nHot = Math.min(nCont, cnt(i.hotContainers ?? 0));
  const containers = XP.CONTAINER * nCont + Math.floor(XP.CONTAINER * (HOT_ZONE_XP_MULT - 1) * nHot);
  const nObj = i.exit === "mia" ? 0 : Math.min(XP.OBJECTIVE_MAX, cnt(i.objectives ?? 0));
  const objectives = XP.OBJECTIVE * nObj;
  const nNpc = cnt(i.marauders), nGuard = cnt(i.guards), nBoss = cnt(i.bosses), nPvp = cnt(i.rankedPvp);
  const npc = XP.NPC * nNpc;
  const guard = XP.GUARD * nGuard;
  const time = extract + haul;
  const act = containers + objectives + npc + guard;
  const raw = time + act;
  const room = Math.max(0, XP.DAILY_SOFT_CAP - cnt(i.grindToday));
  const timeIn = Math.min(time, room);
  const actIn = Math.min(act, room - timeIn);
  const grind =
    timeIn + actIn + Math.floor((time - timeIn) * XP.DAILY_TIME_OVER_MULT) + Math.floor((act - actIn) * XP.DAILY_OVER_MULT);
  const boss = XP.BOSS * nBoss;
  const pvp = XP.PVP * nPvp;
  const subtotal = grind + boss + pvp;
  const first = qualifies && i.firstExtractToday ? Math.min(XP.FIRST_EXTRACT_MAX, subtotal) : 0;
  const lines: XpLine[] = [];
  const push = (key: XpKey, qty: number, xp: number): void => {
    if (xp !== 0) lines.push({ key, qty, xp });
  };
  push("extract", minutes, extract);
  push("haul", haulCr, haul);
  push("containers", nCont, containers);
  push("objectives", nObj, objectives);
  push("npc", nNpc, npc);
  push("guard", nGuard, guard);
  push("daily_cap", 1, grind - raw);
  push("boss", nBoss, boss);
  push("pvp", nPvp, pvp);
  push("first_extract", 1, first);
  return { total: subtotal + first, grind, lines };
}

/** The XP lines a raid can grow while the player is on the map (the server counts them as they happen). */
export type RaidXpKey = "containers" | "objectives" | "npc" | "guard" | "boss" | "pvp";

/**
 * In-raid XP estimate of one counted action (EventsMsg.xp, SelfState.raidXp): the xpForExit term it
 * adds. `count` = this entry's count of that line after the action; a container past
 * XP.CONTAINER_MAX adds 0 (the per-entry cap). Extract / haul / first-extract, the daily soft cap,
 * the ranked-PvP checks the web makes and the MIA rule (no container XP) apply only at settlement,
 * so the outcome screen's settled XP is authoritative and can differ.
 */
export function raidXpGain(key: RaidXpKey, count: number, hot = false): number {
  switch (key) {
    case "containers":
      return count >= 1 && count <= XP.CONTAINER_MAX ? XP.CONTAINER + (hot ? Math.floor(XP.CONTAINER * (HOT_ZONE_XP_MULT - 1) + 1e-9) : 0) : 0;
    case "objectives":
      return count >= 1 && count <= XP.OBJECTIVE_MAX ? XP.OBJECTIVE : 0;
    case "npc":
      return XP.NPC;
    case "guard":
      return XP.GUARD;
    case "boss":
      return XP.BOSS;
    case "pvp":
      return XP.PVP;
  }
}

/** XP from level L to L+1. ~180 XP/raid: L5 ≈ 14 raids, L10 ≈ 50, L15 ≈ 105. */
export function xpToNext(level: number): number {
  return 250 + 150 * level;
}

export function levelForXp(xp: number): number {
  let l = 1, need = xpToNext(1), rest = xp;
  while (rest >= need) {
    rest -= need;
    l++;
    need = xpToNext(l);
  }
  return l;
}

/**
 * Level bar of `xp` total: level = levelForXp(xp), into = XP earned inside that level, need =
 * xpToNext(level) (into < need), total = xp.
 */
export function levelProgress(xp: number): { level: number; into: number; need: number; total: number } {
  const total = Number.isFinite(xp) ? Math.max(0, Math.floor(xp)) : 0;
  let level = 1, need = xpToNext(1), into = total;
  while (into >= need) {
    into -= need;
    level++;
    need = xpToNext(level);
  }
  return { level, into, need, total };
}

export const STASH_CAPACITY = [20, 35, 55, 80] as const;

// ---------------------------------------------------------------- level rewards (earn-only cosmetics)

/**
 * Level and task-mark rewards (docs/RETENTION.md §3, §5.1): titles, name colours and level-badge
 * frames. Earn-only: never sold for SOL or CR, never tradable, and they change nothing in a raid (no
 * power for money). A player equips one of each kind from those unlocked (users.title / name_color /
 * badge_frame, checked on the web by cosmeticUnlocked). Marks count completed daily tasks
 * (quests.ts): a counter, not a currency. The feature unlocks that already exist (market selling,
 * bound traders) are listed by the web next to these (apps/web lib/lobby/levels.ts).
 */
export type CosmeticKind = "title" | "color" | "frame" | "skin" | "badge" | "spray" | "banner";
/**
 * Kinds a player wears one of (users.title / name_color / badge_frame / skin / spray / kill_banner). A badge is never
 * worn: owning it shows it. A spray (a stamp next to the killer's name) and a banner (the strip behind it) are the
 * kill feed's CR cosmetics (HW §10.11): bought and worn from the lobby now; the raid's kill feed draws them with the
 * feed of WP-14 (KillMsg is protocol.ts, which a compatible release does not touch).
 */
export type WearableKind = Exclude<CosmeticKind, "badge">;
/** How a kill-feed banner is drawn behind the killer's name (CSS only, no art). */
export type BannerPattern = "hazard" | "chevron" | "split" | "glow";
/** How a badge frame is drawn around the level shield (CSS / SVG only, no art). */
export type FrameStyle = "rope" | "rivets" | "stitch" | "solid" | "double" | "glow";
export interface CosmeticDef {
  id: string;
  kind: CosmeticKind;
  name: string;
  /** Name colour, or the frame's colour. */
  hex?: string;
  style?: FrameStyle;
  /** The frame pulses (prefers-reduced-motion keeps it still). */
  animated?: boolean;
  /** A spray's image under apps/web/public (square, transparent; the kill feed draws it). */
  icon?: string;
  /** A banner's pattern (with `hex` and `hex2`). */
  pattern?: BannerPattern;
  /** A banner's second colour. */
  hex2?: string;
  /**
   * Granted, not reached: Alpha Pass tiers, the alpha top-10 trophy and the invite reward (pass.ts),
   * the iDos edition's donation titles ("donation": bought in the iDos crate shop that loot v2
   * removed; owned rows stay, no new grants) and the Seeker
   * Genesis Token frame (apps/web lib/seeker, "seeker": once per Seeker device) and the SPOILS store's
   * cosmetics (store.ts STORE_PRODUCTS, apps/web lib/store, "store": bought for SPOILS, a look only)
   * and the CR cosmetics (loot v2, HW §10.11, apps/web lib/market/trader.ts buyCrCosmetic, "cr": bought
   * for CR, only in categories the store does not sell) and the guild workshop's skins (WP-12, GS §4.6,
   * apps/web lib/guild/cosmetics.ts, "workshop": printed for a member from the base store + a SPOILS fee,
   * bound to that member).
   * Owned only through a pass_unlocks row (migration 011), which the alpha wipe never touches.
   */
  grant?: "pass" | "trophy" | "invite" | "donation" | "seeker" | "store" | "cr" | "workshop" | "season";
  /** grant "cr": the price in CR (within CR_FLOW.COSMETIC_CR). */
  cr?: number;
  /** grant "workshop": the workshop tier that prints it (guild-base.ts BASE.WORKSHOP: I at L4, II at L6). */
  workshop?: 1 | 2;
}

/** The Seeker perk's one-time cosmetic (grant "seeker"). */
export const SEEKER_FRAME = "f-seeker";
/**
 * The Seeker-exclusive character skin (grant "seeker", pass.ts SKIN_CODES 2): owned with the Seeker
 * frame claim (one per Seeker Genesis Token mint), or while the linked wallet holds any SKR (apps/web
 * lib/seeker). Drawn in the raid for everyone; a look only.
 */
export const SEEKER_SKIN = "s-seeker";

/** How many seasons have a places 4–10 title in the catalog (s1…s<N>); raise it before season N + 1 ends. */
export const SEASON_TITLE_COUNT = 12;

function seasonTitles(): CosmeticDef[] {
  return Array.from({ length: SEASON_TITLE_COUNT }, (_, k) => ({ id: `t-s${k + 1}-top10`, kind: "title" as const, name: `Season ${k + 1} Contender`, grant: "season" as const }));
}

const COSMETIC_LIST: readonly CosmeticDef[] = [
  { id: "t-scavenger", kind: "title", name: "Scavenger" },
  { id: "t-raider", kind: "title", name: "Raider" },
  { id: "t-runner", kind: "title", name: "Runner" },
  { id: "t-veteran", kind: "title", name: "Veteran" },
  { id: "t-pathfinder", kind: "title", name: "Pathfinder" },
  { id: "t-night-runner", kind: "title", name: "Night Runner" },
  { id: "t-legend", kind: "title", name: "Legend of the Outskirts" },
  { id: "t-ghost", kind: "title", name: "Ghost" },
  { id: "t-spoils-master", kind: "title", name: "Spoils Master" },
  { id: "t-fixer", kind: "title", name: "Fixer" },
  { id: "c-sand", kind: "color", name: "Sand", hex: "#e8d5a3" },
  { id: "c-lime", kind: "color", name: "Lime", hex: "#ccff00" },
  { id: "c-rust", kind: "color", name: "Rust", hex: "#e07a45" },
  { id: "c-sky", kind: "color", name: "Sky", hex: "#4cc9ff" },
  { id: "c-violet", kind: "color", name: "Violet", hex: "#b07bff" },
  { id: "c-gold", kind: "color", name: "Gold", hex: "#ffc93c" },
  { id: "c-ember", kind: "color", name: "Ember", hex: "#ff7a50" },
  { id: "c-contract", kind: "color", name: "Contract Blue", hex: "#6f9bff" },
  { id: "f-rope", kind: "frame", name: "Rope", hex: "#c8a26a", style: "rope" },
  { id: "f-riveted", kind: "frame", name: "Riveted", hex: "#9ca3af", style: "rivets" },
  { id: "f-stitched", kind: "frame", name: "Stitched", hex: "#f5f5f4", style: "stitch" },
  { id: "f-steel", kind: "frame", name: "Steel", hex: "#cbd5e1", style: "solid" },
  { id: "f-brass", kind: "frame", name: "Brass", hex: "#d4a537", style: "solid" },
  { id: "f-gilded", kind: "frame", name: "Gilded", hex: "#ffc93c", style: "double" },
  { id: "f-spoils", kind: "frame", name: "Spoils", hex: "#ccff00", style: "glow", animated: true },
  { id: "f-contract", kind: "frame", name: "Contract", hex: "#6f9bff", style: "double" },
  { id: "f-fixer", kind: "frame", name: "Fixer", hex: "#6f9bff", style: "glow", animated: true },
  // Alpha Pass (pass.ts PASS_TIERS): alpha-only, granted when a tier is claimed, permanent.
  { id: "t-alpha-raider", kind: "title", name: "Alpha Raider", grant: "pass" },
  { id: "t-field-tester", kind: "title", name: "Field Tester", grant: "pass" },
  { id: "f-founder", kind: "frame", name: "Founder", hex: "#5cf2c6", style: "double", grant: "pass" },
  { id: "t-bug-hunter", kind: "title", name: "Bug Hunter", grant: "pass" },
  { id: "c-alpha-mint", kind: "color", name: "Alpha Mint", hex: "#5cf2c6", grant: "pass" },
  { id: "t-signal-runner", kind: "title", name: "Signal Runner", grant: "pass" },
  { id: "f-alpha-signal", kind: "frame", name: "Alpha Signal", hex: "#5cf2c6", style: "glow", animated: true, grant: "pass" },
  { id: "s-alpha-veteran", kind: "skin", name: "Alpha Veteran", hex: "#5cf2c6", grant: "pass" },
  { id: "c-alpha-dawn", kind: "color", name: "Alpha Dawn", hex: "#ffb38a", grant: "pass" },
  { id: "b-founder", kind: "badge", name: "Founder", hex: "#5cf2c6", grant: "pass" },
  // Alpha trophy (pass.ts ALPHA_TROPHY) and the invite reward (PASS.INVITE_RAIDS).
  { id: "t-alpha-top10", kind: "title", name: "Alpha Top 10", grant: "trophy" },
  { id: "t-recruiter", kind: "title", name: "Recruiter", grant: "invite" },
  // Boss trophies (BOSS_FIGHT, bossTrophyId): granted at settlement to the killer and the party mates
  // who damaged the boss; permanent, one row each however many kills.
  { id: "t-foreman-slayer", kind: "title", name: "Foreman Slayer", grant: "trophy" },
  { id: "t-commander-slayer", kind: "title", name: "Commander Slayer", grant: "trophy" },
  { id: "t-warden-slayer", kind: "title", name: "Warden Slayer", grant: "trophy" },
  // The iDos edition's donation titles: a donation in its SPOILS crate shop left a thank-you title, once
  // per account. Loot v2 (WP-3) removed that shop; the titles stay with those who own them. A title
  // only: no power and nothing tradable, so "no power for money" above still holds.
  { id: "supporter", kind: "title", name: "Supporter", grant: "donation" },
  { id: "patron", kind: "title", name: "Patron", grant: "donation" },
  // Seeker perk (apps/web lib/seeker, GAME_DESIGN §18g): a wallet holding a Seeker Genesis Token claims
  // this frame once (one claim per SGT mint, so one per Seeker phone). A look only: no power, no currency.
  { id: SEEKER_FRAME, kind: "frame", name: "Seeker Genesis", hex: "#19fb9b", style: "glow", grant: "seeker" },
  // Seeker skin (SEEKER_SKIN): a Seeker Genesis Token claim or SKR in the linked wallet. A look only.
  { id: SEEKER_SKIN, kind: "skin", name: "Seeker", hex: "#19fb9b", grant: "seeker" },
  // SPOILS store (store.ts STORE_PRODUCTS; docs/SPOILS_ECONOMY_V2.md «Цифры»: a name colour is $1): bought
  // for SPOILS, owned through a pass_unlocks row (source 'store'). A look only: no power.
  { id: "c-store-crimson", kind: "color", name: "Crimson", hex: "#ff4d6d", grant: "store" },
  { id: "c-store-teal", kind: "color", name: "Teal", hex: "#2ee6c9", grant: "store" },
  { id: "c-store-orchid", kind: "color", name: "Orchid", hex: "#e879f9", grant: "store" },
  { id: "c-store-frost", kind: "color", name: "Frost", hex: "#a5f3fc", grant: "store" },
  // CR cosmetics (loot v2, HW §10.11): the CR sink in place of the bound gear for CR. Only categories the
  // store does not sell — titles, kill-feed sprays and kill-feed banners (the store sells name colours and
  // frames), so CR never buys what SPOILS buys. Draft list until Vlad's. Bought and worn from the lobby
  // (Traders); the raid's kill feed draws the spray and the banner with WP-14. Prices: CR_FLOW.COSMETIC_CR.
  { id: "t-cr-salvager", kind: "title", name: "Salvager", grant: "cr", cr: CR_FLOW.COSMETIC_CR[0] },
  { id: "t-cr-tinkerer", kind: "title", name: "Tinkerer", grant: "cr", cr: CR_FLOW.COSMETIC_CR[0] },
  { id: "t-cr-road-warden", kind: "title", name: "Road Warden", grant: "cr", cr: CR_FLOW.COSMETIC_CR[1] },
  { id: "t-cr-dealmaker", kind: "title", name: "Dealmaker", grant: "cr", cr: CR_FLOW.COSMETIC_CR[1] },
  { id: "sp-cr-skull", kind: "spray", name: "Skull Stencil", icon: "/sprites/sprays/sp-cr-skull.png", grant: "cr", cr: CR_FLOW.COSMETIC_CR[0] },
  { id: "sp-cr-crosshair", kind: "spray", name: "Bullseye", icon: "/sprites/sprays/sp-cr-crosshair.png", grant: "cr", cr: CR_FLOW.COSMETIC_CR[0] },
  { id: "sp-cr-crown", kind: "spray", name: "Loot King", icon: "/sprites/sprays/sp-cr-crown.png", grant: "cr", cr: CR_FLOW.COSMETIC_CR[1] },
  { id: "sp-cr-bolt", kind: "spray", name: "Live Wire", icon: "/sprites/sprays/sp-cr-bolt.png", grant: "cr", cr: CR_FLOW.COSMETIC_CR[1] },
  // Kill-feed banners (HW §10.11 "баннеры в ленте убийств"): the strip behind the killer's name. Draft, like the rest.
  { id: "bn-cr-hazard", kind: "banner", name: "Hazard Tape", hex: "#ffc93c", hex2: "#111111", pattern: "hazard", grant: "cr", cr: CR_FLOW.COSMETIC_CR[0] },
  { id: "bn-cr-rust", kind: "banner", name: "Rust Chevron", hex: "#e07a45", hex2: "#3b1d10", pattern: "chevron", grant: "cr", cr: CR_FLOW.COSMETIC_CR[0] },
  { id: "bn-cr-field", kind: "banner", name: "Field Split", hex: "#6b8f3e", hex2: "#d9c79a", pattern: "split", grant: "cr", cr: CR_FLOW.COSMETIC_CR[1] },
  { id: "bn-cr-afterglow", kind: "banner", name: "Afterglow", hex: "#ff4fd8", hex2: "#2b0f45", pattern: "glow", grant: "cr", cr: CR_FLOW.COSMETIC_CR[1] },
  // Guild workshop skins (WP-12, GS §4.6): printed for a member from the guild base store + a SPOILS fee, bound
  // to that member (pass_unlocks source 'workshop'). Drawn in the raid as a tint of the raider (pass.ts
  // SKIN_CODES, skinTint); a look only. Workshop I prints tier 1, Workshop II tiers 1 and 2.
  { id: "s-ws-rust", kind: "skin", name: "Rust Guard", hex: "#e07a45", grant: "workshop", workshop: 1 },
  { id: "s-ws-steel", kind: "skin", name: "Steel Guard", hex: "#9fb4c8", grant: "workshop", workshop: 1 },
  { id: "s-ws-gilded", kind: "skin", name: "Gilded Guard", hex: "#ffc93c", grant: "workshop", workshop: 2 },
  { id: "s-ws-night", kind: "skin", name: "Night Guard", hex: "#b07bff", grant: "workshop", workshop: 2 },
  // Season cosmetics (WP-16, GUILD_SEASON_RULES §7.3): places 4–10 of season N (after the NFT places) get its title
  // `t-s<N>-top10` («Season N Contender», Vlad's draft), granted at the payout to every recipient of the Z list
  // (pass_unlocks source 'season'; lib/season/payout.ts seasonCosmeticId). One per season id s1…s<SEASON_TITLE_COUNT>,
  // so a later season's approval never fails for a missing title. A look only.
  ...seasonTitles(),
];


/** The guild workshop's skins (grant "workshop"), in catalog order. */
export function workshopSkins(): CosmeticDef[] {
  return COSMETIC_LIST.filter((c) => c.grant === "workshop" && c.kind === "skin");
}

/** The CR cosmetics on sale (grant "cr"), in catalog order. */
export function crCosmetics(): CosmeticDef[] {
  return COSMETIC_LIST.filter((c) => c.grant === "cr" && typeof c.cr === "number");
}

/** Every cosmetic by id. */
export const COSMETICS: Readonly<Record<string, CosmeticDef>> = Object.fromEntries(COSMETIC_LIST.map((c) => [c.id, c]));

/** Cosmetics reached at a player level (RETENTION.md §3). Levels not listed give none. */
export const LEVEL_REWARDS: ReadonlyArray<{ level: number; ids: readonly string[] }> = [
  { level: 2, ids: ["t-scavenger"] },
  { level: 3, ids: ["f-rope"] },
  { level: 4, ids: ["c-sand"] },
  { level: 5, ids: ["t-raider", "c-lime"] },
  { level: 6, ids: ["f-riveted"] },
  { level: 7, ids: ["t-runner"] },
  { level: 8, ids: ["c-rust"] },
  { level: 9, ids: ["f-stitched"] },
  { level: 10, ids: ["t-veteran", "c-sky"] },
  { level: 12, ids: ["f-steel"] },
  { level: 14, ids: ["t-pathfinder"] },
  { level: 15, ids: ["c-violet", "f-brass"] },
  { level: 17, ids: ["t-night-runner"] },
  { level: 20, ids: ["t-legend", "c-gold", "f-gilded"] },
  { level: 25, ids: ["c-ember", "t-ghost"] },
  { level: 30, ids: ["f-spoils", "t-spoils-master"] },
];

/** Cosmetics reached at a number of task marks (completed daily tasks, RETENTION.md §5.1). */
export const MARK_REWARDS: ReadonlyArray<{ marks: number; ids: readonly string[] }> = [
  { marks: 10, ids: ["c-contract"] },
  { marks: 25, ids: ["f-contract"] },
  { marks: 50, ids: ["t-fixer"] },
  { marks: 100, ids: ["f-fixer"] },
];

/** The cosmetic `id`, or null (unknown ids, non-strings). */
export function cosmeticDef(id: unknown): CosmeticDef | null {
  return typeof id === "string" && Object.prototype.hasOwnProperty.call(COSMETICS, id) ? COSMETICS[id]! : null;
}

/**
 * Where `id` unlocks: at a level, at a number of marks, or by a grant (pass tier, trophy, invite:
 * `at` 0); null for an unknown id or one no table lists.
 */
export function cosmeticUnlock(id: string): { by: "level" | "marks" | "grant"; at: number } | null {
  if (cosmeticDef(id)?.grant) return { by: "grant", at: 0 };
  const l = LEVEL_REWARDS.find((r) => r.ids.includes(id));
  if (l) return { by: "level", at: l.level };
  const m = MARK_REWARDS.find((r) => r.ids.includes(id));
  return m ? { by: "marks", at: m.marks } : null;
}

/**
 * True when a player of `level` with `marks` task marks owns cosmetic `id`. Granted cosmetics are
 * owned only when `granted` (the player's pass_unlocks ids) holds them.
 */
export function cosmeticUnlocked(id: string, level: number, marks: number, granted: ReadonlySet<string> = EMPTY_SET): boolean {
  const u = cosmeticDef(id) ? cosmeticUnlock(id) : null;
  if (!u) return false;
  if (u.by === "grant") return granted.has(id);
  const have = u.by === "level" ? level : marks;
  return Number.isFinite(have) && have >= u.at;
}

const EMPTY_SET: ReadonlySet<string> = new Set<string>();

/** Ids a player of `level` with `marks` owns, in table order (levels, marks, then grants they hold). */
export function unlockedCosmetics(level: number, marks: number, granted: Iterable<string> = []): string[] {
  const g = new Set(granted);
  return [
    ...LEVEL_REWARDS.filter((r) => level >= r.level).flatMap((r) => r.ids),
    ...MARK_REWARDS.filter((r) => marks >= r.marks).flatMap((r) => r.ids),
    ...COSMETIC_LIST.filter((c) => c.grant && g.has(c.id)).map((c) => c.id),
  ];
}

/** Cosmetics reached exactly at `level` (empty for most levels). */
export function levelRewardIds(level: number): string[] {
  return [...(LEVEL_REWARDS.find((r) => r.level === Math.floor(level))?.ids ?? [])];
}

/** The first level above `level` with a cosmetic reward, or null past the table. */
export function nextLevelReward(level: number): { level: number; ids: string[] } | null {
  const r = LEVEL_REWARDS.find((x) => x.level > Math.floor(level));
  return r ? { level: r.level, ids: [...r.ids] } : null;
}

/** The first mark reward above `marks`, or null past the table. */
export function nextMarkReward(marks: number): { marks: number; ids: string[] } | null {
  const r = MARK_REWARDS.find((x) => x.marks > Math.floor(marks));
  return r ? { marks: r.marks, ids: [...r.ids] } : null;
}
