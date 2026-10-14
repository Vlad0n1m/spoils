/**
 * Biomes of hex tiles (docs/HEX_WORLD.md §6.3, GEN.BIOMES): the ground between the woods, the forest
 * share (before zones, roads and the yard carve it), the river chance and the POI weights (recipe.ts).
 * And the RIM: every terrain cell whose centre is outside the playable hexagon is TERRAIN.RIM, a water
 * cell that is not wholly inside is RIM too (a MOVE water rect never crosses the hex edge), and the
 * road mask is cleared under the rim.
 */
import type { Rng } from "../../rng.js";
import { GEN, type Biome } from "../../world-rules.js";
import type { GenCtx } from "../context.js";
import { ROAD_MASK } from "../terrain.js";
import { TERRAIN } from "../types.js";
import { hexCellInside, hexDepth } from "./shape.js";

/** Open ground of a biome (badlands are bare dirt; everything else grass). */
export const BIOME_OPEN: Readonly<Record<Biome, number>> = {
  farmland: TERRAIN.GRASS,
  steppe: TERRAIN.GRASS,
  forest: TERRAIN.GRASS,
  badlands: TERRAIN.DIRT,
  industrial: TERRAIN.GRASS,
};

/** Forest band along the hex edge (cells) and its bias: spawns and arrivals start in some cover, like the Steppe's edge band. */
const EDGE_BAND_CELLS = 12;
const EDGE_BIAS = 0.3;

/** Forest by biome (GEN.BIOMES[b].forest of the hexagon's cells), RIM outside the hexagon. */
export function paintTileForest(ctx: GenCtx, biome: Biome, rng: Rng): void {
  const t = ctx.terrain;
  const cell = t.cell;
  t.fillForest(rng, GEN.BIOMES[biome].forest, EDGE_BAND_CELLS, EDGE_BIAS, {
    inside: (c, r) => hexCellInside(c, r, cell),
    edgeCells: (c, r) => Math.floor(hexDepth(c * cell + cell / 2, r * cell + cell / 2) / cell),
    open: BIOME_OPEN[biome],
  });
}

/** Is the whole terrain cell (col, row) inside the hexagon (all four corners)? */
export function cellWhollyInside(col: number, row: number, cell: number): boolean {
  const x0 = col * cell, y0 = row * cell, x1 = x0 + cell, y1 = y0 + cell;
  return hexDepth(x0, y0) >= 0 && hexDepth(x1, y0) >= 0 && hexDepth(x0, y1) >= 0 && hexDepth(x1, y1) >= 0;
}

/**
 * Re-apply the rim after painting (roads, the river and the yard paint up to the edge and beyond):
 * cells with their centre outside become RIM, water not wholly inside becomes RIM, no road mask
 * under the rim. Idempotent.
 */
export function applyRim(ctx: GenCtx): void {
  const t = ctx.terrain;
  for (let r = 0; r < t.rows; r++) {
    for (let c = 0; c < t.cols; c++) {
      const i = r * t.cols + c;
      if (!hexCellInside(c, r, t.cell) || (t.data[i] === TERRAIN.WATER && !cellWhollyInside(c, r, t.cell))) {
        t.data[i] = TERRAIN.RIM;
        t.roadMask[i] = ROAD_MASK.NONE;
      }
    }
  }
}
