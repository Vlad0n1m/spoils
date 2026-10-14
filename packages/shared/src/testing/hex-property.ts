/**
 * Property set of the hex tile generator (docs/HEX_WORLD.md §6.8): GEN.VALIDATE_SEEDS seeds per tier
 * (HEX_TILE_SEEDS overrides for a quick run), each seed on the next layout tile of that tier (so every
 * gate configuration of the tier comes up), validateTile in full — every building set of the yard
 * switched on and flooded — and the generation time (generateTile without validation; the CPU time
 * of the process, so parallel test files do not inflate it) with p95 under GEN.GEN_P95_NODE_MS. One file per tier so node --test runs
 * them in parallel. Test-only (src/testing/** is out of the build).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { hexLayout } from "../map/hex/layout.js";
import { generateTile, tileDef, validateTile } from "../map/hex/tile.js";
import { GEN, type TileTier } from "../world-rules.js";

/** Seeds of the property set start here (the layout's own tile seeds are FNV values, far from it). */
export const PROPERTY_SEED_BASE = 100_000;

export function tilePropertyTest(tier: TileTier): void {
  const seeds = Number(process.env.HEX_TILE_SEEDS ?? GEN.VALIDATE_SEEDS);
  test(`hex tiles T${tier}: validateTile on ${seeds} seeds × every yard set, p95 generation < ${GEN.GEN_P95_NODE_MS} ms`, () => {
    const layout = hexLayout();
    const tiles = layout.tiles.filter((t) => t.tier === tier);
    assert.ok(tiles.length > 0);
    const failures: string[] = [];
    const times: number[] = [];
    // One untimed tile first: the JIT compiles the generator on it (a server warms up once per process),
    // and a quick run (HEX_TILE_SEEDS=20, where p95 is the slowest tile) must not time the compiler.
    generateTile(tileDef(layout, tiles[0]!.key, PROPERTY_SEED_BASE - 1), { strict: false, validate: "none" });
    for (let i = 0; i < seeds; i++) {
      const t = tiles[i % tiles.length]!;
      const seed = PROPERTY_SEED_BASE + i;
      const def = tileDef(layout, t.key, seed);
      // CPU time of this process, not wall time: four tier files run in parallel with the rest of the
      // suite, and wall time would measure the neighbours.
      const c0 = process.cpuUsage();
      const { map } = generateTile(def, { strict: false, validate: "none" });
      const c = process.cpuUsage(c0);
      times.push((c.user + c.system) / 1e3);
      const { errors } = validateTile(map, { expectZones: GEN.RECIPES[tier].zones.length });
      if (errors.length > 0) failures.push(`${t.key} seed ${seed}: ${errors.slice(0, 4).join("; ")}${errors.length > 4 ? ` (+${errors.length - 4})` : ""}`);
    }
    times.sort((a, b) => a - b);
    const p95 = times[Math.min(times.length - 1, Math.floor(times.length * 0.95))]!;
    console.log(`[hex T${tier}] ${seeds} tiles: generation p50 ${times[Math.floor(times.length / 2)]!.toFixed(0)} / p95 ${p95.toFixed(0)} / max ${times[times.length - 1]!.toFixed(0)} ms`);
    assert.deepEqual(failures, []);
    assert.ok(p95 < GEN.GEN_P95_NODE_MS, `p95 ${p95.toFixed(0)} ms`);
  });
}
