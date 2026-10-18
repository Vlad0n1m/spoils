/**
 * Item definitions (code, not DB). One InvItem / SettledItem points at a def by id.
 * Slot model (critique "Inventory model"): 1 item or stack = 1 slot, pockets 4, backpacks 6/10/16,
 * no weight / speed penalty. Junk prices are the economy memo's CR table (×1) because the CR sinks
 * were balanced against them. Icons are file names in apps/web/public/sprites (checked by a test).
 */

import {
  AMMO,
  ARMOR,
  WEAPONS,
  WEAPON_IDS,
  type AmmoType,
  type HealKind,
  type LootRoll,
  type Rarity,
  type WeaponId,
} from "./items.js";
import { RESOURCE_KEYS, RES_EVENTS, eventOfResource, resDefId, type ResourceKey } from "./resource-events.js";

/**
 * "throwable" = hand grenades (WEAPONS_V2 §4): a stackable consumable thrown with G. "tool" = a stackable
 * consumable used at a map object (the evac flare at the paid T2 extract, HW §8.1): never auto-picked,
 * never sold by the auto-sale, kept in the stash like ammo.
 */
export type ItemCat = "weapon" | "armor" | "backpack" | "ammo" | "med" | "throwable" | "tool" | "junk" | "resource";

export interface ItemDef {
  id: string;
  cat: ItemCat;
  name: string;
  /** /sprites/<icon>.png */
  icon: string;
  /** Max units per slot; 1 = not stackable. */
  stack: number;
  /** Unique items carry a DB instance id (uid), can break on death and trade on the market. */
  unique: boolean;
  /** Base rarity (junk, backpacks, armor, meds); weapons carry their own per instance. */
  rarity: Rarity;
  weapon?: WeaponId;
  armorLevel?: 1 | 2 | 3;
  bpLevel?: BpLevel;
  ammo?: AmmoType;
  med?: HealKind;
  /** Throwables only: what it is (only the hand grenade so far). */
  throwable?: "grenade";
  /** Junk only: CR per unit paid by the auto-sale at settlement (dogtag: see dogTagCr). */
  value?: number;
  /** Room keys (objectives, map/locks.ts): the zone id whose locked room this key opens. */
  opens?: string;
  /** Guild ration (`ration_*`, GS §4.4): the trader consumable it is a bound copy of. */
  ration?: string;
  /**
   * Resources (`res_<key>`, HW §9.1, §9.8; WP-10): the resource and its weight w — BP per unit on every tier (no
   * grades, Vlad 14.10); a unit's load is RES_EVENTS.LOAD_PER_W × w.
   */
  resource?: ResourceKey;
  w?: number;
}

export const POCKET_SLOTS = 4;
/** Backpack slots by level (index 0 = no backpack). */
export const BACKPACK_SLOTS = [0, 6, 10, 16, 20] as const;
/** Backpack level of the bp slot (0 = none; 4 = backpack_4 "Expedition pack", T4 only, HW §10.9). */
export type BpLevel = 1 | 2 | 3 | 4;

/** The 16 junk names; ids are `junk_<name>` and match the sprite files. */
export const JUNK_NAMES = [
  "apple", "water", "canned", "bolts", "wires", "pills", "battery", "fuel",
  "circuit", "hdd", "toolbox", "keycard", "goldchain", "gpu", "coldwallet", "dogtag",
] as const;
export type JunkName = (typeof JUNK_NAMES)[number];
export type JunkId = `junk_${JunkName}`;

/**
 * Dog tags: every human corpse holds one (label = victim nickname, lvl = victim level), so it has
 * to be searched for. Value depends on the victim level; the 24 h pair-repeat rule is web-side.
 */
