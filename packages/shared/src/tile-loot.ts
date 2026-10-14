/**
 * Rules book, loot and economy of the hex world (docs/HEX_WORLD.md §6.4, §10): reference values
 * (RV), the stake, container density per tile, the one tradable budget per tile cycle, mint tables,
 * CR flows and sinks, the M/D regulator. The lost pool is gone: every tradable unique comes out of
 * the tile-cycle budget, and the budget grows only from credited arrivals of players with a stake.
 *
 * RV is a yardstick in US cents at shop prices, not a sale price. The game server and the web use
 * the same stakeCentsOf / tileBudget / slotPrice (WP-3 wires them; alpha-loot.ts will re-export).
 */
import { EQUIP_KEYS, ITEM_FLAG, type ItemLike, type SlotStore } from "./inventory.js";
import { armorMaxPoints, itemDef } from "./item-defs.js";
import { WEAPONS, type Rarity, type WeaponId } from "./items.js";
import type { ContainerKind } from "./map/types.js";
import { WORLD } from "./constants.js";
import type { TileTier } from "./world-rules.js";

const MIN = 60_000;

// ---------------------------------------------------------------- §10.2 RV and the stake

export const RV = {
  /**
   * Common weapon RV, ¢: pistol 50; SMG and shotgun 150; assault rifle and revolver 250; sniper 400.
   * LMG and crossbow exist only from rare: 400 at rare (epic 800, legendary 1 600) — their common
   * base here is 200 so the rarity multiplier gives those numbers.
   */
  WEAPON: { pistol: 50, smg: 150, shotgun: 150, rifle: 250, revolver: 250, sniper: 400, lmg: 200, crossbow: 200 } as Readonly<Record<WeaponId, number>>,
  /** × base by rarity: common 1, rare 2, epic 4, legendary 8. */
  RARITY_MULT: [1, 2, 4, 8] as readonly number[],
  /** Armor L1 / L2 / L3. */
  ARMOR: { 1: 75, 2: 200, 3: 400 } as Readonly<Record<1 | 2 | 3, number>>,
  /** Backpack L1 / L2 / L3 / L4 (backpack_4 "Expedition pack": T4 only). */
  BACKPACK: { 1: 50, 2: 150, 3: 300, 4: 600 } as Readonly<Record<1 | 2 | 3 | 4, number>>,
  /** Average RV of a minted item by tile tier (MINT_TABLES; expectedMintRv checks it), ¢. */
  AVG_MINT: { 1: 121, 2: 227, 3: 451, 4: 665 } as Readonly<Record<TileTier, number>>,
} as const;

export const STAKE = {
  /** Typical kit of a tier, ¢. */
  FULL: { 1: 100, 2: 400, 3: 1_000, 4: 1_800 } as Readonly<Record<TileTier, number>>,
  /** Worn-out gear below this durability does not count. */
  MIN_DUR: 0.3,
  /** s threshold of a tradable find (mintClass) and of q (BUDGET). */
  TRADABLE_MIN: 0.5,
} as const;

/** RV of one unique in cents (0 for anything else: junk, ammo, meds, resources). */
export function rvCents(def: string, rarity: number): number {
  const d = itemDef(def);
  if (d?.cat === "weapon" && d.weapon) {
    // A broken rarity (NaN from a bad row) reads as the lowest one: one bad item must not turn the
    // whole stake (or a loot value) into NaN, which fails every ≥ check silently.
    const rr = Number.isFinite(rarity) ? Math.floor(rarity) : 0;
    const r = Math.max(WEAPONS[d.weapon].minRarity ?? 0, Math.max(0, Math.min(3, rr)));
    return RV.WEAPON[d.weapon] * RV.RARITY_MULT[r]!;
  }
  const armor = /^armor_([1-3])$/.exec(def);
  if (armor) return RV.ARMOR[Number(armor[1]) as 1 | 2 | 3];
  const bp = /^backpack_([1-4])$/.exec(def);
  if (bp) return RV.BACKPACK[Number(bp[1]) as 1 | 2 | 3 | 4];
  return 0;
}

/** One equipped item for the stake (weapons in weapon slots, armor, backpack). */
export interface StakeItem {
  def: string;
  rarity: number;
  /** Durability 0..100 %. */
  durPct: number;
  /** Bound (trader, Worn, repaired, ration…): never counts. */
  bound?: boolean;
  /** FREE kit: never counts. */
  free?: boolean;
}

