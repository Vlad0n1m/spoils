/**
 * WP-6 bench core (docs/HEX_BENCH.md): the statistics the reports print, the tile list, the hop walk, the
 * crowd slope, and the bench's own check of the property decision HB-2 leans on — generating a tile without
 * validation gives the same map (mapHash equals the shipped world-s1a hash). This file is not in CI (the web
 * `test` script runs ui-numbers only); CI holds the property in packages/shared
 * (src/map/hex/hex-tile-client.test.ts: same hash and the same MapData field by field).
 * Run (from apps/web): ../game-server/node_modules/.bin/tsx --test src/lib/dev/hex-bench.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { gateNeighbours, hexLayout, mapHash, worldMetaFile } from "@extract/shared";
import { HOP_WALK, approxMapBytes, finishTile, genTile, hopPath, layoutMapIds, percentile, roundSummary, summarize, tileCallsInThisRealm, timeTile } from "./hex-bench";
import { slope } from "./hop-proto";

test("percentile is nearest-rank and summarize reports n, mean, p50, p95, min, max", () => {
  const xs = Array.from({ length: 20 }, (_, i) => i + 1); // 1..20
  assert.equal(percentile(xs, 50), 10);
  assert.equal(percentile(xs, 95), 19);
  assert.equal(percentile(xs, 100), 20);
  assert.equal(percentile(xs, 0), 1);
  assert.ok(Number.isNaN(percentile([], 50)));
  const s = summarize([5, 1, 3, 2, 4]);
  assert.deepEqual(s, { n: 5, mean: 3, p50: 3, p95: 5, max: 5, min: 1 });
  assert.deepEqual(roundSummary({ n: 1, mean: 1.234, p50: 2.25, p95: 3.36, max: 4.44, min: 0.04 }), { n: 1, mean: 1.2, p50: 2.3, p95: 3.4, max: 4.4, min: 0 });
});

test("the bench walks every tile of s1a in world-meta order", () => {
  const ids = layoutMapIds();
  assert.equal(ids.length, 27);
  assert.deepEqual(ids, worldMetaFile("s1a")!.tiles.map((t) => t.mapId));
  assert.throws(() => layoutMapIds("nope"), /no world meta/);
});

test("the hop walk crosses real gates only and closes the loop", () => {
  const layout = hexLayout("s1a");
  const keys = HOP_WALK.map((k) => k.replace("/", ","));
  for (let i = 0; i < keys.length; i++) {
    const a = keys[i]!;
    const b = keys[(i + 1) % keys.length]!;
    assert.ok(gateNeighbours(layout, a).includes(b), `${a} → ${b} is not a gate`);
  }
  assert.deepEqual(hopPath(), HOP_WALK.map((k) => `hex/s1a/${k}`));
  // Every tier is on the walk (the hop cost is measured on T1–T4 maps).
  const tiers = new Set(keys.map((k) => layout.byKey.get(k)!.tier));
  assert.deepEqual([...tiers].sort(), [1, 2, 3, 4]);
});

test("generating without validation gives the shipped map: a phone can skip validateTile and check the hash", () => {
  const meta = worldMetaFile("s1a")!;
  for (const t of meta.tiles) {
    const { map, sample } = genTile(t.mapId, "none");
    assert.equal(sample.hashOk, true, `${t.mapId}: hash ${mapHash(map)} vs ${t.hash}`);
    assert.equal(sample.tier, t.tier);
  }
});

test("timeTile reports every phase and the client path keeps the hash", () => {
  const { map, sample } = timeTile("hex/s1a/2/0", "basic");
  assert.equal(sample.hashOk, true);
  assert.equal(sample.validate, "basic");
  for (const k of ["genMs", "hashMs", "finishMs", "totalMs"] as const) assert.ok(sample[k] >= 0, k);
  assert.ok(Math.abs(sample.totalMs - (sample.genMs + sample.hashMs + sample.finishMs)) < 1e-6);
  const bytes = approxMapBytes(map);
  assert.equal(bytes.terrain, map.terrain.byteLength);
  assert.ok(bytes.other > 0);
  assert.throws(() => genTile("hex/s1a/9/9", "none"), /unknown hex tile/);
});

test("the crowd slope is the least-squares cost of one more character", () => {
  assert.equal(slope([0, 8, 16, 32], [1, 2, 3, 5]), 0.125);
  assert.ok(Math.abs(slope([0, 4, 8], [2, 2.5, 2.9]) - 0.1125) < 1e-9);
  assert.ok(Number.isNaN(slope([4], [1])));
  assert.ok(Number.isNaN(slope([3, 3], [1, 2])));
});

test("tile work of this realm is counted: a cold sample taken after it is labelled warm (ColdRun.mainWarmCalls)", () => {
  const n0 = tileCallsInThisRealm();
  const { map } = genTile("hex/s1a/1/0", "none");
  assert.equal(tileCallsInThisRealm(), n0 + 1);
  finishTile(map);
  assert.equal(tileCallsInThisRealm(), n0 + 2);
  timeTile("hex/s1a/1/0", "none");
  assert.equal(tileCallsInThisRealm(), n0 + 4);
  assert.throws(() => genTile("hex/s1a/9/9", "none"));
  assert.equal(tileCallsInThisRealm(), n0 + 4, "an unknown tile does no work");
});
