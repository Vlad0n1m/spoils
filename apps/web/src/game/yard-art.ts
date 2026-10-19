/**
 * Event yard art for the raid (ART-WIRE; HW §6.6, §9): what a tile's yard looks like while its event is on —
 * placed from the tile's MapData.site, pure (no Pixi), so the renderer only loads and draws the list.
 *
 * The renderer is YardLayer in world-events.ts (WP-10): when BattleState.siteKind switches a set on, it draws
 * `yardArt(map.site, kind)`: the `ground` sprite over the generator's GRAVEL / CONCRETE yard (under bodies and
 * loot, over the terrain chunks), the `prop` sprites over it at their solids (under players), and then
 * `yardDecals(map.site, kind)` over the ground (the decals of HW §6.6: the water station's puddles, the crash
 * site's debris trail, the convoy's tire tracks along its road) — both lists in one: `yardScene(map.site, kind)`.
 * Every kind but idle has a ground (art/hex/raw/yard-*.png → public/sprites/hex by scripts/hex-art-wire.py,
 * ART-finish), oil has the pumpjack on top; the idle cycle draws nothing. The scene is in draw order and a decal
 * may be turned (`rot`): mountYardSprites adds a blank sprite per entry to its layer in that order before any
 * texture loads and places each with placeYardSprite once it has one. The raid's YardLayer and the bench
 * /dev/yard-art both draw through it, so the art E2E sees what the raid draws (docs/HEX_WORLD_PLAN.md, WP-10
 * «От ART-WIRE / ART-finish»; yard-layer-guard.test.ts holds both to it, docs/handoff/wp-10-yard-layer.patch).
 * Loading: these are WebP files under /sprites/hex/ (and the map's own /sprites/puddle.png), and the raid's sprite
 * cache (sprite-cache.ts) loads only `/sprites/<SPRITE_NAMES>.png` — so the renderer loads each `src` itself,
 * lazily when the set switches on (`Assets.load<Texture>(src)`, as objectives.ts does for the key tags), not in the
 * warm-up of every raid; until a texture has loaded, the generator's yard shows as it is.
 *
 * A ground is a round decal, not the whole yard (ART-finish, looked at on /dev/yard-art at the raid's zoom): the
 * picture (oil: the sand, oil stains and concrete pad inside the drawn fence, the drawn fence cut away — the
 * generator builds its own with passes where the roads come in, map/hex/site.ts siteBase; the other kinds: their
 * ground drawn edge to edge with no fence) is drawn YARD_DECAL_PX a side centred on the kind's main point (the
 * pump's silo, the crater, the vault, the Chemist's pad; else the yard's middle), 2 world px a texel, and its
 * alpha falls off to nothing at its round edge (baked into the file). The generator's yard stays visible around it
 * at 1 : 1 — gravel, the roads to the yard's node, the fence and its passes. Stretched over the whole yard (4032
 * px, ~3.9 world px a texel, the first hand-off) it was soft next to the 1 : 1 ground, hid the lower half of the
 * fence and the roads at the passes, and its big drawn boulders read as cover they are not.
 * WP-10 had met the same softness on /dev/hex-events with a grain overlay (YARD_GRAIN: the dirt tile multiplied over
 * the stretched picture, plan p. 835); on the merge into hex-world the decal replaced the stretched picture it was for,
 * so the grain went with it (an overlay over the whole yard would cover the 1 : 1 gravel, roads and fence again).
 */
import type { MapCircle, SiteKind, TileSite } from "@extract/shared";

/** The generator's fence runs this far inside the yard rect (map/hex/site.ts siteBase: `rect.x + 32`). */
export const YARD_FENCE_INSET_PX = 32;

export interface YardSprite {
  src: string;
  /** World px: the picture's top-left corner and size before it is turned (props: centred on their solid). */
  x: number;
  y: number;
  w: number;
  h: number;
  /** Radians, clockwise on screen, about the box's centre (tire tracks along the road, the crash trail); none = 0. */
  rot?: number;
  layer: "ground" | "prop";
}