/**
 * The stake (HW §10.2): Σ RV × durability% of the equipped, unbound, non-FREE gear with durability ≥
 * STAKE.MIN_DUR. Backpack contents do not count; guests and the free kit have 0. One function for
 * the tile budget, the T3/T4 gates, the active session, the PvP victim and trophy rules.
 */
export function stakeCentsOf(items: readonly StakeItem[]): number {
  let sum = 0;
  for (const it of items) {
    if (it.bound || it.free) continue;
    const pct = Math.max(0, Math.min(100, Number.isFinite(it.durPct) ? it.durPct : 0));
    if (pct < STAKE.MIN_DUR * 100) continue;
    sum += (rvCents(it.def, it.rarity) * pct) / 100;
  }
  return Math.floor(sum);
}

/**
 * Stake items of a runtime inventory (w1, w2, armor, bp). In a raid armor `dur` holds absorb points
 * (armorDurIsPoints: true converts them to %); DB snapshots hold % for everything.
 */
export function stakeItemsOf(
  store: SlotStore<ItemLike>,
  isBound: (item: ItemLike) => boolean,
  armorDurIsPoints: boolean,
): StakeItem[] {
  const out: StakeItem[] = [];
  for (const k of EQUIP_KEYS) {
    const it = store.get(k);
    if (!it) continue;
    const d = itemDef(it.def);
    let durPct = it.dur;
    if (d?.cat === "armor" && armorDurIsPoints) {
      const max = armorMaxPoints(d);
      durPct = max > 0 ? (it.dur / max) * 100 : 0;
    }
    out.push({ def: it.def, rarity: it.rarity, durPct, bound: isBound(it), free: (it.flags & ITEM_FLAG.FREE) !== 0 });
  }
  return out;
}

/** s = clamp(stake / STAKE.FULL[tier], 0, 1). */
export function stakeShare(stakeCents: number, tier: TileTier): number {
  const s = (Number.isFinite(stakeCents) ? Math.max(0, stakeCents) : 0) / STAKE.FULL[tier];
  return Math.min(1, s);
}

/** Class of a minted find, fixed at the first human pick-up (HW §10.8). */
export type MintClass = "tradable" | "worn";
export function mintClassFor(s: number): MintClass {
  return s >= STAKE.TRADABLE_MIN ? "tradable" : "worn";
}

// ---------------------------------------------------------------- §6.4 density

export const TILE_SPOTS = {
  /**
   * Containers t0..t4, total, loot spots and `safes` per tile; tolerance ±5 %. `safes` counts
   * containers of kind "safe" (map/spots.ts balanceSafes, crackSafes) — not the locked rooms, which
   * are GEN.LOCKED_ROOMS (HW §6.3, the locks.ts layer).
   */
  TIERS: {
    1: { containers: [40, 90, 20, 0, 0], total: 150, lootSpots: 220, safes: 0 },
    2: { containers: [35, 10, 85, 20, 0], total: 150, lootSpots: 200, safes: 0 },
    3: { containers: [30, 0, 30, 55, 10], total: 125, lootSpots: 160, safes: 2 },
    4: { containers: [25, 0, 0, 40, 30], total: 95, lootSpots: 130, safes: 4 },
  } as Readonly<Record<TileTier, { containers: readonly number[]; total: number; lootSpots: number; safes: number }>>,
  TOLERANCE: 0.05,
} as const;

// ---------------------------------------------------------------- §10.5 the tradable budget

