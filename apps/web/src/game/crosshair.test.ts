/**
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/game/crosshair.test.ts
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CROSSHAIR_CURSOR_CLASS,
  TOUCH_CROSSHAIR,
  TouchCrosshair,
  crosshairAlpha,
  lockMarkScale,
  rayToScreenEdge,
  releaseCanvasCursor,
  setCanvasCrosshair,
  touchCrosshairDistance,
} from "./crosshair";

const near = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) < eps;

describe("crosshair", () => {
  it("rayToScreenEdge measures to the inset screen rect", () => {
    assert.ok(near(rayToScreenEdge(500, 300, 0, 1000, 600, 0), 500));
    assert.ok(near(rayToScreenEdge(500, 300, Math.PI, 1000, 600, 0), 500));
    assert.ok(near(rayToScreenEdge(500, 300, Math.PI / 2, 1000, 600, 20), 280));
    assert.ok(near(rayToScreenEdge(500, 300, -Math.PI / 2, 1000, 600, 20), 280));
    // Diagonal: the nearer edge wins (bottom at 300 px down → 300·√2 along the ray).
    assert.ok(near(rayToScreenEdge(500, 300, Math.PI / 4, 1000, 600, 0), 300 * Math.SQRT2));
    assert.equal(rayToScreenEdge(-5, 300, 0, 1000, 600, 0), 0, "outside the rect");
  });

  it("the touch crosshair sits at the weapon range, kept on screen", () => {
    // Range 420 world px at zoom 0.5 = 210 px, the screen allows 500 → 210.
    assert.ok(near(touchCrosshairDistance(420, 0.5, 500, 300, 0, 1000, 600), 210));
    // Sniper range far past the edge → the edge minus the inset.
    assert.ok(near(touchCrosshairDistance(1700, 1, 500, 300, 0, 1000, 600), 500 - TOUCH_CROSSHAIR.EDGE_INSET));
    // No weapon → as far as the screen allows; never closer than MIN_PX.
    assert.ok(near(touchCrosshairDistance(0, 1, 500, 300, Math.PI / 2, 1000, 600), 300 - TOUCH_CROSSHAIR.EDGE_INSET));
    assert.equal(touchCrosshairDistance(10, 1, 500, 300, 0, 1000, 600), TOUCH_CROSSHAIR.MIN_PX);
  });

  it("fades in fast and out slower", () => {
    const up = crosshairAlpha(0, true, 16);
    const down = crosshairAlpha(1, false, 16);
    assert.ok(up > 0 && up < 1);
    assert.ok(1 - down < up, "fading out is slower than fading in");
    let a = 1;
    for (let i = 0; i < 120; i++) a = crosshairAlpha(a, false, 16);
    assert.equal(a, 0, "snaps to 0");
    assert.equal(crosshairAlpha(0.999, true, 16), 1);
  });

  it("toggles the desktop cursor class on the canvas", () => {
    const seen: Array<[string, boolean]> = [];
    const canvas = {
      classList: {
        toggle: (c: string, on?: boolean) => {
          seen.push([c, !!on]);
          return !!on;
        },
      },
    };
    assert.equal(setCanvasCrosshair(canvas, true), true);
    assert.equal(setCanvasCrosshair(canvas, false), false);
    assert.deepEqual(seen, [
      [CROSSHAIR_CURSOR_CLASS, true],
      [CROSSHAIR_CURSOR_CLASS, false],
    ]);
  });
});

describe("releaseCanvasCursor", () => {
  it("empties Pixi's default cursor so its inline style cannot override the crosshair class", () => {
    const cursorStyles: Record<string, unknown> = { default: "inherit", pointer: "pointer" };
    const canvas = { style: { cursor: "inherit" } };
    releaseCanvasCursor({ renderer: { events: { cursorStyles } }, canvas });
    assert.equal(cursorStyles.default, "");
    assert.equal(cursorStyles.pointer, "");
    assert.equal(canvas.style.cursor, "");
  });
});

describe("aim assist target brackets", () => {
  it("pop in large and settle on the target", () => {
    assert.equal(lockMarkScale(0), TOUCH_CROSSHAIR.LOCK_POP_SCALE);
    assert.equal(lockMarkScale(TOUCH_CROSSHAIR.LOCK_POP_MS), 1);
    assert.equal(lockMarkScale(10_000), 1);
    let prev = Infinity;
    for (let t = 0; t <= TOUCH_CROSSHAIR.LOCK_POP_MS; t += 10) {
      const k = lockMarkScale(t);
      assert.ok(k <= prev && k >= 1, `shrinks monotonically (${t} ms)`);
      prev = k;
    }
  });

  it("sit on the locked target while the stick aims, dim until the line is on the body, gone without a lock", () => {
    const ch = new TouchCrosshair();
    const mark = ch.root.children[2]!;
    ch.update(16, true, 400, 300, 0, 200, false, { x: 620, y: 310 });
    assert.equal(mark.visible, true);
    assert.deepEqual([mark.position.x, mark.position.y], [620, 310]);
    assert.equal(mark.alpha, TOUCH_CROSSHAIR.LOCK_PULL_ALPHA, "pulling, not firing yet");
    assert.ok(mark.scale.x > 1, "popping in");
    ch.update(TOUCH_CROSSHAIR.LOCK_POP_MS, true, 400, 300, 0, 200, true, { x: 625, y: 310 });
    assert.equal(mark.alpha, 1, "firing: full");
    assert.equal(mark.scale.x, 1, "settled");
    ch.update(16, true, 400, 300, 0, 200, false, null);
    assert.equal(mark.visible, false, "no target");
    ch.update(16, false, 400, 300, 0, 200, true, { x: 620, y: 310 });
    assert.equal(mark.visible, false, "stick released");
    ch.destroy();
  });
});
