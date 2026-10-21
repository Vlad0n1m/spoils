/**
 * SPOILS store: the game's own shop for SPOILS (docs/SPOILS_ECONOMY_V2.md «Цифры», «Сделано: магазин»).
 * Data only — the catalog, its prices in US cents and what each product delivers. The web prices it in
 * SPOILS at the live rate and sells it through the payment rails (apps/web lib/store, lib/spoils-pay);
 * the menu draws it from here. New art = a new row here (cosmetics: also a COSMETICS entry in
 * economy.ts and, for a skin, a SKIN_CODES code + renderer art) and flipping `onSale`.
 *
 * Rules (Vlad 13.10):
 * - Gear up to T3 inclusive. Armor and backpacks: T = their level (1..3). Weapons: T = rarity + 1
 *   (common T1, rare T2, epic T3); the store sells every gun at its base rarity (common; LMG and
 *   crossbow exist only from rare, so rare), priced by class from Vlad's table. Higher rarities of a
 *   gun come only from raids and the player market until Vlad prices them.
 * - Bought gear is normal gear: tradable later, lost on death. It carries a trade lock of
 *   STORE.LOCK_RAIDS extracted raids (like the old iDos crates) so the store cannot feed the player
 *   market directly. No daily purchase limits.
 * - Starter packs (pivot 21.10, Vlad): three kits with a gun — Scout (T1), Raider (T2), Veteran (T3) — each
 *   cheaper than its parts bought one by one (kitPartsUsdCents) and trade-locked like other store gear. Before
 *   21.10 the Raider kit's gear was bound (loot v2, HW §10.14); kits sold before keep their bound rows.
 * - Cosmetics are looks only (no power); owned once per account.
 */
import type { Rarity } from "./items.js";

export const STORE = {
  /** Raids a store-bought unique must be extracted in (lock_raids) before it can be listed. */
  LOCK_RAIDS: 3,
  /** Highest tier the store sells (Vlad 13.10). */
  MAX_TIER: 3,
} as const;

export type StoreSection = "gear" | "kit" | "cosmetic";
export type StoreCat = "weapon" | "armor" | "backpack" | "kit" | "skin" | "weapon_skin" | "color" | "emote";

export interface StoreItemGrant {
  def: string;
  rarity: Rarity;
}

export interface StoreProduct {
  /** Stable id (part of the payment refId: `<id>.<requestId>`): [a-z0-9_]. Never rename a sold one. */
  id: string;
  section: StoreSection;
  cat: StoreCat;
  name: string;
  blurb: string;
  /** Price in US cents (converted to SPOILS at the live rate when bought). */
  usdCents: number;
  /** Gear tier 1..3 (weapons: rarity + 1). */
  tier?: 1 | 2 | 3;
  /** Sprite (apps/web/public/sprites/<icon>.png) for the card. */
  icon: string;
  /** Uniques put in the stash. */
  items?: readonly StoreItemGrant[];
  /** Stacks (ammo) put in the stash. */
  stacks?: ReadonlyArray<{ def: string; qty: number }>;
  /** Cosmetic id (economy.ts COSMETICS, grant "store") the purchase unlocks. */
  cosmetic?: string;
  /** The uniques arrive bound (never on the market, no stake). No product uses it since 21.10 (starter packs). */
  bound?: true;
  /** False = a placeholder shown as "Coming soon" (no art yet); never sold. */
  onSale: boolean;
}

const gun = (id: string, def: string, name: string, usdCents: number, rarity: Rarity, blurb: string): StoreProduct => ({
  id,
  section: "gear",
  cat: "weapon",
  name,
  blurb,
  usdCents,
  tier: (rarity + 1) as 1 | 2 | 3,
  icon: `icon_${def}`,
  items: [{ def, rarity }],
  onSale: true,
});

