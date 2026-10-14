/**
 * The MapWorker path (docs/HEX_WORLD.md §6.9): a tile map built in the worker reaches the main thread as a
 * structured clone. The clone must equal the main-thread build (same hash, same collision answers), and it
 * must carry the lock / site collision overlay — that overlay lives in module WeakMaps keyed by the
 * MapData object, so the worker's install never crosses; adoptWorkerMap installs it on the clone.
 * Run (from apps/web): ../game-server/node_modules/.bin/tsx --test src/game/map-worker.test.ts
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getCollisionIndex, hasLockOverlay, hasSiteOverlay, lockOverlay, mapHash, siteOverlay, type MapData } from "@extract/shared";
import { buildTileMap } from "./map-build";
import { adoptWorkerMap } from "./map-worker";

/** What postMessage does to the map (the terrain buffer is transferred, the rest cloned). */
function overTheWire(m: MapData): MapData {
  return structuredClone(m);
}

/** A tile with an event yard (T2–T4 have one, HW §6.6) and, if the generator placed any, locked rooms. */
function yardTile(): MapData {
  for (const id of ["hex/s1a/2/0", "hex/s1a/2/-1", "hex/s1a/0/2", "hex/s1a/3/-3", "hex/s1a/1/1"]) {
    const m = buildTileMap(id);
    if (siteOverlay(m).rects.length > 0 || lockOverlay(m).rects.length > 0) return m;
  }
  throw new Error("no tile with a yard or locked rooms among the probes");
}

const overlayOn = (m: MapData): boolean => {
  const idx = getCollisionIndex(m);
  return lockOverlay(m).rects.length > 0 ? hasLockOverlay(idx, m) : hasSiteOverlay(idx, m);
};

describe("map worker path (HW §6.9)", () => {
  it("a clone without adoptWorkerMap has no lock / site overlay (the bug this guards)", () => {
    const main = yardTile();
    assert.ok(overlayOn(main), "the main-thread build installs the overlay");
    const clone = overTheWire(main);
    assert.equal(overlayOn(clone), false);
  });

  it("adoptWorkerMap gives the clone the same overlay, hash and collision answers as the main-thread build", () => {
    const main = yardTile();
    const clone = adoptWorkerMap(overTheWire(main));
    assert.ok(overlayOn(clone));
    assert.equal(mapHash(clone), mapHash(main));
    const a = getCollisionIndex(main);
    const b = getCollisionIndex(clone);
    assert.equal(b.rects.length, a.rects.length);
    assert.equal(b.circles.length, a.circles.length);
    assert.deepEqual(Array.from(b.rectFlags), Array.from(a.rectFlags));
    assert.deepEqual(Array.from(b.circleFlags), Array.from(a.circleFlags));
  });

  it("adopting twice changes nothing (installLockOverlay is idempotent)", () => {
    const clone = adoptWorkerMap(overTheWire(yardTile()));
    const before = getCollisionIndex(clone);
    adoptWorkerMap(clone);
    assert.equal(getCollisionIndex(clone), before);
  });
});