export const DOG_TAG = {
  BASE_CR: 150,
  PER_LEVEL_CR: 25,
  MAX_CR: 650,
  /** Same extractor + same victim within this window: tags after REPEAT_FREE are worth 0. */
  REPEAT_WINDOW_MS: 24 * 3600_000,
  REPEAT_FREE: 2,
  /**
   * WORLD v6 (D22): a tag pays full price only to its victim's killer (SettledItem.by, resolved by
   * the server); anyone else who extracts it gets this share (late free-kit corpse farming).
   */
  NON_KILLER_MULT: 0.25,
  /** WORLD v6 (D22): guest victims drop no dog tag. */
  GUEST_TAG: false,
} as const;

export function dogTagCr(victimLevel: number): number {
  return Math.min(DOG_TAG.MAX_CR, DOG_TAG.BASE_CR + DOG_TAG.PER_LEVEL_CR * Math.max(0, Math.floor(victimLevel)));
}

/**
 * Stack size rule (critique): 5 for items worth under 100 CR, 2–3 for 100–450, 1 for 650 and up,
 * so stacks raise capacity only for cheap junk.
 */
const junk = (name: JunkName, label: string, value: number, stack: number, rarity: Rarity): ItemDef => ({
  id: `junk_${name}`, cat: "junk", name: label, icon: `junk_${name}`, stack, unique: false, rarity, value,
});

// The weapon icon stays the side-view sprite <id> (ground items, HUD); the inventory may use the
// square icon_<id> art (weaponSlotIcon).
const WEAPON_DEFS: ItemDef[] = WEAPON_IDS.map((w) => ({
  id: w, cat: "weapon", name: WEAPONS[w].name, icon: w, stack: 1, unique: true, rarity: 0, weapon: w,
}));
const ARMOR_DEFS: ItemDef[] = ([1, 2, 3] as const).map((l) => ({
  id: `armor_${l}`, cat: "armor", name: `Armor Lv ${l}`, icon: `armor_${l}`, stack: 1, unique: true,
  rarity: (l - 1) as Rarity, armorLevel: l,
}));
// backpack_4 "Expedition pack" (loot v2, HW §10.9): 20 slots of capacity, never combat power; minted only on T4
// and only once the clients can show it (LOOT_V2.SHELL_BUILD_OF, the game server's LOOT_SHELL_BUILD).
const BACKPACK_DEFS: ItemDef[] = ([1, 2, 3, 4] as const).map((l) => ({
  id: `backpack_${l}`, cat: "backpack", name: ["Daypack", "Hiking pack", "Raid pack", "Expedition pack"][l - 1]!,
  icon: `backpack_${l}`, stack: 1, unique: true, rarity: (l - 1) as Rarity, bpLevel: l,
}));

const ALL_DEFS: ItemDef[] = [
  ...WEAPON_DEFS,
  ...ARMOR_DEFS,
  ...BACKPACK_DEFS,
  // Weapons v2: one icon per ammo type (was the shared tinted "ammo" box).
  { id: "ammo_light", cat: "ammo", name: "Light ammo", icon: "ammo_light", stack: 60, unique: false, rarity: 0, ammo: "light" },
  { id: "ammo_shell", cat: "ammo", name: "Shells", icon: "ammo_shell", stack: 20, unique: false, rarity: 0, ammo: "shell" },
  { id: "ammo_heavy", cat: "ammo", name: "Heavy ammo", icon: "ammo_heavy", stack: 20, unique: false, rarity: 0, ammo: "heavy" },
  { id: "ammo_bolt", cat: "ammo", name: "Crossbow bolts", icon: "ammo_bolt", stack: 10, unique: false, rarity: 0, ammo: "bolt" },
  { id: "grenade", cat: "throwable", name: "Hand grenade", icon: "grenade", stack: 2, unique: false, rarity: 1, throwable: "grenade" },
  { id: "bandage", cat: "med", name: "Bandage", icon: "bandage", stack: 5, unique: false, rarity: 0, med: "bandage" },
  { id: "medkit", cat: "med", name: "Medkit", icon: "medkit", stack: 2, unique: false, rarity: 1, med: "medkit" },
  junk("apple", "Apple", 20, 5, 0),
  junk("water", "Water bottle", 35, 5, 0),
  junk("canned", "Canned food", 50, 5, 0),
  junk("bolts", "Nuts & bolts", 30, 5, 0),
  junk("wires", "Wires", 55, 5, 0),
  junk("pills", "Pills", 100, 3, 1),
  junk("battery", "Battery", 110, 3, 1),
  junk("fuel", "Fuel can", 200, 2, 1),
  junk("circuit", "Circuit board", 250, 2, 2),
  junk("hdd", "Hard drive", 350, 2, 2),
  junk("toolbox", "Toolbox", 450, 2, 1),
  junk("keycard", "Keycard", 650, 1, 2),
  junk("goldchain", "Gold chain", 1000, 1, 2),
  junk("gpu", "Graphics card", 1500, 1, 3),
  junk("coldwallet", "Cold wallet", 2800, 1, 3),
  // value 0: the price comes from dogTagCr(lvl). Never stacks (different labels).
  junk("dogtag", "Dog tag", 0, 1, 1),
];