/** The catalog, in display order. */
export const STORE_PRODUCTS: readonly StoreProduct[] = [
  // ---- Weapons: Vlad's class prices (pistol $0.50 / SMG, shotgun $1.50 / rifle $2.50 / sniper, LMG $4).
  gun("pistol", "pistol", "Pistol", 50, 0, "Light ammo sidearm. Cheap backup."),
  gun("smg", "smg", "SMG", 150, 0, "Fast full-auto, light ammo."),
  gun("shotgun", "shotgun", "Shotgun", 150, 0, "Close range, shells."),
  // Not in Vlad's table: the revolver (heavy-ammo handgun, between the rifle and the sniper at the CR
  // traders) sells in the rifle class, the crossbow (rare-only, silent) in the sniper / LMG class.
  gun("revolver", "revolver", "Revolver", 250, 0, "Heavy ammo, six hard hits."),
  gun("rifle", "rifle", "Assault rifle", 250, 0, "Full-auto all-rounder, light ammo."),
  gun("sniper", "sniper", "Sniper rifle", 400, 0, "Long range, heavy ammo."),
  gun("lmg", "lmg", "Light machine gun", 400, 1, "60-round belt. Rare only."),
  gun("crossbow", "crossbow", "Crossbow", 400, 1, "Silent bolts, no muzzle flash. Rare only."),
  // ---- Armor $0.75 / $2 / $4, backpacks $0.50 / $1.50 / $3 (T = level).
  ...([1, 2, 3] as const).map(
    (l): StoreProduct => ({
      id: `armor_${l}`,
      section: "gear",
      cat: "armor",
      name: `Armor Lv ${l}`,
      blurb: ["Takes the edge off.", "Solid protection.", "Heavy plates."][l - 1]!,
      usdCents: [75, 200, 400][l - 1]!,
      tier: l,
      icon: `armor_${l}`,
      items: [{ def: `armor_${l}`, rarity: (l - 1) as Rarity }],
      onSale: true,
    }),
  ),
  ...([1, 2, 3] as const).map(
    (l): StoreProduct => ({
      id: `backpack_${l}`,
      section: "gear",
      cat: "backpack",
      name: ["Daypack", "Hiking pack", "Raid pack"][l - 1]!,
      blurb: `${[6, 10, 16][l - 1]} slots.`,
      usdCents: [50, 150, 300][l - 1]!,
      tier: l,
      icon: `backpack_${l}`,
      items: [{ def: `backpack_${l}`, rarity: (l - 1) as Rarity }],
      onSale: true,
    }),
  ),
  // ---- Starter packs (21.10): a gun, armor, a backpack and ammo for the gun, below the price of the parts.
  {
    id: "scout_kit",
    section: "kit",
    cat: "kit",
    name: "Scout pack",
    blurb: "Pistol, Armor Lv 1, Daypack and 60 light ammo.",
    usdCents: 125,
    tier: 1,
    icon: "crate_small",
    items: [
      { def: "pistol", rarity: 0 },
      { def: "armor_1", rarity: 0 },
      { def: "backpack_1", rarity: 0 },
    ],
    stacks: [{ def: "ammo_light", qty: 60 }],
    onSale: true,
  },
  {
    id: "raider_kit",
    section: "kit",
    cat: "kit",
    name: "Raider kit",
    blurb: "Rare SMG, Armor Lv 2, Hiking pack and 120 light ammo.",
    usdCents: 400,
    tier: 2,
    icon: "crate_military",
    items: [
      { def: "smg", rarity: 1 },
      { def: "armor_2", rarity: 1 },
      { def: "backpack_2", rarity: 1 },
    ],
    stacks: [{ def: "ammo_light", qty: 120 }],
    onSale: true,
  },
  {
    id: "veteran_kit",
    section: "kit",
    cat: "kit",
    name: "Veteran kit",
    blurb: "Epic assault rifle, Armor Lv 3, Raid pack and 180 light ammo.",
    usdCents: 750,
    tier: 3,
    icon: "box_weapon_box",
    items: [
      { def: "rifle", rarity: 2 },
      { def: "armor_3", rarity: 2 },
      { def: "backpack_3", rarity: 2 },
    ],
    stacks: [{ def: "ammo_light", qty: 180 }],
    onSale: true,
  },
  // ---- Cosmetics. Name colours $1 (economy.ts COSMETICS, grant "store").
  ...(
    [
      ["c-store-crimson", "Crimson"],
      ["c-store-teal", "Teal"],
      ["c-store-orchid", "Orchid"],
      ["c-store-frost", "Frost"],
    ] as const
  ).map(
    ([cosmetic, name]): StoreProduct => ({
      id: cosmetic.replace(/-/g, "_"),
      section: "cosmetic",
      cat: "color",
      name: `${name} name`,
      blurb: "Your nickname in this colour everywhere.",
      usdCents: 100,
      icon: "",
      cosmetic,
      onSale: true,
    }),
  ),
  // Placeholders until the art exists (Vlad's ranges: character skin $3–5, weapon skin $1.50–3, emote $1).
  // The two existing skins are not sold: Alpha Veteran is the Alpha Pass tier-8 reward, Seeker the
  // Seeker / SKR holder perk. Premium emotes need the game server to check ownership (comms.ts EMOTES are
  // free to all): TODO when the comms wheel gets paid emotes.
  { id: "skin_placeholder_1", section: "cosmetic", cat: "skin", name: "Raider skin", blurb: "A new look for your raider.", usdCents: 400, icon: "", onSale: false },
  { id: "weapon_skin_placeholder_1", section: "cosmetic", cat: "weapon_skin", name: "Weapon skin", blurb: "A finish for your gun.", usdCents: 200, icon: "", onSale: false },
  { id: "emote_placeholder_1", section: "cosmetic", cat: "emote", name: "Emote pack", blurb: "More bubbles for the comms wheel.", usdCents: 100, icon: "", onSale: false },
];

const BY_ID: ReadonlyMap<string, StoreProduct> = new Map(STORE_PRODUCTS.map((p) => [p.id, p]));

/** The product `id`, or null. */
export function storeProduct(id: unknown): StoreProduct | null {
  return typeof id === "string" ? (BY_ID.get(id) ?? null) : null;
}

export const STORE_PRODUCT_ID_RE = /^[a-z0-9_]{1,40}$/;

/**
 * What a kit's uniques cost bought one by one in the store (the gear product of the same def; a rarer kit gun counts at
 * the store's price of that gun), US cents; ammo is not sold alone and counts 0. Null for a product that is not a kit.
 */
export function kitPartsUsdCents(p: StoreProduct): number | null {
  if (p.section !== "kit" || !p.items) return null;
  let sum = 0;
  for (const it of p.items) {
    const part = STORE_PRODUCTS.find((x) => x.section === "gear" && x.items?.[0]?.def === it.def);
    if (!part) return null;
    sum += part.usdCents;
  }
  return sum;
}