/** The side of a yard ground's square WebP, px (yard-art.test.ts holds the files to it). */
export const YARD_GROUND_PX = 1024;

/** The ground decal's side in the world, px: 2 world px a texel (yard-art.test.ts pins the density). */
export const YARD_DECAL_PX = 2048;

/** The yard ground of each kind (square WebP of YARD_GROUND_PX with a soft round alpha edge). */
export const YARD_GROUND: Readonly<Partial<Record<SiteKind, string>>> = {
  oilfield: "/sprites/hex/yard-oil.webp",
  waterworks: "/sprites/hex/yard-water.webp",
  scrapyard: "/sprites/hex/yard-scrap.webp",
  crash: "/sprites/hex/yard-crash.webp",
  vault: "/sprites/hex/yard-vault.webp",
  lab: "/sprites/hex/yard-lab.webp",
  convoy: "/sprites/hex/yard-convoy.webp",
};

/**
 * The anchor a kind's ground is centred on (its picture is drawn around it: the crater, the vault's floor, the lab's
 * pad); oil centres on the pump's silo, the rest on the yard's middle (the valves' triangle, the wrecks' lattice, the
 * convoy's hub).
 */
const GROUND_ANCHOR: Readonly<Partial<Record<SiteKind, string>>> = { crash: "crash", vault: "vault", lab: "boss" };

/**
 * The pumpjack seen from above (512 × 249 px WebP, the beam along x), drawn over the pump's silo (the oilfield
 * set's solid circle of r 96 next to the `pump` anchor). PUMPJACK.W world px wide: twice the silo, so the frame
 * stands on it and the beam reaches over the pad; the collider stays the generator's.
 */
export const PUMPJACK = { src: "/sprites/hex/prop-pumpjack-top.webp", W: 384, ASPECT: 249 / 512 } as const;

/**
 * The decals of HW §6.6 over a yard's ground (yardDecals):
 * - PUDDLE — the water station's puddles at its valves: the map's own puddle decal (sprites/puddle.png, 192 px,
 *   the one the generator scatters over wet ground), so no new file — it already reads as standing water;
 * - CRASH_DEBRIS — the satellite's skid: a scorched gouge with panel shards (512 px WebP along x, ASPECT = h / w),
 *   in a trail into the crater and one smaller piece at each terminal;
 * - TIRE_TRACKS — the convoy's two heavy tracks (512 × 256 WebP that tiles along x, faded across its width), laid
 *   end to end along convoyPath at 1 world px a texel, as wide as the asphalt (GEN.ROAD_ASPHALT_PX 256).
 */
export const YARD_DECAL = {
  PUDDLE: { src: "/sprites/puddle.png", PX: 192 },
  CRASH_DEBRIS: { src: "/sprites/hex/decal-crash-debris.webp", W: 480, TERMINAL_W: 320, ASPECT: 257 / 512 },
  TIRE_TRACKS: { src: "/sprites/hex/decal-tire-tracks.webp", W: 512, H: 256 },
} as const;

/** The crash trail: its pieces' distances from the crater's centre, world px (the crater itself is the ground's). */
const CRASH_TRAIL_PX = [520, 980] as const;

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

