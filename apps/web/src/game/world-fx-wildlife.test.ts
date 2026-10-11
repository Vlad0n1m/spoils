/**
 * Birds flushing out of trees (world-fx-wildlife.ts): which tree a disturbance flushes, cooldowns,
 * the view limit, and the flight of a flock.
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/game/world-fx-wildlife.test.ts
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TREE_CANOPY_MULT, generateMap } from "@extract/shared";
import type { FxParticle } from "./effects";
import { FLOCK, FLUSH, FlockField, FlushPlanner, createWildlifeSystem, treeSpotsOf, type TreeSpot } from "./world-fx-wildlife";

const TREES: TreeSpot[] = [
  { x: 1000, y: 1000, r: 60 },
  { x: 1200, y: 1000, r: 60 },
  { x: 3000, y: 3000, r: 60 },
];
const VIEW = { left: 0, top: 0, w: 4000, h: 4000 };

function birds(n: number): FxParticle[] {
  return Array.from({ length: n }, () => ({ x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, alpha: 1, tint: 0 }));
}

function seq(...xs: number[]) {
  let i = 0;
  return () => xs[i++ % xs.length]!;
}

describe("FlushPlanner", () => {
  it("flushes the nearest tree in reach, after the chance roll", () => {
    const p = new FlushPlanner(TREES, 4096, 4096);
    assert.equal(p.disturb(1150, 1000, 380, 0.5, 0, 0.7, VIEW), -1, "roll failed");
    assert.equal(p.disturb(1150, 1000, 380, 0.5, 0, 0.2, VIEW), 1);
    assert.equal(p.disturb(2000, 2000, 300, 1, 10_000, 0, VIEW), -1, "nothing in reach");
  });

  it("one flock per GLOBAL_GAP_MS, and a flushed tree stays empty for its cooldown", () => {
    const p = new FlushPlanner(TREES, 4096, 4096);
    assert.equal(p.disturb(1000, 1000, 380, 1, 0, 0, VIEW), 0);
    assert.equal(p.disturb(1000, 1000, 380, 1, FLUSH.GLOBAL_GAP_MS - 1, 0, VIEW), -1, "gap");
    // Gap over: the neighbour goes, tree 0 is still on cooldown.
    assert.equal(p.disturb(1000, 1000, 380, 1, FLUSH.GLOBAL_GAP_MS, 0, VIEW), 1);
    assert.equal(p.disturb(1000, 1000, 380, 1, 2 * FLUSH.GLOBAL_GAP_MS, 0, VIEW), -1, "both empty");
    assert.equal(p.disturb(1000, 1000, 380, 1, FLUSH.TREE_COOLDOWN_MS, 0, VIEW), 0, "birds came back");
    p.reset();
    assert.equal(p.disturb(1200, 1000, 380, 1, 0, 0, VIEW), 1);
  });

  it("ignores trees far outside the view", () => {
    const p = new FlushPlanner(TREES, 4096, 4096);
    const view = { left: 2000, top: 2000, w: 800, h: 800 };
    assert.equal(p.disturb(1000, 1000, 380, 1, 0, 0, view), -1);
    assert.equal(p.disturb(3000, 3000, 380, 1, 0, 0, view), 2, "inside the margin");
    assert.equal(new FlushPlanner(TREES, 4096, 4096).disturb(1000, 1000, 380, 1, 0, 0, null), 0, "no view limit");
  });

  it("reads the generated map's tree crowns", () => {
    const map = generateMap("steppe");
    const trees = treeSpotsOf(map);
    assert.ok(trees.length > 50);
    const c = map.circles.find((k) => k.k === "tree")!;
    assert.deepEqual(trees[0], { x: c.x, y: c.y, r: c.r * TREE_CANOPY_MULT });
  });
});

describe("FlockField", () => {
  it("birds leave the crown away from the disturbance, climb, beat their wings and fade out", () => {
    const items = birds(8);
    const f = new FlockField(items);
    f.spawn(500, 500, 60, 0, 5, 0, seq(0.5, 0.2, 0.8, 0.4, 0.6, 0.3));
    assert.equal(f.live, 5);
    assert.ok(items.slice(5).every((p) => p.alpha === 0), "the rest stay parked");
    const spans = new Set<number>();
    let t = 0;
    for (; t < 1000; t += 16) {
      f.step(16, t);
      spans.add(Math.round((items[0]!.scaleY / items[0]!.scaleX) * 100));
    }
    for (const p of items.slice(0, 5)) {
      assert.ok(p.x > 650, `flew east (away): ${p.x}`);
      assert.ok(Math.abs(p.y - 500) < 400);
      assert.ok(p.alpha > 0.9);
      assert.ok(Math.abs(p.scaleX - FLOCK.SCALE) < 1e-6, "climbed to full size");
    }
    assert.ok(spans.size > 5, "wings beat");
    for (; t <= FLOCK.LIFE_MS + 32; t += 16) f.step(16, t);
    assert.equal(f.live, 0);
    assert.ok(items.every((p) => p.alpha === 0));
  });

  it("reuses the oldest bird when the pool is full and clears on demand", () => {
    const items = birds(4);
    const f = new FlockField(items);
    f.spawn(0, 0, 10, 0, 3, 0);
    f.spawn(0, 0, 10, 0, 3, 0);
    assert.equal(f.live, 4);
    f.clear();
    assert.equal(f.live, 0);
    f.step(16, 16);
    assert.ok(items.every((p) => p.alpha === 0));
  });
});

describe("system", () => {
  it("constructs without a DOM and disposes twice", () => {
    const s = createWildlifeSystem();
    s.dispose();
    s.dispose();
  });
});