/**
 * In-raid objectives (objectives.ts, map/locks.ts): one room key per T2–T4 POI (zone id → name).
 * Keys are CR-economy junk: stack 1, take a slot, sold by the auto-sale at exit like any junk if
 * still carried (never a SOL-valued unique); using one on its door consumes it. Value and rarity
 * by the zone tier (KEY_VALUE_CR / KEY_RARITY).
 */
export const ROOM_KEYS: ReadonlyArray<{ zone: string; name: string; tier: 2 | 3 | 4 }> = [
  { zone: "zarya", name: "Dawnfield storeroom key", tier: 2 },
  { zone: "kolkhoz", name: "Farm office key", tier: 2 },
  { zone: "sawmill", name: "Sawmill office key", tier: 2 },
  { zone: "elevator", name: "Elevator control key", tier: 3 },
  { zone: "depot", name: "Depot locker key", tier: 2 },
  { zone: "checkpoint", name: "Checkpoint armory key", tier: 2 },
  { zone: "radar", name: "Radar office key", tier: 4 },
  { zone: "quarry", name: "Quarry office key", tier: 2 },
  { zone: "millbrook", name: "Millbrook storeroom key", tier: 2 },
  { zone: "relay", name: "Relay bunker key", tier: 3 },
];
/** Auto-sale CR of a room key by zone tier (a found key you never used still pays a little). */
export const KEY_VALUE_CR: Readonly<Record<2 | 3 | 4, number>> = { 2: 15, 3: 30, 4: 50 };
const KEY_RARITY: Readonly<Record<2 | 3 | 4, Rarity>> = { 2: 1, 3: 2, 4: 3 };

/** Item def id of the key that opens `zone`'s locked room. */
export function roomKeyDef(zone: string): string {
  return `key_${zone}`;
}

/**
 * Hex tiles (HW §10.7): one key per tile tier, `key_t2..t4`, found with ref = the tile key; it opens a
 * locked room of its tier only on the tile where it was found (map/locks.ts lockedRooms). Junk, like
 * the Steppe keys: sold by the auto-sale at exit, no migration of the old ones.
 */
export const TIER_KEYS: ReadonlyArray<{ tier: 2 | 3 | 4; name: string }> = [
  { tier: 2, name: "Storeroom key" },
  { tier: 3, name: "Strongroom key" },
  { tier: 4, name: "Command room key" },
];

/** Item def id of the hex tile key of `tier` ("key_t2" … "key_t4"). */
export function tierKeyDef(tier: 2 | 3 | 4): string {
  return `key_t${tier}`;
}

/** Hidden-cache clue note (objectives.ts): label = the clue, ref = "cache:<n>:<x>:<y>:<r>" (fuzzy circle). */
export const CACHE_NOTE_DEF = "note_cache";