export const BUDGET = {
  /** B = min(CAP, max(0, min(BASE, q − 1)) + Σ PER_ARRIVAL · s_i) · mint_mult, slots per tile cycle. */
  BASE: { 1: 1, 2: 2, 3: 2, 4: 2 } as Readonly<Record<TileTier, number>>,
  PER_ARRIVAL: { 1: 0.3, 2: 0.9, 3: 1.2, 4: 1.4 } as Readonly<Record<TileTier, number>>,
  CAP: { 1: 6, 2: 14, 3: 14, 4: 12 } as Readonly<Record<TileTier, number>>,
  /** Calibration norm: credited arrivals and average s per cycle (expected 3.7 / 10.6 / 10.6 / 9.8 slots). */
  NORM_ARRIVALS: { 1: 18, 2: 16, 3: 12, 4: 8 } as Readonly<Record<TileTier, number>>,
  NORM_S: { 1: 0.5, 2: 0.6, 3: 0.6, 4: 0.7 } as Readonly<Record<TileTier, number>>,
  /** Invariant (CI): PER_ARRIVAL · RV.AVG_MINT ≤ this × STAKE.FULL on every tier. */
  ARRIVAL_STAKE_SHARE_MAX: 0.55,
  /** An arrival is credited after this long on the tile (s = min of the two readings). */
  CREDIT_AFTER_MS: 3 * MIN,
  /** Placement starts this long after the credit. */
  PLACE_AFTER_MS: 2 * MIN,
  /** Placement keeps this far from living humans; retry every 10 s. */
  PLACE_CLEAR_PX: 1_500,
  RETRY_MS: 10_000,
  /**
   * A placed mint whose container nobody opened for this long moves to another target by the same
   * rule (unseen: contents show only on open), unless a living human is within PLACE_CLEAR_PX of it.
   */
  REPLACE_AFTER_MS: 5 * MIN,
  /** Accruals × clamp((wipeAt − 3 min − t) / 12 min, 0, 1). */
  TAPER: { BEFORE_WIPE_MS: 3 * MIN, SPAN_MS: 12 * MIN },
  /**
   * Placement weight by container kind × (tier + 1)² × 4 in a locked room × 2 near a boss; loot spots T2+ 0.5.
   * A locked room's containers are targets only once its gate is open (a still-locked room pays its
   * key through the stash, §10.7).
   */
  TARGET_WEIGHT: { weapon_box: 3, safe: 3, toolbox: 1.5, crate: 1, pc: 1, med_case: 0.5, fridge: 0.25, stash: 0.25 } as Readonly<Record<ContainerKind, number>>,
  TARGET_LOCKED_MULT: 4,
  TARGET_BOSS_MULT: 2,
  /** "Near a boss" for TARGET_BOSS_MULT: a container within this distance of the living boss's spot. */
  TARGET_BOSS_PX: 1_600,
  TARGET_LOOT_SPOT: 0.5,
  /**
   * Locked-room stashes that hold a reserve at once in one budget room (HW §10.5 "тайник запертой комнаты"; WP-3
   * default): a hex tile has one locked room; the Steppe room holds ten, and ten reserves of keys nobody uses would
   * starve the placement. The next key in play reserves when the first stash is made or its key leaves.
   */
  STASH_RESERVES_PER_ROOM: 1,
  /** Emergency limit of minted items per room (log mint_overflow, stop). */
  HARD_CAP_PER_ROOM: 30,
  /** Legendaries per server per UTC day (only with a legendaryToken from the web), ≤ 1 per T4 room per cycle. */
  LEGENDARY_PER_SERVER_DAY: 12,
  LEGENDARY_PER_T4_ROOM: 1,
  /** Tradable minted finds per player per UTC day; past it they come bound (Vlad). */
  DAILY_TRADABLE_SOFT_CAP: 40,
  /** Floor guns are gone: everything tradable is in the budget. */
  FLOOR_GUN_CHANCE: 0,
} as const;

/** Taper of an accrual at `atMs` for a tile cycle wiping at `wipeAtMs`. */
export function budgetTaper(atMs: number, wipeAtMs: number): number {
  const t = BUDGET.TAPER;
  return Math.max(0, Math.min(1, (wipeAtMs - t.BEFORE_WIPE_MS - atMs) / t.SPAN_MS));
}

export interface BudgetArrival {
  /** min(stake at arrival, stake after CREDIT_AFTER_MS), ¢. */
  stakeCents: number;
  /** When the arrival was credited (for the taper); absent = no taper. */
  atMs?: number;
}

/**
 * The Steppe before the hexes (HEX_WORLD_PLAN WP-3, compatible release L1): one shard-cycle is one
 * budget room with its own BASE / PER_ARRIVAL / CAP and the stake measured against STAKE.FULL[TIER].
 * TIER is also the room's slot-price tier (slotPrice), the found_tier of its finds, the airdrop mix
 * and the tier of the regulator's mint_mult. Mint tables follow the container's zone tier.
 * Invariant (CI, like the tiles): PER_ARRIVAL · RV.AVG_MINT[TIER] ≤ ARRIVAL_STAKE_SHARE_MAX · STAKE.FULL[TIER].
 */
export const STEPPE_BUDGET = { TIER: 2, BASE: 4, PER_ARRIVAL: 0.6, CAP: 24 } as const;

/** BASE / PER_ARRIVAL / CAP of one budget room and the tier its stake is measured against. */
export interface BudgetParams {
  tier: TileTier;
  base: number;
  perArrival: number;
  cap: number;
}

