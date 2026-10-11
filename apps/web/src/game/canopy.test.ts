/**
 * Canopy wind sway (canopy.ts swayOffset): bounded, downwind, gentler on bushes, livelier in wind,
 * and a gust that rolls across a tree line rather than every crown moving in step.
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/game/canopy.test.ts
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SWAY, swayOffset } from "./canopy";

const o = { x: 0, y: 0 };

/** Peak |offset| and the number of direction changes in x over `secs` seconds. */
function trace(x: number, y: number, wind: number, bush: boolean, secs = 12): { maxX: number; minX: number; maxY: number; turns: number } {
  let maxX = -Infinity;
  let minX = Infinity;
  let maxY = 0;
  let turns = 0;
  let prev = Number.NaN;
  let dir = 0;
  for (let t = 0; t <= secs; t += 1 / 60) {
    swayOffset(x, y, t, wind, bush, o);
    maxX = Math.max(maxX, o.x);
    minX = Math.min(minX, o.x);
    maxY = Math.max(maxY, Math.abs(o.y));
    if (Number.isFinite(prev)) {
      const d = Math.sign(o.x - prev);
      if (d !== 0 && d !== dir) {
        if (dir !== 0) turns++;
        dir = d;
      }
    }
    prev = o.x;
  }
  return { maxX, minX, maxY, turns };
}

describe("canopy sway", () => {
  it("stays within the amplitude and always leans downwind", () => {
    for (const wind of [0, 0.5, 1]) {
      const amp = SWAY.AMP_PX[0] + (SWAY.AMP_PX[1] - SWAY.AMP_PX[0]) * wind;
      const r = trace(1234, 567, wind, false);
      assert.ok(r.maxX <= amp + 1e-9 && r.minX >= 0.2 * amp - 1e-9, `wind ${wind}: ${r.minX}..${r.maxX}`);
      assert.ok(r.maxY <= amp * 0.35 + 1e-9);
    }
    // Out-of-range wind is clamped.
    assert.deepEqual(swayOffset(10, 10, 3, 5, false, { x: 0, y: 0 }), swayOffset(10, 10, 3, 1, false, { x: 0, y: 0 }));
  });

  it("bushes move half as far; the wind makes everything bigger and faster", () => {
    const tree = trace(800, 800, 0.6, false);
    const bush = trace(800, 800, 0.6, true);
    assert.ok(Math.abs(bush.maxX - tree.maxX * SWAY.BUSH) < 0.05);
    const calm = trace(800, 800, 0, false);
    const gale = trace(800, 800, 1, false);
    assert.ok(gale.maxX > calm.maxX * 2);
    assert.ok(gale.turns > calm.turns, `turns ${calm.turns} → ${gale.turns}`);
  });

  it("neighbours move together, far trees out of step (a gust rolls across)", () => {
    const a = { x: 0, y: 0 };
    const b = { x: 0, y: 0 };
    let nearDiff = 0;
    let farDiff = 0;
    for (let t = 0; t < 6; t += 0.1) {
      swayOffset(1000, 1000, t, 0.5, false, a);
      swayOffset(1020, 1000, t, 0.5, false, b);
      nearDiff = Math.max(nearDiff, Math.abs(a.x - b.x));
      swayOffset(1000 + 700, 1000, t, 0.5, false, b);
      farDiff = Math.max(farDiff, Math.abs(a.x - b.x));
    }
    assert.ok(nearDiff < 0.3, `near ${nearDiff}`);
    assert.ok(farDiff > 1, `far ${farDiff}`);
  });
});
