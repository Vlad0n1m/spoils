/**
 * LOOT v2 rolls (docs/HEX_WORLD.md §10.5–§10.9; HEX_WORLD_PLAN WP-3). The ALPHA LOOT layer is gone: no
 * unique is minted from nothing any more. What the game creates is rolled here from the rules book
 * tables (tile-loot.ts MINT_TABLES, LOOT_SOURCES) and paid for by the room's tradable budget
 * (tile-loot.ts budgetSlots / slotPrice; the game server's sim/mint.ts keeps the account):
 * - budget mints placed into untouched containers (rollMint by the container's zone tier);
 * - airdrop uniques, locked-room stashes and boss bags, reserved from the same budget
 *   (rollAirdropUniques, rollStashUniques, rollBossBag; too dear → fitSlots steps the rarity down);
 * - field finds outside the budget: bound "Worn" items (rollFieldFinds), never tradable.
 * The module keeps its old file name so the server and web imports of the loot rolls stay in one place.
 *
 * Everything is pure and deterministic in its rng; each roll makes a fixed number of draws, so one
 * outcome never shifts the next. Legendary weapons exist only with the room's legendary token
 * (BUDGET.LEGENDARY_PER_SERVER_DAY): without it a legendary draw comes out epic.
 */

import { itemDef } from "./item-defs.js";
import { WEAPONS, type Rarity, type WeaponId } from "./items.js";
import type { BossKind } from "./map/types.js";
import { mulberry32, pickWeighted, type Rng } from "./rng.js";
import { LOOT_SOURCES, MINT_TABLES, rvCents, slotPrice, type WeightedGear, type WeightedRarity, type WeightedWeapon } from "./tile-loot.js";
import type { TileTier } from "./world-rules.js";

/** One unique the game creates (the server gives it a uid). `dur` in % (absent = full). */
export interface LootUnique {
  def: string;
  rarity: Rarity;
  dur?: number;
}

export const LOOT_V2 = {
  /** The web caps the finds of one exit report at this many uids (bug guard: the report is signed). */
  MAX_PER_EXIT: 32,
  /** rng salts of the field-find stream (per container) and of the mint stream (per room). */
  FIELD_SALT: 0xf1e1_d0f5,
  MINT_SALT: 0x5e1f_a11d,
  /**
   * Defs that need a newer client than the live iDos shell (HW §15): the shell build that first shows each one, and
   * what a room mints instead until its clients run that build (liveUnique; the game server's LOOT_SHELL_BUILD).
   * backpack_4 "Expedition pack" (20 slots) comes with shell build #1: before it a T4 mint of it is a backpack_3.
   */
  SHELL_BUILD_OF: { backpack_4: 1 } as Readonly<Record<string, number>>,
  LIVE_FALLBACK: { backpack_4: "backpack_3" } as Readonly<Record<string, string>>,
} as const;

/**
 * `u` as a room whose clients run shell build `shellBuild` may create it: a def that needs a newer build becomes
 * its LIVE_FALLBACK (same rarity rule: gear rarity = level − 1, durability kept). Draws are made before this, so
 * the rng streams never depend on the build.
 */
export function liveUnique(u: LootUnique, shellBuild: number): LootUnique {
  const need = LOOT_V2.SHELL_BUILD_OF[u.def];
  if (need === undefined || shellBuild >= need) return u;
  const f = LOOT_V2.LIVE_FALLBACK[u.def];
  return f && itemDef(f) ? { ...u, def: f, rarity: gearRarity(f) } : u;
}

/** The mint table tier of a container in a zone of `tier` (Steppe zones 0..4; the wilds roll as T1). */
export function mintTableTier(tier: number): TileTier {
  const t = Number.isFinite(tier) ? Math.floor(tier) : 1;
  return Math.max(1, Math.min(4, t)) as TileTier;
}

/** `def` if the game has it, else its live fallback (LOOT_V2.LIVE_FALLBACK), else null. */
export function liveDef(def: string): string | null {
  if (itemDef(def)) return def;
  const f = LOOT_V2.LIVE_FALLBACK[def];
  return f && itemDef(f) ? f : null;
}