/** Budget parameters of a hex tile of `tier` (BUDGET). */
export function tileBudgetParams(tier: TileTier): BudgetParams {
  return { tier, base: BUDGET.BASE[tier], perArrival: BUDGET.PER_ARRIVAL[tier], cap: BUDGET.CAP[tier] };
}

/** Budget parameters of a Steppe shard-cycle (STEPPE_BUDGET). */
export function steppeBudgetParams(): BudgetParams {
  const s = STEPPE_BUDGET;
  return { tier: s.TIER, base: s.BASE, perArrival: s.PER_ARRIVAL, cap: s.CAP };
}

/**
 * B = min(CAP, max(0, min(BASE, q − 1)) + Σ PER_ARRIVAL · s_i · taper_i) · mint_mult, in slots, for any
 * budget room (a hex tile or a Steppe shard-cycle). `arrivals` are CREDITED arrivals only; q counts
 * those with s ≥ STAKE.TRADABLE_MIN, so a solo player or stakeless players get no BASE.
 */
export function budgetSlots(p: BudgetParams, arrivals: readonly BudgetArrival[], mintMult?: number, wipeAtMs?: number): number {
  let q = 0;
  let acc = 0;
  for (const a of arrivals) {
    const s = stakeShare(a.stakeCents, p.tier);
    if (s >= STAKE.TRADABLE_MIN) q++;
    const taper = a.atMs !== undefined && wipeAtMs !== undefined ? budgetTaper(a.atMs, wipeAtMs) : 1;
    acc += p.perArrival * s * taper;
  }
  const base = Math.max(0, Math.min(p.base, q - 1));
  const mult = mintMult !== undefined && Number.isFinite(mintMult) ? Math.max(0, mintMult) : 1;
  return Math.min(p.cap, base + acc) * mult;
}

/**
 * Tradable budget of a tile cycle in slots (HW §10.5). `arrivals` are CREDITED arrivals only (first
 * credit of a session on this tier). BASE works only with q ≥ 2 (q — arrivals with s ≥
 * STAKE.TRADABLE_MIN) and never above q − 1: a solo player or stakeless players get no BASE.
 */
export function tileBudget(i: { tier: TileTier; arrivals: readonly BudgetArrival[]; mintMult?: number; wipeAtMs?: number }): number {
  return budgetSlots(tileBudgetParams(i.tier), i.arrivals, i.mintMult, i.wipeAtMs);
}

/** Price of an item in budget slots: ceil(RV / RV.AVG_MINT[tier]), at least 1. */
export function slotPrice(rvCentsOfItem: number, tier: TileTier): number {
  return Math.max(1, Math.ceil(Math.max(0, rvCentsOfItem) / RV.AVG_MINT[tier]));
}

/**
 * Regulator class (HW §10.15) of a tradable item that has no found_tier (shop, seed, pre-v2 rows):
 * the tier whose RV.AVG_MINT is nearest to the item's RV (a tie goes to the lower tier). Items the
 * game minted use their found_tier instead.
 */
export function rvTierClass(rvCentsOfItem: number): TileTier {
  const rv = Number.isFinite(rvCentsOfItem) ? Math.max(0, rvCentsOfItem) : 0;
  let best: TileTier = 1;
  for (const t of [1, 2, 3, 4] as const) if (Math.abs(RV.AVG_MINT[t] - rv) < Math.abs(RV.AVG_MINT[best] - rv)) best = t;
  return best;
}

// ---------------------------------------------------------------- §10.6 mint tables

export interface WeightedWeapon {
  weapon: WeaponId;
  weight: number;
}
export interface WeightedRarity {
  rarity: Rarity;
  weight: number;
}
export interface WeightedGear {
  def: string;
  weight: number;
}

/** Gear mix of a level mix with the armor share (armor_L / backpack_L). */
function gearMix(levels: ReadonlyArray<readonly [1 | 2 | 3, number]>, armorShare: number): WeightedGear[] {
  const out: WeightedGear[] = [];
  for (const [l, w] of levels) {
    out.push({ def: `armor_${l}`, weight: w * armorShare });
    out.push({ def: `backpack_${l}`, weight: w * (1 - armorShare) });
  }
  return out;
}
const W = (weapon: WeaponId, weight: number): WeightedWeapon => ({ weapon, weight });
const R = (rarity: Rarity, weight: number): WeightedRarity => ({ rarity, weight });

