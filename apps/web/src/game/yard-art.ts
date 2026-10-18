/**
 * Event yard art for the raid (ART-WIRE, ART-finish; HW §6.6, §9; plan §5 п. 706): what a tile's yard looks like
 * while its event is on — placed from the tile's MapData.site, pure (no Pixi), so the renderer only loads and draws
 * the list.
 *
 * TODO(WP-10): the event yard renderer does not exist yet. When BattleState.siteKind switches a set on, it draws
 * `yardArt(map.site, kind)`: the `ground` sprite over the terrain chunks (under bodies and loot), the `prop` sprites
 * over it at their solids (under players). Only the oil pump has art (art/hex/raw/yard-oil.png,
 * prop-pumpjack-top.png → public/sprites/hex by scripts/hex-art-wire.py); every other kind returns [] and keeps the
 * generator's yard. The idle cycle draws nothing.
 * Loading: these are WebP files under /sprites/hex/, and the raid's sprite cache (sprite-cache.ts) only loads
 * `/sprites/<SPRITE_NAMES>.png` — so the renderer loads each `src` itself, lazily when the set switches on
 * (`Assets.load<Texture>(src)`, as objectives.ts does for the key tags), not in the warm-up of every raid; until a
 * texture has loaded, the generator's yard shows as it is.
 *
 * The ground is a round decal, not the whole yard (ART-finish, looked at on /dev/yard-art at the raid's zoom): the
 * picture (the sand, oil stains and concrete pad inside the drawn fence; the drawn fence is cut away — the generator
 * builds its own with passes where the roads come in, map/hex/site.ts siteBase) is drawn YARD_DECAL_PX a side
 * centred on the pump's silo, 2 world px a texel, and its alpha falls off to nothing at its round edge (baked into
 * the file). The generator's yard stays visible around it at 1 : 1 — gravel, the roads to the yard's node, the fence
 * and its passes. Stretched over the whole yard (4032 px, ~3.9 world px a texel, the first hand-off) it was soft
 * next to the 1 : 1 ground, hid the lower half of the fence and the roads at the passes, and its big drawn boulders
 * read as cover they are not.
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
  layer: "ground" | "prop";
}

/** The side of a yard ground's square WebP, px (yard-art.test.ts holds the files to it). */
export const YARD_GROUND_PX = 1024;

/** The ground decal's side in the world, px: 2 world px a texel (yard-art.test.ts pins the density). */
export const YARD_DECAL_PX = 2048;

/** The yard ground of a kind (square WebP of YARD_GROUND_PX with a soft round alpha edge). */
export const YARD_GROUND: Readonly<Partial<Record<SiteKind, string>>> = {
  oilfield: "/sprites/hex/yard-oil.webp",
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

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** The art of `kind`'s yard on this tile, ground first; [] when the tile has no yard or the kind no art. */
export function yardArt(site: TileSite | undefined, kind: SiteKind): YardSprite[] {
  if (!site) return [];
  const r = site.rect;
  const set = site.sets.find((s) => s.kind === kind);
  const silo = kind === "oilfield" && set ? pumpSilo(set.circles, set.anchors.find((a) => a.k === "pump")) : null;
  const out: YardSprite[] = [];
  const ground = YARD_GROUND[kind];
  if (ground) {
    // Centred on the pump (the pad is the picture's middle), else the yard's; kept inside the fence line.
    const i = YARD_FENCE_INSET_PX;
    const d = Math.min(YARD_DECAL_PX, r.w - 2 * i, r.h - 2 * i);
    const cx = silo?.x ?? r.x + r.w / 2;
    const cy = silo?.y ?? r.y + r.h / 2;
    const x = clamp(cx - d / 2, r.x + i, r.x + r.w - i - d);
    const y = clamp(cy - d / 2, r.y + i, r.y + r.h - i - d);
    out.push({ src: ground, x, y, w: d, h: d, layer: "ground" });
  }
  if (silo) {
    const w = PUMPJACK.W;
    const h = Math.round(w * PUMPJACK.ASPECT);
    out.push({ src: PUMPJACK.src, x: silo.x - w / 2, y: silo.y - h / 2, w, h, layer: "prop" });
  }
  return out;
}