/** Rarity of armor / a backpack: its def's (level − 1). */
function gearRarity(def: string): Rarity {
  return (itemDef(def)?.rarity ?? 0) as Rarity;
}

/** Two draws: type, then rarity (a type below its minRarity rises to it; legendary without the token is epic). */
function rollWeapon(rng: Rng, types: readonly WeightedWeapon[], rarities: readonly WeightedRarity[], legendary: boolean): LootUnique {
  const w = pickWeighted(rng, types).weapon;
  let r = pickWeighted(rng, rarities).rarity;
  if (r >= 3 && !legendary) r = 2;
  return { def: w, rarity: Math.max(WEAPONS[w].minRarity ?? 0, r) as Rarity };
}

/** One draw over a gear mix (live defs only). */
function rollGear(rng: Rng, gear: readonly WeightedGear[]): LootUnique {
  const def = liveDef(pickWeighted(rng, gear).def) ?? "backpack_1";
  return { def, rarity: gearRarity(def) };
}

/** One draw: a durability % in [lo, hi]. */
function rollDur(rng: Rng, range: readonly [number, number] | readonly number[]): number {
  const lo = range[0] ?? 100;
  const hi = range[1] ?? lo;
  return Math.min(100, lo + Math.floor(rng() * (hi - lo + 1)));
}

/**
 * One budget mint of mint table `tier` (MINT_TABLES): weapon or gear by the weapon share, the weapon's
 * type and rarity, the gear piece, the durability — always five draws.
 */
export function rollMint(rng: Rng, tier: TileTier, legendary = false): LootUnique {
  const t = MINT_TABLES.TIERS[tier];
  const weapon = rng() < t.weaponShare;
  const w = rollWeapon(rng, t.lowTypes ? MINT_TABLES.WEAPON_TYPES_LOW : MINT_TABLES.WEAPON_TYPES, t.rarity, legendary);
  const g = rollGear(rng, t.gear);
  const dur = rollDur(rng, t.dur);
  return { ...(weapon ? w : g), dur };
}

/**
 * One step down (HW §10.5 "редкость понижается по шагу"): a weapon loses a rarity (never below its
 * type's minRarity), armor / a backpack a level. null at the bottom.
 */
export function downgradeUnique(u: LootUnique): LootUnique | null {
  const d = itemDef(u.def);
  if (!d) return null;
  if (d.cat === "weapon" && d.weapon) {
    if (u.rarity <= (WEAPONS[d.weapon].minRarity ?? 0)) return null;
    return { ...u, rarity: (u.rarity - 1) as Rarity };
  }
  const m = /^(armor|backpack)_(\d)$/.exec(u.def);
  if (!m || Number(m[2]) <= 1) return null;
  const def = liveDef(`${m[1]}_${Number(m[2]) - 1}`);
  return def ? { ...u, def, rarity: gearRarity(def) } : null;
}

/** Every weapon type a mint can roll (MINT_TABLES.WEAPON_TYPES ∪ WEAPON_TYPES_LOW), each at its lowest rarity. */
const WEAPON_FLOORS: ReadonlyArray<{ def: WeaponId; rarity: Rarity }> = [
  ...new Set([...MINT_TABLES.WEAPON_TYPES, ...MINT_TABLES.WEAPON_TYPES_LOW].map((w) => w.weapon)),
]
  .sort()
  .map((w) => ({ def: w, rarity: (WEAPONS[w].minRarity ?? 0) as Rarity }));

/**
 * `u` priced into `freeSlots` budget slots of a room of slot-price tier `tier` (HW §10.5): the rarity steps
 * down until slotPrice(RV) fits. A weapon still too dear at its type's lowest rarity becomes the dearest
 * weapon type that fits at its lowest rarity (on a T2 room with one slot a common rifle, revolver or sniper
 * becomes an SMG or a shotgun; the pistol is the floor), its durability kept; between types of the same RV
 * the roll's durability picks (even → the first by name), so the result stays deterministic. Gear that
 * does not fit even at L1, and no free slot at all → null (the caller makes Worn and junk).
 */