export const MINT_TABLES = {
  /** T1 weapon types (common light guns) and T2+ (the whole arsenal); = ALPHA_LOOT until WP-3 re-exports these. */
  WEAPON_TYPES_LOW: [W("pistol", 30), W("smg", 25), W("shotgun", 25), W("rifle", 20)] as readonly WeightedWeapon[],
  WEAPON_TYPES: [
    W("rifle", 24), W("smg", 18), W("shotgun", 18), W("pistol", 8), W("revolver", 10), W("sniper", 10), W("crossbow", 6), W("lmg", 6),
  ] as readonly WeightedWeapon[],
  /** Armor share of a gear draw where the table gives levels only. */
  GEAR_ARMOR_SHARE: 0.6,
  /**
   * By tile tier: weapon share of a mint, weapon rarity mix (a type below its minRarity rises to it;
   * legendary only with a token, else epic), gear mix, durability range %.
   */
  TIERS: {
    1: { weaponShare: 0.75, lowTypes: true, rarity: [R(0, 100)], gear: [{ def: "armor_1", weight: 60 }, { def: "backpack_1", weight: 40 }], dur: [50, 90] },
    2: { weaponShare: 0.7, lowTypes: false, rarity: [R(0, 75), R(1, 25)], gear: gearMix([[1, 60], [2, 40]], 0.6), dur: [60, 95] },
    3: { weaponShare: 0.65, lowTypes: false, rarity: [R(1, 65), R(2, 35)], gear: gearMix([[2, 60], [3, 40]], 0.6), dur: [70, 100] },
    4: {
      weaponShare: 0.65, lowTypes: false, rarity: [R(1, 35), R(2, 50), R(3, 15)],
      gear: [{ def: "armor_3", weight: 55 }, { def: "backpack_3", weight: 30 }, { def: "backpack_4", weight: 15 }], dur: [80, 100],
    },
  } as Readonly<Record<TileTier, { weaponShare: number; lowTypes: boolean; rarity: readonly WeightedRarity[]; gear: readonly WeightedGear[]; dur: readonly [number, number] }>>,
} as const;

/** Expected RV of a mint on a tier from MINT_TABLES (the source of RV.AVG_MINT; a test keeps them equal). */
export function expectedMintRv(tier: TileTier): number {
  const t = MINT_TABLES.TIERS[tier];
  const types = t.lowTypes ? MINT_TABLES.WEAPON_TYPES_LOW : MINT_TABLES.WEAPON_TYPES;
  const tw = types.reduce((s, x) => s + x.weight, 0);
  const rw = t.rarity.reduce((s, x) => s + x.weight, 0);
  let weapon = 0;
  for (const ty of types) for (const r of t.rarity) weapon += (ty.weight / tw) * (r.weight / rw) * rvCents(ty.weapon, r.rarity);
  const gw = t.gear.reduce((s, x) => s + x.weight, 0);
  const gear = t.gear.reduce((s, g) => s + (g.weight / gw) * rvCents(g.def, 0), 0);
  return t.weaponShare * weapon + (1 - t.weaponShare) * gear;
}

// ---------------------------------------------------------------- §10.7 airdrops, stashes, boss bags