/** A stable 0..1 from a point (the decals' variety must not change between clients or reloads). */
function hash01(x: number, y: number, salt: number): number {
  let h = Math.imul(Math.round(x) ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(Math.round(y) + salt * 0x27d4eb2f, 0xc2b2ae35);
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  return (h >>> 0) / 0x100000000;
}

/** The art of `kind`'s yard on this tile, ground first; [] when the tile has no yard or the kind no art (idle). */
export function yardArt(site: TileSite | undefined, kind: SiteKind): YardSprite[] {
  if (!site) return [];
  const r = site.rect;
  const set = site.sets.find((s) => s.kind === kind);
  const silo = kind === "oilfield" && set ? pumpSilo(set.circles, set.anchors.find((a) => a.k === "pump")) : null;
  const out: YardSprite[] = [];
  const ground = YARD_GROUND[kind];
  if (ground) {
    // Centred on the kind's main point (the pad, the crater, the vault, the lab's pad), else the yard's middle; kept
    // inside the fence line.
    const i = YARD_FENCE_INSET_PX;
    const d = Math.min(YARD_DECAL_PX, r.w - 2 * i, r.h - 2 * i);
    const at = GROUND_ANCHOR[kind];
    const a = at ? set?.anchors.find((x) => x.k === at) : undefined;
    const cx = silo?.x ?? a?.x ?? r.x + r.w / 2;
    const cy = silo?.y ?? a?.y ?? r.y + r.h / 2;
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

/** A box of `w` × `h` centred on (cx, cy), turned `rot`. */
const centred = (src: string, cx: number, cy: number, w: number, h: number, rot: number): YardSprite => ({
  src,
  x: cx - w / 2,
  y: cy - h / 2,
  w,
  h,
  ...(rot ? { rot } : {}),
  layer: "ground",
});

/**
 * The decals of `kind`'s yard (HW §6.6), drawn over its ground in this order (all `ground` layer: under bodies,
 * loot and players): the water station's puddles at its valves, the crash site's debris (a trail into the crater
 * from a direction of its own, a piece at each terminal), the convoy's tire tracks along its whole road, gate to
 * gate. [] for the other kinds and without a yard. Placement is a pure function of the tile (no random state).
 */
export function yardDecals(site: TileSite | undefined, kind: SiteKind): YardSprite[] {
  if (!site) return [];
  const set = site.sets.find((s) => s.kind === kind);
  const out: YardSprite[] = [];
  const r = site.rect;
  const i = YARD_FENCE_INSET_PX;
  const inside = (x: number, y: number, m: number) => x >= r.x + i + m && x <= r.x + r.w - i - m && y >= r.y + i + m && y <= r.y + r.h - i - m;
  if (kind === "waterworks" && set) {
    // One puddle on the yard's side of each valve (its housing stands on the far side), a second beside some.
    const mx = r.x + r.w / 2;
    const my = r.y + r.h / 2;
    const P = YARD_DECAL.PUDDLE;
    for (const v of set.anchors.filter((a) => a.k === "valve")) {
      const dx = mx - v.x;
      const dy = my - v.y;
      const len = Math.hypot(dx, dy) || 1;
      const ux = dx / len;
      const uy = dy / len;
      const s1 = P.PX * (0.85 + 0.3 * hash01(v.x, v.y, 1));
      out.push(centred(P.src, v.x + ux * 150, v.y + uy * 150, s1, s1, 0));
      if (hash01(v.x, v.y, 2) < 0.6) {
        const side = hash01(v.x, v.y, 3) < 0.5 ? 1 : -1;
        const s2 = P.PX * (0.7 + 0.25 * hash01(v.x, v.y, 4));
        out.push(centred(P.src, v.x - uy * side * 210 + ux * 40, v.y + ux * side * 210 + uy * 40, s2, s2, 0));
      }
    }
  } else if (kind === "crash" && set) {
    const D = YARD_DECAL.CRASH_DEBRIS;
    const k = set.anchors.find((a) => a.k === "crash");
    if (k) {
      // The trail comes in from a direction of the tile's own; its pieces point along it.
      const th = hash01(k.x, k.y, 5) * Math.PI * 2;
      const w = D.W;
      const h = Math.round(w * D.ASPECT);
      for (const d of CRASH_TRAIL_PX) {
        const cx = k.x - Math.cos(th) * d;
        const cy = k.y - Math.sin(th) * d;
        if (inside(cx, cy, w / 2)) out.push(centred(D.src, cx, cy, w, h, th));
      }
    }
    for (const t of set.anchors.filter((a) => a.k === "terminal")) {
      const w = D.TERMINAL_W;
      out.push(centred(D.src, t.x, t.y, w, Math.round(w * D.ASPECT), hash01(t.x, t.y, 6) * Math.PI * 2));
    }
  } else if (kind === "convoy") {
    // End to end along every leg of the road; a leg's pieces share its length (within ±25 % of W at 1 texel a world
    // px), a few px of overlap so no seam shows at the joins.
    const T = YARD_DECAL.TIRE_TRACKS;
    const p = site.convoyPath;
    for (let j = 0; j + 3 < p.length; j += 2) {
      const ax = p[j]!;
      const ay = p[j + 1]!;
      const dx = p[j + 2]! - ax;
      const dy = p[j + 3]! - ay;
      const len = Math.hypot(dx, dy);
      if (len < 1) continue;
      const n = Math.max(1, Math.round(len / T.W));
      const piece = len / n;
      const rot = Math.atan2(dy, dx);
      for (let q = 0; q < n; q++) {
        const f = (q + 0.5) / n;
        out.push(centred(T.src, ax + dx * f, ay + dy * f, piece + 4, T.H, rot));
      }
    }
  }
  return out;
}

/** What placeYardSprite sets: a Pixi Sprite fits (no Pixi import here — this module stays pure). */
export interface YardSpriteTarget {
  anchor: { set(x: number, y?: number): void };
  position: { set(x: number, y?: number): void };
  rotation: number;
  width: number;
  height: number;
}

/**
 * Place a sprite of `a` once its texture is in (width and height scale the texture it has): anchored at its
 * centre, at the box's centre, turned `rot`. For an unturned sprite the same as its top-left at (x, y).
 */
export function placeYardSprite(s: YardSpriteTarget, a: YardSprite): void {
  s.anchor.set(0.5);
  s.position.set(a.x + a.w / 2, a.y + a.h / 2);
  s.rotation = a.rot ?? 0;
  s.width = a.w;
  s.height = a.h;
}

/**
 * The whole yard of `kind` in draw order, what the renderer mounts (mountYardSprites): yardArt() — the ground, then
 * the props — and yardDecals() over the ground. [] for idle and without a yard.
 */
export function yardScene(site: TileSite | undefined, kind: SiteKind): YardSprite[] {
  return [...yardArt(site, kind), ...yardDecals(site, kind)];
}

/** A sprite mountYardSprites fills (a Pixi Sprite fits): placed by placeYardSprite once it has its texture. */
export interface YardSpriteView<T> extends YardSpriteTarget {
  texture: T;
  readonly destroyed: boolean;
}

/** The yard's two layers (YardLayer's `ground` and `props` containers; Pixi Containers fit). */
export interface YardLayers<S> {
  ground: { addChild(s: S): unknown };
  prop: { addChild(s: S): unknown };
}

/**
 * Draw `list` (yardScene) into `layers`: a blank sprite for every entry (`make`, Sprite(Texture.EMPTY) in Pixi), added
 * to its layer now, in the list's order — so the draw order is the list's whichever texture arrives first (a 130 KB
 * ground loaded after a puddle would otherwise lie over it). When an entry's texture is in (`load`: Assets.load) and
 * `live()` still holds (the same map and kind, the layer not disposed) and the sprite is not destroyed, the sprite gets
 * it and is placed by placeYardSprite (anchored at its centre, turned `rot`). A texture that fails leaves its sprite
 * blank: the generator's yard shows through. The sprites are in their layers when this returns its promise, which
 * settles once every load has, with what was set (`loaded`) and what failed.
 */
export function mountYardSprites<S extends YardSpriteView<unknown>>(
  list: readonly YardSprite[],
  layers: YardLayers<NoInfer<S>>,
  make: () => S,
  load: (src: string) => Promise<S["texture"]>,
  live: () => boolean = () => true,
): Promise<{ sprites: S[]; loaded: number; failed: number }> {
  const sprites = list.map((a) => {
    const s = make();
    (a.layer === "ground" ? layers.ground : layers.prop).addChild(s);
    return s;
  });
  let loaded = 0;
  let failed = 0;
  const one = (a: YardSprite, s: S) =>
    Promise.resolve()
      .then(() => load(a.src))
      .then(
        (t) => {
          if (!live() || s.destroyed) return;
          s.texture = t;
          placeYardSprite(s, a);
          loaded++;
        },
        () => {
          failed++;
        },
      );
  return Promise.all(list.map((a, i) => one(a, sprites[i]!))).then(() => ({ sprites, loaded, failed }));
}
