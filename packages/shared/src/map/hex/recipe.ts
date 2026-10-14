/**
 * POI recipe of a hex tile (docs/HEX_WORLD.md §6.3, GEN.RECIPES): the zones of the tile's tier, zone by
 * zone — loot tier, size bounds (the recipe size capped by its class GEN.ZONE_SIZES), centre or corner,
 * the boss point — and a ZoneKind for each: zones of tier ≥ 3 are one of GEN.DEEP_ZONE_KINDS (the boss
 * zone a kind whose buildings the boss prefers), the others are drawn from the biome's POI weights
 * (GEN.BIOMES), a kind already used on the tile weighing less. POI builders (map/pois.ts) bind to the
 * kind, never to a zone id.
 */
import type { Rng } from "../../rng.js";
import { GEN, type Biome, type TileBossKind, type TileTier } from "../../world-rules.js";
import type { BossKind, LootTier, ZoneKind } from "../types.js";

export interface ZonePlan {
  /** Zone id on the tile: "z0" … (never a Steppe zone id, so NPC_CAMPS / ROOM_KEYS rows never apply). */
  id: string;
  kind: ZoneKind;
  tier: LootTier;
  /** Size bounds of the rect sides, px (the class floor … min(recipe size, class ceiling)). */
  minPx: number;
  maxPx: number;
  at: "centre" | "corner";
  /** The tile's boss point sits in this zone. */
  boss: BossKind | null;
}

/** Kinds whose layouts hold the building a boss prefers (BOSS_BUILDING_PREFS), best first. */
const BOSS_ZONE_KINDS: Readonly<Record<TileBossKind, readonly ZoneKind[]>> = {
  warden: ["rail", "industrial"],
  foreman: ["industrial", "rail"],
  commander: ["military", "industrial"],
};

/** Weights of the deep kinds by biome (an industrial tile is mostly works and rail). */
function deepWeights(biome: Biome): Array<readonly [ZoneKind, number]> {
  const kinds = GEN.DEEP_ZONE_KINDS as readonly ZoneKind[];
  return kinds.map((k) => [k, biome === "industrial" ? (k === "military" ? 1 : 3) : k === "military" ? 3 : 2] as const);
}

/** Weighted pick that weighs kinds already on the tile less (variety). */
function pickKind(rng: Rng, weights: ReadonlyArray<readonly [ZoneKind, number]>, used: ReadonlyMap<ZoneKind, number>): ZoneKind {
  const w = weights.map(([k, v]) => [k, v * (used.has(k) ? 0.35 / used.get(k)! : 1)] as const);
  let total = 0;
  for (const [, v] of w) total += v;
  let roll = rng() * total;
  for (const [k, v] of w) {
    roll -= v;
    if (roll < 0) return k;
  }
  return w[w.length - 1]![0];
}

/** Size class bounds (GEN.ZONE_SIZES) of a recipe size, blocks. */
export function zoneSizeClass(size: number): readonly [number, number] {
  const Z = GEN.ZONE_SIZES;
  if (size >= Z.L[0]) return Z.L;
  if (size >= Z.M[0]) return Z.M;
  return Z.S;
}

/** The zones of a tile (recipe order: the GEN.RECIPES row), with kinds drawn from `rng`. */
export function tileRecipe(tier: TileTier, biome: Biome, block: number, rng: Rng): ZonePlan[] {
  const recipe = GEN.RECIPES[tier];
  const used = new Map<ZoneKind, number>();
  const biomePoi = Object.entries(GEN.BIOMES[biome].poi) as Array<[ZoneKind, number]>;
  return recipe.zones.map((z, i): ZonePlan => {
    let kind: ZoneKind;
    if (z.boss && recipe.boss) kind = pickKind(rng, BOSS_ZONE_KINDS[recipe.boss].map((k, j) => [k, j === 0 ? 3 : 1] as const), used);
    else if (z.tier >= 3) kind = pickKind(rng, deepWeights(biome), used);
    else kind = pickKind(rng, biomePoi, used);
    used.set(kind, (used.get(kind) ?? 0) + 1);
    const [lo, hi] = zoneSizeClass(z.size);
    return {
      id: `z${i}`,
      kind,
      tier: z.tier as LootTier,
      minPx: Math.round(lo * block),
      maxPx: Math.round(Math.min(z.size, hi) * block),
      at: z.at,
      boss: z.boss ? recipe.boss : null,
    };
  });
}

/** Zone kind labels for zone names ("East Farm", "Mill Creek Village"). */
export const ZONE_KIND_LABEL: Readonly<Record<ZoneKind, string>> = {
  village: "Village",
  farm: "Farm",
  lumber: "Sawmill",
  industrial: "Works",
  gas: "Fuel Stop",
  rail: "Rail Yard",
  military: "Base",
  checkpoint: "Checkpoint",
  quarry: "Quarry",
};

/** Corner names by vertex index (vertex k is the clockwise end of edge k: 0 NE, 1 E, 2 SE, 3 SW, 4 W, 5 NW). */
export const CORNER_NAME: readonly string[] = ["Northeast", "East", "Southeast", "Southwest", "West", "Northwest"];