export const LOOT_SOURCES = {
  /** Airdrops per tile: T1 none; T2 one with p 0.5; T3 one; T4 one or two; weapon rarity and armor (inside the budget). */
  AIRDROPS: {
    1: null,
    2: { chance: 0.5, count: [1, 1], weapon: [R(1, 80), R(2, 20)], armor: [{ def: "armor_2", weight: 100 }] },
    3: { chance: 1, count: [1, 1], weapon: [R(1, 40), R(2, 60)], armor: [{ def: "armor_2", weight: 50 }, { def: "armor_3", weight: 50 }] },
    4: { chance: 1, count: [1, 2], weapon: [R(2, 70), R(3, 30)], armor: [{ def: "armor_3", weight: 100 }] },
  },
  /** Fixed consumable rolls of a supply drop (outside the budget). */
  AIRDROP_SUPPLY_ROLLS: 4,
  /**
   * Locked-room stash (Vlad 13.10 "the room pays for the key"): a rare+ weapon and gear one level up,
   * plus 2 rolls of junk and consumables outside the budget. T3 rare 30 / epic 70, no legendary
   * (Vlad); T2 and T4 by the same-tier boss bag mix (WP-2 default, HW §10.7).
   */
  STASH: {
    2: { weapon: [R(1, 80), R(2, 20)], gearLevelUp: 1, extraRolls: 2 },
    3: { weapon: [R(1, 30), R(2, 70)], gearLevelUp: 1, extraRolls: 2 },
    4: { weapon: [R(2, 60), R(3, 40)], gearLevelUp: 1, extraRolls: 2 },
  },
  /** Boss bags (boss junk unchanged): Warden T2, Foreman T3, Commander T4. */
  BOSS_BAGS: {
    warden: { tier: 2, weapon: [R(1, 80), R(2, 20)], gear: [{ def: "armor_2", weight: 100 }] },
    foreman: { tier: 3, weapon: [R(1, 30), R(2, 70)], gear: gearMix([[3, 100]], 0.6) },
    commander: { tier: 4, weapon: [R(2, 60), R(3, 40)], gear: [{ def: "armor_3", weight: 50 }, { def: "backpack_4", weight: 50 }] },
  },
  /** Keys key_t2..t4 (ref = <tileKey>@<tileCycle>#<lockId>): open only their own locked room, on the tile and in the cycle where found; junk. */
  KEY_DEFS: { 2: "key_t2", 3: "key_t3", 4: "key_t4" },
  /** Field finds outside the budget: bound Worn (35–65 %), never repaired. */
  FIELD_FINDS: {
    WEAPON_CHANCE: { 1: 0.06, 2: 0.06, 3: 0.04, 4: 0 } as Readonly<Record<TileTier, number>>,
    /** T3 field weapons are rare. */
    WEAPON_RARITY: { 1: 0, 2: 0, 3: 1, 4: 0 } as Readonly<Record<TileTier, Rarity>>,
    GEAR_L1_CHANCE: { 1: 0.04, 2: 0.03, 3: 0, 4: 0 } as Readonly<Record<TileTier, number>>,
    DUR: [35, 65],
    LABEL: "Worn · can't be sold",
  },
  /** Only on T4: legendary weapons (with a token), backpack_4 (20 slots), "cold wallet" junk (2 800 CR) from Commander and T4 safes. */
  T4_ONLY: { BACKPACK_4_SLOTS: 20, COLD_WALLET_CR: 2_800 },
} as const;

// ---------------------------------------------------------------- §10.4, §10.10–§10.11 CR

export const CR_FLOW = {
  /** Container rolls by container tier. */
  CONTAINER_ROLLS: [1, 2, 2, 2, 2],
  /** EV of a container by its tier: junk CR / consumables CR-eq. */
  CONTAINER_EV: [[11, 1], [34, 9], [58, 5], [171, 7], [218, 7]],
  /** Second junk roll of T1/T2 containers until 1 200 CR (T1 tile) / 2 000 CR (T2 tile) per cycle; then one roll (17 / 27 CR). */
  JUNK_BONUS_CR: { 1: 1_200, 2: 2_000 },
  JUNK_SINGLE_ROLL_CR: { 1: 17, 2: 27 },
  /** Junk of a full clear of the tile, CR. */
  FULL_CLEAR_JUNK_CR: { 1: 3_700, 2: 8_300, 3: 13_650, 4: 13_650 } as Readonly<Record<TileTier, number>>,
  /** Event junk CR per tile cycle by tier (drops, hot zones, late refill). Resource events spend none. */
  EVENT_JUNK_CR: { 1: 600, 2: 800, 3: 1_000, 4: 1_200 } as Readonly<Record<TileTier, number>>,
  /** Late refill: from minute 15, containers T0–T2, ≤ 50 containers and ≤ 250 CR per tile cycle. */
  LATE_REFILL: { FROM_MS: 15 * MIN, MAX_TIER: 2, MAX_CONTAINERS: 50, MAX_CR: 250 },
  /** Daily regulator band of the veterans' median balance, and the floor of the autosell multiplier. */
  AUTOSELL: { BAL_LO: 800, BAL_HI: 2_500, MIN: 0.25 },
  // The base ration (≤ 150 CR-eq a day) is BASE.RATION.CR_EQ_MAX (guild-base.ts, GUILD_SEASON_RULES §4.4).
  /**
   * Evac flare (the only paid T2 extract): bound; trader price 800 CR + 400 CR for each further buy
   * by the same player the same UTC day; 1.5 % in T3/T4 containers (bound to the finder).
   */
  FLARE: { DEF: "evac_flare", BASE_CR: 800, STEP_CR: 400, FIND_CHANCE: 0.015, FIND_TIERS: [3, 4] },
  /** CR cosmetics only in categories the shop does not sell: titles, sprays, kill-feed banners (Vlad: list). */
  COSMETIC_CR: [2_500, 5_000],
} as const;

/** Trader price of the next evac flare after `boughtToday` buys this UTC day. */
export function flarePriceCr(boughtToday: number): number {
  return CR_FLOW.FLARE.BASE_CR + CR_FLOW.FLARE.STEP_CR * Math.max(0, Math.floor(boughtToday));
}

