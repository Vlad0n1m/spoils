/**
 * The rim of a hex tile outside its hexagon (docs/HEX_WORLD.md §6.9: «одна заливка кромки (скалы или обрыв
 * по биому)»). The chunks wholly outside the hexagon are never baked (ground-chunks.ts hexChunkSkip); this
 * draws what shows there instead, once per map, as one Graphics under the chunks:
 *   - `cliff` (steppe, forest, badlands): the biome's rock colour, a sunlit lip on the hex edge and rows of
 *     boulders just outside it, so the edge reads as a rock wall;
 *   - `drop` (farmland, industrial): a lip, then bands that darken outward — a ravine / pit going down.
 * Deterministic from the map seed (the same tile looks the same on every client). Pure parts (rimStyle,
 * hexRing, rimBoulders) are tested in hex-client.test.ts.
 */
import { Graphics } from "pixi.js";
import type { MapData, TileInfo, TileShape } from "@extract/shared";

export type RimKind = "cliff" | "drop";

export interface RimStyle {
  kind: RimKind;
  /** Fill of the whole rim. */
  base: number;
  /** The lip along the hex edge (sunlit rock / the ravine's crest). */
  lip: number;
  /** Boulders (cliff) or the deep end of the drop. */
  accent: number;
}

const STYLES: Readonly<Record<TileInfo["biome"], RimStyle>> = {
  farmland: { kind: "drop", base: 0x2a2318, lip: 0x6b5a3c, accent: 0x0d0b08 },
  steppe: { kind: "cliff", base: 0x3a3226, lip: 0x9a8862, accent: 0x5e5340 },
  forest: { kind: "cliff", base: 0x232a1e, lip: 0x58664a, accent: 0x3a4430 },
  badlands: { kind: "cliff", base: 0x3e2419, lip: 0xa8643f, accent: 0x6e3c26 },
  industrial: { kind: "drop", base: 0x1d1e21, lip: 0x6a6d74, accent: 0x060607 },
};

/** The rim look of a biome (unknown → steppe cliffs). */
export function rimStyle(biome: string | undefined): RimStyle {
  return (biome && STYLES[biome as TileInfo["biome"]]) || STYLES.steppe;
}

/** The six vertices of the flat-top hexagon pushed `out` px beyond the edges (apothem + out). */
export function hexRing(shape: TileShape, out: number): Array<{ x: number; y: number }> {
  const k = (shape.a + out) / shape.a;
  const pts: Array<{ x: number; y: number }> = [];
  for (let i = 0; i < 6; i++) {
    const ang = (Math.PI / 3) * i;
    pts.push({ x: shape.cx + Math.cos(ang) * shape.r * k, y: shape.cy + Math.sin(ang) * shape.r * k });
  }
  return pts;
}

/** mulberry32: a small seeded PRNG (the rim must not differ between clients). */
function rng(seed: number): () => number {
  let a = seed >>> 0 || 0x9e3779b9;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface Boulder {
  x: number;
  y: number;
  r: number;
  /** 0..1 shade: 0 = the accent, 1 = the lip. */
  shade: number;
}

/**
 * Boulders along the outside of every hex edge for a `cliff` rim: two rows (60–200 px and 220–420 px out),
 * one about every `step` px of edge, radius 40–120 px. Deterministic from `seed`.
 */
export function rimBoulders(shape: TileShape, seed: number, step = 260): Boulder[] {
  const rand = rng(seed);
  const inner = hexRing(shape, 0);
  const out: Boulder[] = [];
  for (let e = 0; e < 6; e++) {
    const a = inner[e]!;
    const b = inner[(e + 1) % 6]!;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    // Outward normal of the edge (away from the centre).
    const mx = (a.x + b.x) / 2 - shape.cx;
    const my = (a.y + b.y) / 2 - shape.cy;
    const ml = Math.hypot(mx, my) || 1;
    const nx = mx / ml;
    const ny = my / ml;
    const n = Math.max(1, Math.floor(len / step));
    for (const [lo, hi] of [[60, 200], [220, 420]] as const) {
      for (let i = 0; i < n; i++) {
        const t = (i + 0.2 + rand() * 0.6) / n;
        const d = lo + rand() * (hi - lo);
        out.push({ x: a.x + (b.x - a.x) * t + nx * d, y: a.y + (b.y - a.y) * t + ny * d, r: 40 + rand() * 80, shade: rand() });
      }
    }
  }
  return out;
}

function mix(c0: number, c1: number, t: number): number {
  const r = Math.round(((c0 >> 16) & 255) * (1 - t) + ((c1 >> 16) & 255) * t);
  const g = Math.round(((c0 >> 8) & 255) * (1 - t) + ((c1 >> 8) & 255) * t);
  const b = Math.round((c0 & 255) * (1 - t) + (c1 & 255) * t);
  return (r << 16) | (g << 8) | b;
}

/** One Graphics with the rim of a hex map (the whole map rect, the hexagon's inside is covered by chunks). */
export function drawHexRim(map: MapData): Graphics {
  const g = new Graphics();
  const shape = map.shape;
  const st = rimStyle(map.tile?.biome);
  g.rect(0, 0, map.width, map.height).fill(st.base);
  if (!shape) return g;
  const poly = (out: number) => hexRing(shape, out).flatMap((p) => [p.x, p.y]);
  if (st.kind === "drop") {
    // Darker and darker away from the edge: the ground falls away.
    for (let k = 5; k >= 0; k--) g.poly(poly(80 + k * 90)).stroke({ width: 90, color: st.accent, alpha: 0.12 + 0.11 * k });
  } else {
    for (const b of rimBoulders(shape, map.seed)) g.circle(b.x, b.y, b.r).fill(mix(st.accent, st.lip, b.shade * 0.7));
  }
  // The lip: a bright crest right on the hex edge.
  g.poly(poly(14)).stroke({ width: 28, color: st.lip, alpha: 0.85 });
  return g;
}