export function fitSlots(u: LootUnique, freeSlots: number, tier: TileTier): LootUnique | null {
  if (!(freeSlots >= 1)) return null;
  let cur: LootUnique | null = u;
  while (cur && slotPrice(rvCents(cur.def, cur.rarity), tier) > freeSlots) cur = downgradeUnique(cur);
  if (cur) return cur;
  if (itemDef(u.def)?.cat !== "weapon") return null;
  const fits = WEAPON_FLOORS.filter((w) => slotPrice(rvCents(w.def, w.rarity), tier) <= freeSlots);
  if (fits.length === 0) return null;
  const top = Math.max(...fits.map((w) => rvCents(w.def, w.rarity)));
  const ties = fits.filter((w) => rvCents(w.def, w.rarity) === top);
  const pick = ties[Math.floor(Math.abs(u.dur ?? 0)) % ties.length]!;
  return { def: pick.def, rarity: pick.rarity, ...(u.dur !== undefined ? { dur: u.dur } : {}) };
}

/** Budget slots of a list of uniques (Σ slotPrice). */
export function slotsOf(us: readonly LootUnique[], tier: TileTier): number {
  return us.reduce((s, u) => s + slotPrice(rvCents(u.def, u.rarity), tier), 0);
}

/** Per-container field-find stream (FNV-style mix of the loot seed and the container index). */
function fieldRng(lootSeed: number, idx: number): Rng {
  return mulberry32((Math.imul((lootSeed ^ LOOT_V2.FIELD_SALT) >>> 0, 0x01000193) ^ Math.imul(idx + 13, 0x85ebca6b)) >>> 0);
}

/**
 * Field finds of static container `idx` in a zone of `tier` (HW §10.8, outside the budget): a weapon
 * with FIELD_FINDS.WEAPON_CHANCE (T3: rare), an L1 armor / backpack with GEAR_L1_CHANCE; durability
 * FIELD_FINDS.DUR. Always bound "Worn" and never repaired. The wilds (tier 0) have none. Fixed draw
 * order (weapon chance, type, gear chance, armor-or-pack, two durabilities): one result never shifts
 * another. Deterministic in (lootSeed, idx, tier).
 */
export function rollFieldFinds(lootSeed: number, idx: number, tier: number): LootUnique[] {
  if (!(Math.floor(tier) >= 1)) return [];
  const t = mintTableTier(tier);
  const f = LOOT_SOURCES.FIELD_FINDS;
  const rng = fieldRng(lootSeed, idx);
  const out: LootUnique[] = [];
  const weaponHit = rng() < f.WEAPON_CHANCE[t];
  const w = pickWeighted(rng, t <= 1 ? MINT_TABLES.WEAPON_TYPES_LOW : MINT_TABLES.WEAPON_TYPES).weapon;
  const gearHit = rng() < f.GEAR_L1_CHANCE[t];
  const armor = rng() < MINT_TABLES.GEAR_ARMOR_SHARE;
  const durW = rollDur(rng, f.DUR);
  const durG = rollDur(rng, f.DUR);
  if (weaponHit) out.push({ def: w, rarity: Math.max(WEAPONS[w].minRarity ?? 0, f.WEAPON_RARITY[t]) as Rarity, dur: durW });
  if (gearHit) out.push({ def: armor ? "armor_1" : "backpack_1", rarity: 0, dur: durG });
  return out;
}

/**
 * Airdrop uniques of a room of `tier` (LOOT_SOURCES.AIRDROPS; T1: none): with the tier's chance,
 * count in its range, each a weapon of its rarity mix (the whole arsenal) and an armor of its mix;
 * durability by MINT_TABLES[tier]. Draws: chance, count, then four per unique.
 */
export function rollAirdropUniques(rng: Rng, tier: TileTier, legendary = false): LootUnique[] {
  const a = LOOT_SOURCES.AIRDROPS[tier];
  if (!a) return [];
  const hit = rng() < a.chance;
  const [lo, hi] = a.count;
  const n = lo + Math.floor(rng() * (hi - lo + 1));
  if (!hit) return [];
  const out: LootUnique[] = [];
  for (let k = 0; k < n; k++) out.push(...rollAirdropCrate(rng, tier, legendary && out.every((u) => u.rarity < 3)));
  return out;
}

