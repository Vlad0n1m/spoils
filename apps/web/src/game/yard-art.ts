/**
 * Event yard art for the raid (ART-WIRE; HW §6.6, §9): what a tile's yard looks like while its event is on —
 * placed from the tile's MapData.site, pure (no Pixi), so the renderer only loads and draws the list.
 *
 * The renderer is YardLayer in world-events.ts (WP-10): when BattleState.siteKind switches a set on, it draws
 * `yardArt(map.site, kind)`: the `ground` sprite over the generator's GRAVEL / CONCRETE yard (under bodies and
 * loot, over the terrain chunks), the `prop` sprites over it at their solids (under players). Only the oil pump
 * has art (art/hex/raw/yard-oil.png, prop-pumpjack-top.png → public/sprites/hex by scripts/hex-art-wire.py);
 * every other kind returns [] and keeps the generator's yard. The idle cycle draws nothing.
 * Loading: these are WebP files under /sprites/hex/, and the raid's sprite cache (sprite-cache.ts) only loads
 * `/sprites/<SPRITE_NAMES>.png` — so the renderer loads each `src` itself, lazily when the set switches on
 * (`Assets.load<Texture>(src)`, as objectives.ts does for the key tags), not in the warm-up of every raid; until a
 * texture has loaded, the generator's yard shows as it is.
 * Sharpness (checked 20.10 on /dev/hex-events, WP-10, plan p. 706): a T2-T4 yard is 4096 world px a side, so the 1024 px
 * ground is stretched over 4032 px — ~3.9 world px a texel, against 1 : 1 for the raid's sprites; at the desktop zoom it
 * read as a blur. YARD_GRAIN lays the raid's own seamless dirt tile over it at 1 world px a texel (multiplied in), so it
 * reads as sand and concrete with grit; a 2048 px+ ground (prompt in art/hex/MANIFEST.md, `yard-oil`) would still be
 * sharper — yard-art.test.ts pins the density today. Screens: docs/screens/wp-10-ui/raid-0*.jpg.
 *
 * The ground picture is the sand inside the drawn fence: the generator builds its own corrugated fence with
 * passes where the roads come in (map/hex/site.ts siteBase), so the art's fence is cut away (it would show a
 * wall where the real one has a pass) and the picture covers the yard inside the real fence line.
 */
import type { MapCircle, SiteKind, TileSite } from "@extract/shared";

/** The generator's fence runs this far inside the yard rect (map/hex/site.ts siteBase: `rect.x + 32`). */
export const YARD_FENCE_INSET_PX = 32;

export interface YardSprite {
  src: string;
  /** World px: the picture's top-left corner and size (props: centred on their solid). */
  x: number;
  y: number;
  w: number;
  h: number;
  /**
   * ground: the picture stretched over the yard; grain: a seamless terrain tile repeated over the same rect at 1 world px a
   * texel (`tilePx`), multiplied in at `alpha` — the fine grit a 3.9 px-a-texel picture lacks at the raid's zoom (WP-10,
   * p. 706: checked on /dev/hex-events); prop: a sprite over a solid.
   */
  layer: "ground" | "grain" | "prop";
  /** grain only: the tile's side in world px and the overlay's opacity. */
  tilePx?: number;
  alpha?: number;
}

/** The side of a yard ground's square WebP, px (yard-art.test.ts holds the files to it). */
export const YARD_GROUND_PX = 1024;

/** The yard ground of a kind (square WebP, YARD_GROUND_PX). */
export const YARD_GROUND: Readonly<Partial<Record<SiteKind, string>>> = {
  oilfield: "/sprites/hex/yard-oil.webp",
};

/**
 * The fine grain laid over a yard ground (WP-10, plan p. 706): the raid's own seamless terrain tile (PNG, the sprite cache's
 * set), 1 world px a texel, multiplied in — a soft stretched picture reads as sand and concrete with grit, not as a blur.
 */
export const YARD_GRAIN: Readonly<Partial<Record<SiteKind, { src: string; tilePx: number; alpha: number }>>> = {
  oilfield: { src: "/sprites/dirt_rough_tile.png", tilePx: 256, alpha: 0.38 },
};

/**
 * The pumpjack seen from above (512 × 249 px WebP, the beam along x), drawn over the pump's silo (the oilfield
 * set's solid circle of r 96 next to the `pump` anchor). PUMPJACK.W world px wide: twice the silo, so the frame
 * stands on it and the beam reaches over the pad; the collider stays the generator's.
 */
export const PUMPJACK = { src: "/sprites/hex/prop-pumpjack-top.webp", W: 384, ASPECT: 249 / 512 } as const;

/** The pump's silo: the set's silo circle nearest its `pump` anchor. */
function pumpSilo(circles: readonly MapCircle[], pump: { x: number; y: number } | undefined): MapCircle | null {
  let best: MapCircle | null = null;
  let bestD = Infinity;
  for (const c of circles) {
    if (c.k !== "silo") continue;
    const d = pump ? (c.x - pump.x) ** 2 + (c.y - pump.y) ** 2 : 0;
    if (d < bestD) {
      best = c;
      bestD = d;
    }
  }
  return best;
}

/** The art of `kind`'s yard on this tile, ground first; [] when the tile has no yard or the kind no art. */
export function yardArt(site: TileSite | undefined, kind: SiteKind): YardSprite[] {
  if (!site) return [];
  const out: YardSprite[] = [];
  const ground = YARD_GROUND[kind];
  if (ground) {
    const r = site.rect;
    const i = YARD_FENCE_INSET_PX;
    out.push({ src: ground, x: r.x + i, y: r.y + i, w: r.w - 2 * i, h: r.h - 2 * i, layer: "ground" });
    const grain = YARD_GRAIN[kind];
    if (grain) out.push({ src: grain.src, x: r.x + i, y: r.y + i, w: r.w - 2 * i, h: r.h - 2 * i, layer: "grain", tilePx: grain.tilePx, alpha: grain.alpha });
  }
  if (kind === "oilfield") {
    const set = site.sets.find((s) => s.kind === "oilfield");
    const silo = set ? pumpSilo(set.circles, set.anchors.find((a) => a.k === "pump")) : null;
    if (silo) {
      const w = PUMPJACK.W;
      const h = Math.round(w * PUMPJACK.ASPECT);
      out.push({ src: PUMPJACK.src, x: silo.x - w / 2, y: silo.y - h / 2, w, h, layer: "prop" });
    }
  }
  return out;
}
