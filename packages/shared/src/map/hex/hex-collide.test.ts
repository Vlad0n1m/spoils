/**
 * The hex edge as a primitive of the collision index (docs/HEX_WORLD.md §2.2, map/query.ts HEX_BOUND):
 * on all six edges movement and the client's prediction slide along it, bullets and sight rays stop on
 * it, grenades bounce off it; the walk grid blocks the rim. A map without a shape (the Steppe) keeps
 * its old behaviour.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { PLAYER } from "../../constants.js";
import { SOLID, circleIsFree, hasLineOfSight, moveCircle, raycastSolids, raycastSolidsDDA, resolveCircle } from "../../geometry.js";
import { GRENADE, grenadePath } from "../../items.js";
import { stepMovement } from "../../movement.js";
import { fixtureMap } from "../../testing/fixtures.js";
import { EDGE_SLOTS, TILE, type EdgeSlot } from "../../world-rules.js";
import { HEX_BOUND, buildWalkGrid, getCollisionIndex, mapBound, walkCellOf } from "../query.js";
import type { MapData } from "../types.js";
import { HEX_HALF_PLANES, edgeToXY, hexDepth, xyToEdge } from "./shape.js";

const { CX, CY } = TILE.HEX;

/** An empty hex tile: no solids at all, only the hexagon. */
function emptyTile(): MapData {
  const m = fixtureMap(TILE.SIZE, TILE.SIZE, []);
  m.shape = { kind: "hex", cx: CX, cy: CY, r: TILE.HEX.R, a: TILE.HEX.A };
  return m;
}

const R = PLAYER.RADIUS;
/** Outward unit normal of edge `slot` (HEX_HALF_PLANES are outward, 2R scale). */
function outward(slot: EdgeSlot): { x: number; y: number } {
  const p = HEX_HALF_PLANES[slot]!;
  const l = Math.sqrt(p.nn);
  return { x: p.nx / l, y: p.ny / l };
}

test("hex collide: the index of a shaped map carries the hex bound; the Steppe's does not", () => {
  const m = emptyTile();
  assert.equal(getCollisionIndex(m).bound, HEX_BOUND);
  assert.equal(mapBound(m), HEX_BOUND);
  const steppe = fixtureMap(2048, 2048, []);
  assert.equal(getCollisionIndex(steppe).bound, undefined);
  // Without a bound nothing stops a ray at the hexagon.
  assert.equal(raycastSolids(getCollisionIndex(steppe), 100, 100, 2000, 2000, SOLID.SHOT), Infinity);
});

test("hex collide: walking into each of the six edges stops on it, walking along it slides without jitter", () => {
  const idx = getCollisionIndex(emptyTile());
  for (const slot of EDGE_SLOTS) {
    // Head straight out through the gate centre from 600 px inside.
    const start = edgeToXY(slot, 0, 600);
    const n = outward(slot);
    let x = start.x, y = start.y;
    for (let i = 0; i < 60; i++) ({ x, y } = moveCircle(idx, x, y, R, n.x * 40, n.y * 40));
    assert.ok(hexDepth(x, y) >= R - 1e-6, `slot ${slot}: depth ${hexDepth(x, y)}`);
    assert.ok(hexDepth(x, y) <= R + 1, `slot ${slot}: stopped short at ${hexDepth(x, y)}`);
    assert.ok(!circleIsFree(idx, x + n.x * 4, y + n.y * 4, R), `slot ${slot}: a step further is not free`);
    // Push diagonally into the edge: the tangential part carries on along the edge, the depth stays put.
    const t = { x: -n.y, y: n.x };
    const u0 = xyToEdge(slot, x, y).u;
    const depths: number[] = [];
    for (let i = 0; i < 40; i++) {
      ({ x, y } = moveCircle(idx, x, y, R, (n.x + t.x) * 20, (n.y + t.y) * 20));
      depths.push(hexDepth(x, y));
    }
    const moved = Math.abs(xyToEdge(slot, x, y).u - u0);
    assert.ok(moved > 600, `slot ${slot}: slid ${moved} px along the edge`);
    for (const d of depths.slice(0, 30)) assert.ok(Math.abs(d - R) < 0.01, `slot ${slot}: depth jitter ${d}`);
  }
});