/**
 * One airdrop crate of a room of `tier` (LOOT_SOURCES.AIRDROPS; T1: none): a weapon of the tier's rarity mix
 * and an armor of its mix, durability by MINT_TABLES[tier] — no chance and no count: a hex tile rolls those
 * once per cycle when it plans its crates (world-events planTileAirdrops). Draws: four.
 */
export function rollAirdropCrate(rng: Rng, tier: TileTier, legendary = false): LootUnique[] {
  const a = LOOT_SOURCES.AIRDROPS[tier];
  if (!a) return [];
  const dur = MINT_TABLES.TIERS[tier].dur;
  const w = rollWeapon(rng, MINT_TABLES.WEAPON_TYPES, a.weapon, legendary);
  const g = rollGear(rng, a.armor);
  return [{ ...w, dur: rollDur(rng, dur) }, { ...g, dur: rollDur(rng, dur) }];
}

/** The gear mix of `tier`'s mint table, each level `up` higher (capped at 3; backpack_4 stays). */
function gearLevelUp(gear: readonly WeightedGear[], up: number): WeightedGear[] {
  return gear.map((g) => {
    const m = /^(armor|backpack)_(\d)$/.exec(g.def);
    if (!m) return g;
    const lvl = Number(m[2]);
    return lvl >= 4 ? g : { def: `${m[1]}_${Math.min(3, lvl + up)}`, weight: g.weight };
  });
}

/**
 * The stash of a locked room of `tier` (LOOT_SOURCES.STASH, Vlad 13.10 "the room pays for the key"): a
 * rare+ weapon (T3: rare 30 / epic 70, never legendary) and gear one level above the tier's mint mix.
 * Rooms below T2 roll the T2 stash. Draws: weapon (2), gear (1), two durabilities.
 */
export function rollStashUniques(rng: Rng, tier: number, legendary = false): LootUnique[] {
  const t = Math.max(2, mintTableTier(tier)) as 2 | 3 | 4;
  const s = LOOT_SOURCES.STASH[t];
  const w = rollWeapon(rng, MINT_TABLES.WEAPON_TYPES, s.weapon, legendary && t === 4);
  const g = rollGear(rng, gearLevelUp(MINT_TABLES.TIERS[t].gear, s.gearLevelUp));
  const dur = MINT_TABLES.TIERS[t].dur;
  return [{ ...w, dur: rollDur(rng, dur) }, { ...g, dur: rollDur(rng, dur) }];
}

/**
 * A boss bag (LOOT_SOURCES.BOSS_BAGS; boss junk is unchanged): Warden — a weapon rare 80 / epic 20 and
 * armor_2; Foreman — rare 30 / epic 70 and L3 gear; Commander — epic 60 / legendary 40 and armor_3 or
 * backpack_4. Durability by the bag tier's mint table. Draws: weapon (2), gear (1), two durabilities.
 */
export function rollBossBag(rng: Rng, kind: BossKind, legendary = false): LootUnique[] {
  const b = LOOT_SOURCES.BOSS_BAGS[kind];
  const w = rollWeapon(rng, MINT_TABLES.WEAPON_TYPES, b.weapon, legendary);
  const g = rollGear(rng, b.gear);
  const dur = MINT_TABLES.TIERS[b.tier as TileTier].dur;
  return [{ ...w, dur: rollDur(rng, dur) }, { ...g, dur: rollDur(rng, dur) }];
}

/** The stream of budget mint `n` of a room (HW §10.5: rngFor(lootSeed, "mint:" + n)). */
export function mintRng(lootSeed: number, n: number): Rng {
  return mulberry32((Math.imul((lootSeed ^ LOOT_V2.MINT_SALT) >>> 0, 0x01000193) ^ Math.imul(n + 17, 0xc2b2ae35)) >>> 0);
}

/** Is `def` a weapon type (narrowing helper for callers holding a plain string). */
export function isWeaponDef(def: string): def is WeaponId {
  return itemDef(def)?.cat === "weapon";
}
