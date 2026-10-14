/**
 * The client's path to a hex tile (docs/HEX_BENCH.md §6, plan §5 HB-2; HW §6.9): a phone generates the tile
 * WITHOUT validateTile (`validate: "none"`: validation is about a quarter of the time, on the median and on the tail)
 * and checks mapHash against world-s1a.ts. That is safe only while generation does not depend on
 * validation — this test holds it in CI (`pnpm test` of packages/shared runs in scripts/ci.sh): every tile
 * of the layout generated without validation is the map the runtime builds (generateMap, validation
 * "basic") — the same hash as world-s1a.ts and the same MapData field by field, the unhashed fields (zones,
 * roads, posts) included. world-s1a.ts against a fresh generation is hex-tile.test.ts (the same check as
 * `node scripts/gen-world-meta.mjs --check`).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateMap } from "../generate.js";
import { mapHash } from "../query.js";
import type { MapData } from "../types.js";
import { generateTile, tileDefOfMapId } from "./tile.js";
import { worldMetaFile } from "./world-meta.js";

test("hex tile, client path: generating without validation gives the shipped map (hash of world-s1a.ts, every field)", () => {
  const meta = worldMetaFile("s1a")!;
  assert.equal(meta.tiles.length, 27);
  for (const t of meta.tiles) {
    const plain = generateTile(tileDefOfMapId(t.mapId)!, { validate: "none" }).map;
    assert.equal(mapHash(plain), t.hash, `${t.mapId}: hash without validation`);
    // generateMap is the runtime's memo (validation "basic"); a structured clone drops any cache a
    // validation pass could have hung on the object, as the MapWorker's postMessage does.
    const runtime = structuredClone(generateMap(t.mapId as MapData["id"]));
    assert.deepStrictEqual(structuredClone(plain), runtime, `${t.mapId}: MapData without validation differs from the runtime's`);
  }
});