// ---------------------------------------------------------------- §10.12 item sinks

export type DestroyReason = "break" | "mia" | "expire" | "armor_zero" | "wear_zero";
export const ITEM_SINKS = {
  /** Corpse and ground items vanish after these. */
  CORPSE_EXPIRE_MS: WORLD.CORPSE_EXPIRE_MS,
  GROUND_EXPIRE_MS: WORLD.GROUND_EXPIRE_MS,
  /** −3 % weapon durability per raid in which it fired; 0 % destroys it. */
  WEAPON_WEAR_PER_RAID: 0.03,
  /** Repair CR per durability point: weapon by rarity, armor and backpack by level (index 0 unused). */
  REPAIR_CR_PER_POINT: { weapon: [4, 8, 14, 24], armor: [0, 1.5, 2.5, 4], backpack: [0, 1, 2, 3] },
  /** Max durability drops by 25 % of what a repair restores. A repaired tradable item becomes bound; Worn is never repaired. */
  REPAIR_MAX_DECAY: 0.25,
  REPAIR_BINDS_LABEL: "Repairing makes this item yours only",
  /** Listing needs durability ≥ 30 %; market fee 5 %. */
  LIST_MIN_DUR: 0.3,
  MARKET_FEE: 0.05,
  DESTROY_REASONS: ["break", "mia", "expire", "armor_zero", "wear_zero"] as readonly DestroyReason[],
} as const;

/** A repair at the trader (HW §10.12): what it restores, what it costs, the new ceiling. */
export interface RepairQuote {
  /** Durability points (of 100) restored: back up to the current maximum. */
  restored: number;
  /** CR: restored × ITEM_SINKS.REPAIR_CR_PER_POINT by kind and rarity / level, rounded up. */
  cr: number;
  /** The maximum after the repair: max − REPAIR_MAX_DECAY × restored (the item comes back at it). */
  maxAfter: number;
}

/**
 * Repair quote of a unique at `durPct` of `maxPct` (DB percentages): weapons by rarity, armor and
 * backpacks by level (backpack_4 at the level-3 price). Null for what cannot be repaired (no unique
 * def, nothing to restore). The caller enforces "Worn is never repaired" and binds a tradable item.
 */
export function repairQuote(def: string, rarity: number, durPct: number, maxPct: number): RepairQuote | null {
  const d = itemDef(def);
  if (!d?.unique) return null;
  const max = Math.max(0, Math.min(100, Number.isFinite(maxPct) ? maxPct : 100));
  const dur = Math.max(0, Math.min(max, Number.isFinite(durPct) ? durPct : 0));
  const restored = Math.round((max - dur) * 100) / 100;
  if (!(restored > 0)) return null;
  const p = ITEM_SINKS.REPAIR_CR_PER_POINT;
  const per =
    d.cat === "weapon"
      ? p.weapon[Math.max(0, Math.min(3, Math.floor(rarity)))]!
      : d.cat === "armor"
        ? p.armor[Math.max(1, Math.min(3, d.armorLevel ?? 1))]!
        : p.backpack[Math.max(1, Math.min(3, d.bpLevel ?? 1))]!;
  const maxAfter = Math.round((max - ITEM_SINKS.REPAIR_MAX_DECAY * restored) * 100) / 100;
  return { restored, cr: Math.ceil(restored * per), maxAfter };
}

// ---------------------------------------------------------------- §10.15 the M/D regulator

export const REGULATOR = {
  /** M_t / D_t over 7 days, recomputed daily in economy-daily. */
  WINDOW_DAYS: 7,
  /** Target band of M/D. */
  TARGET: [0.8, 0.95],
  /** Above the band × 0.95, below × 1.05; fewer than 50 destroyed items in the window — no move. */
  STEP_DOWN: 0.95,
  STEP_UP: 1.05,
  MIN_DESTROYED: 50,
  RANGE: [0.5, 1.2],
} as const;

/** Next mint_mult of a tier from the window's minted-and-extracted RV, destroyed RV and destroyed count. */
export function regulatorStep(mult: number, mintedRv: number, destroyedRv: number, destroyedCount: number): number {
  const [lo, hi] = REGULATOR.RANGE;
  const cur = Math.max(lo, Math.min(hi, Number.isFinite(mult) ? mult : 1));
  if (!(destroyedCount >= REGULATOR.MIN_DESTROYED) || !(destroyedRv > 0)) return cur;
  const md = mintedRv / destroyedRv;
  const next = md > REGULATOR.TARGET[1] ? cur * REGULATOR.STEP_DOWN : md < REGULATOR.TARGET[0] ? cur * REGULATOR.STEP_UP : cur;
  return Math.round(Math.max(lo, Math.min(hi, next)) * 1e4) / 1e4;
}