/**
 * --- WP-7: the evac flare (HW §8.1, §10.11; CR_FLOW.FLARE.DEF): the only way out of a T2 tile — burnt
 * at the start of the paid "Smuggler's Exit" channel, gone even if the channel is cancelled. Bought from
 * the trader for CR (flarePriceCr), found in T3/T4 containers, one from the `First crossing` quest. Bound:
 * a stash stack, never listed (stacks are not tradable).
 */
export const EVAC_FLARE_DEF = "evac_flare";
/** Flares per slot (a stack like ammo; a tile cycle has at most EVAC.PAID_PER_CYCLE paid extracts anyway). */
export const EVAC_FLARE_STACK = 5;

const KEY_DEFS: ItemDef[] = ROOM_KEYS.map((k) => ({
  id: roomKeyDef(k.zone), cat: "junk", name: k.name, icon: `key_t${k.tier}`, stack: 1, unique: false,
  rarity: KEY_RARITY[k.tier], value: KEY_VALUE_CR[k.tier], opens: k.zone,
}));
// --- WP-5: hex tile keys (opens = "tier:<n>": the locked rooms of that tile tier, map/locks.ts).
const TIER_KEY_DEFS: ItemDef[] = TIER_KEYS.map((k) => ({
  id: tierKeyDef(k.tier), cat: "junk", name: k.name, icon: `key_t${k.tier}`, stack: 1, unique: false,
  rarity: KEY_RARITY[k.tier], value: KEY_VALUE_CR[k.tier], opens: `tier:${k.tier}`,
}));
ALL_DEFS.push(
  ...KEY_DEFS,
  ...TIER_KEY_DEFS,
  // value 0: a clue, not loot (the auto-sale pays nothing for it).
  { id: CACHE_NOTE_DEF, cat: "junk", name: "Cache note", icon: "note_cache", stack: 1, unique: false, rarity: 0, value: 0 },
  // --- WP-7: a stack like ammo (plan §5 p. 212); one flare burns per paid extract.
  { id: EVAC_FLARE_DEF, cat: "tool", name: "Evac flare", icon: "evac_flare", stack: EVAC_FLARE_STACK, unique: false, rarity: 2 },
);

/**
 * Guild ration (GS §4.4, B-4; WP-12): bound copies of the trader consumables a claimed ration gives —
 * `ration_<base>`, with the base's category, ammo / med kind, stack and icon. In the stash and the
 * loadout a ration is a stack of its own (stash_stacks def `ration_*`): it never merges with the
 * bought stack, and no route sells, lists or stores it (trader, market, guild storage). In a raid the
 * game server carries it as the BASE def with ITEM_FLAG.RATION (sim/items.ts makeItem / toSettled):
 * clients already in players' hands know the base def, reload and heal use it as is; the server keeps
 * it from merging, dropping and being looted from a body (it vanishes at death) and reports what is
 * left at the extract as `ration_*` again.
 */
export const RATION_BASES = ["ammo_light", "ammo_shell", "ammo_heavy", "ammo_bolt", "bandage"] as const;
export type RationBase = (typeof RATION_BASES)[number];

/** Stash def of a ration of `base` ("ammo_light" → "ration_ammo_light"). */
export function rationDefOf(base: RationBase | string): string {
  return `ration_${base}`;
}

ALL_DEFS.push(
  ...RATION_BASES.map((b): ItemDef => {
    const base = ALL_DEFS.find((d) => d.id === b)!;
    const { id: _id, name, ...rest } = base;
    return { ...rest, id: rationDefOf(b), name: `${name} (ration)`, ration: b };
  }),
);

/**
 * WP-10 (HW §9.8): the 7 resources — `cat: "resource"`, weight w, no grade. A stack holds RES_EVENTS stack units of one
 * provenance (InvItem.ref, the room's key: canMerge); the icon is the def id (RESOURCE_ICON in item-art.ts). Never
 * sold by the auto-sale, no CR (the exit puts them into the stash's Resources section).
 */
