/**
 * clearDrawn (gfx-clear.ts): an empty Graphics is left alone, a drawn one is cleared.
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/game/gfx-clear.test.ts
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Graphics } from "pixi.js";
import { clearDrawn } from "./gfx-clear";

describe("clearDrawn", () => {
  it("does not touch an empty Graphics (no context update, so no draw-list rebuild)", () => {
    const g = new Graphics();
    let updates = 0;
    g.context.on("update", () => updates++);
    assert.equal(clearDrawn(g), g);
    assert.equal(updates, 0);
    g.destroy();
  });

  it("clears a Graphics that holds a shape", () => {
    const g = new Graphics();
    g.circle(0, 0, 10).fill(0xffffff);
    assert.ok(g.context.instructions.length > 0);
    let updates = 0;
    g.context.on("update", () => updates++);
    clearDrawn(g);
    assert.equal(g.context.instructions.length, 0);
    assert.equal(updates, 1);
    g.destroy();
  });
});