// ---------------------------------------------------------------- §10.13–§10.14 targets for econ-sim

export const INCOME_TARGETS = {
  /** Player-hours per tile per cycle, and the share of containers opened. */
  NORM_PLAYER_HOURS: { 1: 12, 2: 8, 3: 6, 4: 4 } as Readonly<Record<TileTier, number>>,
  OPENED_SHARE: 0.85,
  /** Simulation tolerance. */
  TOLERANCE: 0.25,
  /** Per player-hour by tier: found junk CR, tradable finds (pcs, RV $), Worn field finds, extract chance solo/squad … */
  PER_HOUR: {
    1: { junkCr: 350, tradable: 0.31, tradableUsd: 0.37, worn: 0.75, extract: [0.7, 0.8], junkOut: [245, 280], tradableOutUsd: [0.26, 0.3], crSpent: 150, kitUsd: [0, 1.75], kitLossUsd: 0.4 },
    2: { junkCr: 1_150, tradable: 1.33, tradableUsd: 3.0, worn: 0.6, extract: [0.5, 0.65], junkOut: [575, 750], tradableOutUsd: [1.5, 1.95], crSpent: 500, kitUsd: [5, 5], kitLossUsd: 1.6 },
    3: { junkCr: 2_700, tradable: 1.77, tradableUsd: 8.0, worn: 0.3, extract: [0.3, 0.5], junkOut: [810, 1_350], tradableOutUsd: [2.4, 4.0], crSpent: 1_000, kitUsd: [15, 15], kitLossUsd: 4.5 },
    4: { junkCr: 4_650, tradable: 2.45, tradableUsd: 16.3, worn: 0, extract: [0.15, 0.4], junkOut: [700, 1_860], tradableOutUsd: [2.45, 6.5], crSpent: 1_400, kitUsd: [25, 25], kitLossUsd: 7.2 },
  },
  /** Corridors: T1 extracted CR / spent ≥ 1.5; reward/risk T2 squad 1.0–1.3 (solo ≥ 0.7), T3 squad 0.9–1.2 (solo ≤ 0.7), T4 squad 0.9–1.3 (solo ≤ 0.5). */
  T1_CR_RATIO_MIN: 1.5,
  REWARD_RISK: { 2: { squad: [1.0, 1.3], soloMin: 0.7 }, 3: { squad: [0.9, 1.2], soloMax: 0.7 }, 4: { squad: [0.9, 1.3], soloMax: 0.5 } },
} as const;

export const SHOP_GUARD = {
  /** Farm net wage (extracted − lost, median player) ≤ $1.5/h on any tier; farming a kit takes T2 ≥ 3 h, T3 ≥ 6 h. */
  NET_WAGE_MAX_CENTS_H: 150,
  KIT_FARM_MIN_HOURS: { 2: 3, 3: 6 },
  /**
   * Intent price guard (shop, pass, guild): price = min(spot, TWAP 30 min, TWAP 6 h); no new intents
   * when |spot / TWAP30 − 1| > 15 % or < 20 samples in 30 min; intents live 5 min; a sample a minute.
   * JUMP_HOUR_MS: the "price-jump hours" of the open-intent cap — the hour after any sample that sat more
   * than JUMP_MAX off its own TWAP30. The cap itself is a sum of money (Vlad's): economy param
   * intent_jump_cap_cents, 0 = no cap (the web's PARAM.INTENT_JUMP_CAP_CENTS).
   */
  INTENT: { TWAP_SHORT_MS: 30 * MIN, TWAP_LONG_MS: 6 * 60 * MIN, JUMP_MAX: 0.15, MIN_SAMPLES: 20, TTL_MS: 5 * MIN, SAMPLE_EVERY_MS: MIN, JUMP_HOUR_MS: 60 * MIN },
  INTENT_PAUSED_LABEL: "Token price is moving — try again in a few minutes",
  /** lock_raids −1 per session at the final exit: legs ≥ 8 min in total and ≥ 3 min on a T2+ tile. */
  LOCK_RAIDS: { MIN_ONMAP_MS: 8 * MIN, MIN_DEEP_MS: 3 * MIN },
} as const;