const RES_RARITY: Readonly<Record<number, Rarity>> = { 1: 0, 2: 1, 3: 2, 4: 3, 5: 3 };
ALL_DEFS.push(
  ...RESOURCE_KEYS.map((r): ItemDef => {
    const d = RES_EVENTS.KINDS[eventOfResource(r)];
    return { id: resDefId(r), cat: "resource", name: d.unitName, icon: resDefId(r), stack: d.stack, unique: false, rarity: RES_RARITY[d.w] ?? 0, resource: r, w: d.w };
  }),
);

export const ITEM_DEFS: Readonly<Record<string, ItemDef>> = Object.freeze(
  Object.fromEntries(ALL_DEFS.map((d) => [d.id, Object.freeze(d)])),
);
export const ITEM_IDS: readonly string[] = Object.freeze(ALL_DEFS.map((d) => d.id));
export const JUNK_IDS: readonly JunkId[] = Object.freeze(JUNK_NAMES.map((n) => `junk_${n}` as JunkId));

/** Safe lookup (no prototype keys like "constructor"). */
export function itemDef(id: string): ItemDef | undefined {
  return Object.prototype.hasOwnProperty.call(ITEM_DEFS, id) ? ITEM_DEFS[id] : undefined;
}

/** The base def of a ration def ("ration_ammo_light" → "ammo_light"), or null for any other def. */
export function rationBaseOf(def: string): string | null {
  return itemDef(def)?.ration ?? null;
}

export function isJunk(id: string): id is JunkId {
  return itemDef(id)?.cat === "junk";
}

/** Def id of the ammo stack a weapon uses. */
export function ammoDefOf(weapon: WeaponId): string {
  return `ammo_${WEAPONS[weapon].ammo}`;
}

/** Item def id of the hand grenade (GRENADE in items.ts). */
export const GRENADE_DEF = "grenade";

/** Square inventory icon of a weapon (icon_<id>, rotated 30° to fill a slot); other defs: their icon. */
export function weaponSlotIcon(def: ItemDef): string {
  return def.cat === "weapon" && def.weapon ? `icon_${def.weapon}` : def.icon;
}

/** Max armor absorb points of an armor def (InvItem.dur of armor counts these). */
export function armorMaxPoints(def: ItemDef): number {
  return def.armorLevel ? ARMOR[def.armorLevel].durability : 0;
}

/**
 * Base CR value of junk at autosell mult 1 (no trader bonus). Same function on the API, in the
 * outcome UI and in the "would sell for N CR" guest hint. Dog tags use `lvl` (victim level).
 */
export function junkCredits(items: ReadonlyArray<{ def: string; qty: number; lvl?: number }>): number {
  let sum = 0;
  for (const it of items) {
    const d = itemDef(it.def);
    if (d?.cat !== "junk") continue;
    sum += (d.id === "junk_dogtag" ? dogTagCr(it.lvl ?? 0) : (d.value ?? 0)) * it.qty;
  }
  return sum;
}

/**
 * Demo mode: convert a v1 CHEST_TABLES roll to an item def + qty + rarity. Ammo qty follows the
 * v1 pickup amounts so demo loot feels the same as before.
 */
export function lootRollToItem(roll: LootRoll): { def: string; qty: number; rarity: Rarity } {
  switch (roll.kind) {
    case "weapon":
      return { def: roll.weapon, qty: 1, rarity: roll.rarity };
    case "armor":
      return { def: `armor_${roll.level}`, qty: 1, rarity: (roll.level - 1) as Rarity };
    case "ammo":
      return { def: `ammo_${roll.ammo}`, qty: AMMO[roll.ammo].pickup, rarity: 0 };
    case "bandage":
      return { def: "bandage", qty: 1, rarity: 0 };
    case "medkit":
      return { def: "medkit", qty: 1, rarity: 1 };
  }
}