test("hex collide: the client's movement prediction (stepMovement) and resolveCircle keep the body inside on every edge", () => {
  const idx = getCollisionIndex(emptyTile());
  for (const slot of EDGE_SLOTS) {
    const n = outward(slot);
    let p = edgeToXY(slot, 0, 300);
    let roll = { left: 0, cd: 0, dx: 0, dy: 0 };
    for (let i = 0; i < 40; i++) {
      const r = stepMovement(idx, p.x, p.y, roll, { mx: n.x, my: n.y, aim: 0, roll: i === 5, walk: false });
      p = { x: r.x, y: r.y };
      roll = r.roll;
      assert.ok(hexDepth(p.x, p.y) >= R - 1e-6, `slot ${slot} tick ${i}: ${hexDepth(p.x, p.y)}`);
    }
    // A body teleported outside (a bad snapshot) comes back to the nearest inside point.
    const out = edgeToXY(slot, 100, -500);
    const back = resolveCircle(idx, out.x, out.y, R);
    assert.ok(hexDepth(back.x, back.y) >= R - 1e-6);
  }
});

test("hex collide: bullets and sight rays stop on each edge, rays inside are clear", () => {
  const idx = getCollisionIndex(emptyTile());
  for (const slot of EDGE_SLOTS) {
    const a = edgeToXY(slot, 300, 1_000);
    const b = edgeToXY(slot, -200, -1_000);
    for (const t of [raycastSolids(idx, a.x, a.y, b.x, b.y, SOLID.SHOT), raycastSolidsDDA(idx, a.x, a.y, b.x, b.y, SOLID.SIGHT)]) {
      assert.ok(t > 0 && t < 1, `slot ${slot}: t ${t}`);
      const hx = a.x + (b.x - a.x) * t, hy = a.y + (b.y - a.y) * t;
      assert.ok(Math.abs(hexDepth(hx, hy)) < 0.5, `slot ${slot}: hit ${hexDepth(hx, hy)} px from the edge`);
    }
    assert.equal(hasLineOfSight(idx, a.x, a.y, b.x, b.y), false);
    const c = edgeToXY(slot, -900, 200);
    assert.equal(raycastSolids(idx, a.x, a.y, c.x, c.y, SOLID.SHOT), Infinity, "a ray that stays inside");
    assert.equal(hasLineOfSight(idx, a.x, a.y, c.x, c.y), true);
    // A ray from outside is blocked at once.
    assert.equal(raycastSolids(idx, b.x, b.y, a.x, a.y, SOLID.SHOT), 0);
  }
  // Across the whole tile, centre to centre of opposite gates' insides: clear.
  const p = edgeToXY(0, 0, 400), q = edgeToXY(3, 0, 400);
  assert.equal(hasLineOfSight(idx, p.x, p.y, q.x, q.y), true);
});

test("hex collide: a grenade thrown at each edge bounces back inside and rests inside", () => {
  const idx = getCollisionIndex(emptyTile());
  for (const slot of EDGE_SLOTS) {
    const from = edgeToXY(slot, 0, 250);
    const n = outward(slot);
    // Aim out and a little sideways (a slanted hit).
    const ang = Math.atan2(n.y + -n.x * 0.4, n.x + n.y * 0.4);
    const path = grenadePath(idx, from.x, from.y, ang, GRENADE.MAX_PX, { width: TILE.SIZE, height: TILE.SIZE });
    const bounces = path.filter((p) => p.bounce);
    assert.ok(bounces.length >= 1, `slot ${slot}: no bounce`);
    for (const p of path) assert.ok(hexDepth(p.x, p.y) > 0, `slot ${slot}: a path point outside (${hexDepth(p.x, p.y)})`);
    const b = bounces[0]!;
    assert.ok(hexDepth(b.x, b.y) <= GRENADE.WALL_GAP_PX + 1, `slot ${slot}: bounced ${hexDepth(b.x, b.y)} px off the edge`);
    const last = path[path.length - 1]!;
    assert.ok(hexDepth(last.x, last.y) > hexDepth(b.x, b.y), `slot ${slot}: rests back inside`);
  }
});

test("hex collide: the walk grid blocks the rim — no walkable cell within a player's clearance of the edge", () => {
  const m = emptyTile();
  const g = buildWalkGrid(m, getCollisionIndex(m));
  let walkable = 0;
  for (let i = 0; i < g.blocked.length; i++) {
    const x = (i % g.cols) * g.cell + g.cell / 2, y = Math.floor(i / g.cols) * g.cell + g.cell / 2;
    const inside = hexDepth(x, y) >= R + 4;
    assert.equal(g.blocked[i] === 0, inside, `cell ${x},${y}`);
    if (inside) walkable++;
  }
  // ≈ the hexagon's share of the square.
  assert.ok(walkable / g.blocked.length > 0.6 && walkable / g.blocked.length < 0.66, `${walkable / g.blocked.length}`);
  assert.equal(g.blocked[walkCellOf(g, CX, CY)], 0);
  assert.equal(g.blocked[walkCellOf(g, 10, 10)], 1);
});
