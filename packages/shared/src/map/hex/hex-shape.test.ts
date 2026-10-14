import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { WORLD } from "../../constants.js";
import { mulberry32 } from "../../rng.js";
import { EDGE_SLOTS, GATE, GEN, TILE, type EdgeSlot } from "../../world-rules.js";
import {
  HEX_DEPTH_DIV, HEX_EDGE_FRAMES, HEX_EDGE_LIMIT, HEX_HALF_PLANES, HEX_VERTICES, clampToTile, edgeToXY, hexCellInside, hexChunkOutside,
  hexDepth, hexEdgeDepth, hexGateCentre, hexNearestEdge, hexReflect, hexSegmentExit, inHex, xyToEdge,
} from "./shape.js";

const { CX, CY, R, A } = TILE.HEX;
const H = R / 2;

test("hex shape: vertices x 40 / 16 344 at y 8 192, edges N / S at y 1 132 / 15 252 (HW §2.1)", () => {
  assert.deepEqual(HEX_VERTICES[4], { x: 40, y: 8_192 });
  assert.deepEqual(HEX_VERTICES[1], { x: 16_344, y: 8_192 });
  assert.equal(HEX_VERTICES[0]!.y, 1_132);
  assert.equal(HEX_VERTICES[5]!.y, 1_132);
  assert.equal(HEX_VERTICES[2]!.y, 15_252);
  assert.equal(HEX_VERTICES[3]!.y, 15_252);
  for (const v of HEX_VERTICES) {
    assert.ok(Number.isInteger(v.x) && Number.isInteger(v.y));
    assert.ok(inHex(v.x, v.y));
    assert.equal(hexDepth(v.x, v.y), 0);
  }
  assert.equal(HEX_DEPTH_DIV, 16_304);
  assert.equal(HEX_EDGE_LIMIT, 2 * A * R);
  // The centre is A deep from every edge.
  assert.equal(hexDepth(CX, CY), A);
  for (const s of EDGE_SLOTS) assert.equal(hexEdgeDepth(s, CX, CY), A);
});

test("hex shape: gate centres are the middles of the edges, (u, v) = (0, 0) of each edge frame (HW §2.2 slot table)", () => {
  for (const e of TILE.EDGES) {
    const slot = e.slot as EdgeSlot;
    assert.deepEqual(hexGateCentre(slot), { x: e.gateX, y: e.gateY }, `slot ${slot}`);
    assert.deepEqual(edgeToXY(slot, 0, 0), { x: e.gateX, y: e.gateY });
    assert.deepEqual(xyToEdge(slot, e.gateX, e.gateY), { u: 0, v: 0 });
    // u runs clockwise: −R/2 is the previous vertex, +R/2 the next one.
    assert.deepEqual(edgeToXY(slot, -H, 0), HEX_VERTICES[(slot + 5) % 6]);
    assert.deepEqual(edgeToXY(slot, H, 0), HEX_VERTICES[slot]);
    // On the boundary: inside, depth 0; two pixels outward is outside.
    assert.ok(inHex(e.gateX, e.gateY));
    assert.equal(hexDepth(e.gateX, e.gateY), 0);
    assert.equal(hexEdgeDepth(slot, e.gateX, e.gateY), 0);
    const out = edgeToXY(slot, 0, -2);
    assert.equal(inHex(out.x, out.y), false);
    // The nearest edge of a point just inside a gate is that gate's edge.
    const inside = edgeToXY(slot, 300, 50);
    assert.equal(hexNearestEdge(inside.x, inside.y), slot);
  }
});

test("hex shape: frames are integer numerators over R — t ⟂ n, |t| = |n| ≈ R, n points inward", () => {
  for (const f of HEX_EDGE_FRAMES) {
    for (const v of [f.gx, f.gy, f.tx, f.ty, f.nx, f.ny, f.ll]) assert.ok(Number.isInteger(v));
    assert.equal(f.tx * f.nx + f.ty * f.ny, 0);
    assert.equal(f.nx * f.nx + f.ny * f.ny, f.ll);
    assert.ok(Math.abs(f.ll / (R * R) - 1) < 1e-4, `slot ${f.slot}: |t| ≈ R`);
    if (f.slot === 0 || f.slot === 3) assert.equal(f.ll, R * R);
    assert.ok(f.nx * (CX - f.gx) + f.ny * (CY - f.gy) > 0, `slot ${f.slot}: n inward`);
    // The half-plane normal is −2n: 2R long to 0.002 %.
    const p = HEX_HALF_PLANES[f.slot]!;
    assert.deepEqual([p.nx, p.ny], [-2 * f.nx, -2 * f.ny]);
    assert.ok(Math.abs(Math.sqrt(p.nn) / HEX_DEPTH_DIV - 1) < 3e-5);
  }
});

test("hex shape: inHex and hexDepth — integers only, the depth is the smallest edge depth", () => {
  const rnd = mulberry32(14_10);
  for (let i = 0; i < 20_000; i++) {
    const x = Math.floor(rnd() * TILE.SIZE);
    const y = Math.floor(rnd() * TILE.SIZE);
    const d = hexDepth(x, y);
    assert.equal(inHex(x, y), d >= 0, `${x},${y}`);
    assert.equal(d, Math.min(...EDGE_SLOTS.map((s) => hexEdgeDepth(s, x, y))));
    // The integer test of HW §2.2, verbatim.
    const dx = Math.abs(x - 8_192);
    const dy = Math.abs(y - 8_192);
    assert.equal(inHex(x, y), dy <= A && 2 * A * dx + R * dy <= 2 * A * R);
    // Depth = the true distance to the nearest edge within 0.002 % (the 2R scale): < 0.2 px over the whole tile.
    if (d >= 0) {
      const trueDist = Math.min(...HEX_HALF_PLANES.map((p) => (HEX_EDGE_LIMIT - (p.nx * (x - CX) + p.ny * (y - CY))) / Math.sqrt(p.nn)));
      assert.ok(Math.abs(trueDist - d) <= 2e-5 * d + 1e-9, `${x},${y}: ${trueDist} vs ${d}`);
    }
  }
  assert.equal(inHex(Number.NaN, CY), false);
  assert.equal(inHex(CX, Number.POSITIVE_INFINITY), false);
});

test("hex shape: (u, v) → (x, y) → (u, v) within 1 px; v is the depth from that edge", () => {
  for (const slot of EDGE_SLOTS) {
    for (let u = -H; u <= H; u += 97) {
      for (let v = 0; v <= 2 * A; v += 211) {
        const p = edgeToXY(slot, u, v);
        assert.ok(Number.isInteger(p.x) && Number.isInteger(p.y));
        const back = xyToEdge(slot, p.x, p.y);
        assert.ok(Math.abs(back.u - u) <= 1 && Math.abs(back.v - v) <= 1, `slot ${slot} (${u}, ${v}) → (${back.u}, ${back.v})`);
        // v and the depth from that edge agree to the pixel rounding plus 0.004 % (|t|² vs R² on slanted edges).
        assert.ok(Math.abs(hexEdgeDepth(slot, p.x, p.y) - v) <= 0.75 + 4e-5 * v, `slot ${slot} depth at v ${v}`);
      }
    }
  }
  // And the other way round for whole pixels anywhere in the square.
  const rnd = mulberry32(7);
  for (let i = 0; i < 5_000; i++) {
    const slot = EDGE_SLOTS[i % 6]!;
    const x = Math.floor(rnd() * TILE.SIZE);
    const y = Math.floor(rnd() * TILE.SIZE);
    const e = xyToEdge(slot, x, y);
    const p = edgeToXY(slot, e.u, e.v);
    assert.ok(Math.abs(p.x - x) <= 1 && Math.abs(p.y - y) <= 1, `slot ${slot} ${x},${y}`);
  }
});

test("hex shape: the six edges are the same up to a rotation — gate geometry in (u, v) fits every edge (HW §7.1)", () => {
  const { HALF_U, V } = GATE.CORRIDOR;
  const { U_MAX, V_MIN, V_MAX } = GATE.ARRIVALS;
  for (const slot of EDGE_SLOTS) {
    // The corridor (from the edge itself, v 0) and the arrival band are inside the hex, and the depth there is v:
    // the gate edge is the nearest one (to the pixel a rounded point of the edge may sit on either side).
    for (const [u, v] of [[-HALF_U, 0], [HALF_U, 0], [-HALF_U, V], [HALF_U, V], [-U_MAX, V_MIN], [U_MAX, V_MIN], [-U_MAX, V_MAX], [U_MAX, V_MAX]] as const) {
      const p = edgeToXY(slot, u, v);
      if (v > 0) assert.ok(inHex(p.x, p.y), `slot ${slot} (${u}, ${v})`);
      assert.ok(Math.abs(hexDepth(p.x, p.y) - v) <= 1, `slot ${slot} (${u}, ${v}) depth ${hexDepth(p.x, p.y)}`);
    }
    // The arrival band leaves ≥ 2 000 px along the edge to the vertex.
    assert.ok(H - U_MAX >= 2_000);
    // The gate half-circle (r GATE.R, inside the hex) holds a party: its far point is GATE.R deep.
    const far = edgeToXY(slot, 0, GATE.R);
    assert.ok(Math.abs(hexDepth(far.x, far.y) - GATE.R) <= 1);
  }
  // The same (u, v) on two edges is the same distance from their gate centres.
  for (const [u, v] of [[384, 1_536], [-2_000, 600], [1_234, 4_321]] as const) {
    const dist = EDGE_SLOTS.map((s) => {
      const p = edgeToXY(s, u, v);
      const g = hexGateCentre(s);
      return Math.hypot(p.x - g.x, p.y - g.y);
    });
    for (const d of dist) assert.ok(Math.abs(d - dist[0]!) <= 1.5, `(${u}, ${v}): ${dist.join(" ")}`);
  }
});

test("hex shape: clampToTile keeps a circle of radius r inside and is the identity deeper than r", () => {
  const rnd = mulberry32(2026);
  for (let i = 0; i < 20_000; i++) {
    const x = -20_000 + rnd() * 56_000;
    const y = -20_000 + rnd() * 56_000;
    const r = i % 3 === 0 ? 0 : 1 + rnd() * 400;
    const c = clampToTile(x, y, r);
    assert.ok(hexDepth(c.x, c.y) >= r - 1e-6, `(${x}, ${y}) r ${r} → depth ${hexDepth(c.x, c.y)}`);
    const again = clampToTile(c.x, c.y, r);
    assert.ok(Math.abs(again.x - c.x) < 1e-6 && Math.abs(again.y - c.y) < 1e-6, "idempotent");
    if (hexDepth(x, y) >= r) assert.deepEqual(c, { x, y });
  }
  // Near one edge only the normal part moves: u stays, the depth becomes exactly r.
  for (const slot of EDGE_SLOTS) {
    const p = edgeToXY(slot, 1_000, 3);
    const before = xyToEdge(slot, p.x, p.y);
    const c = clampToTile(p.x, p.y, 24);
    const after = xyToEdge(slot, c.x, c.y);
    assert.ok(Math.abs(after.u - before.u) < 1e-6, `slot ${slot} u`);
    assert.ok(Math.abs(hexEdgeDepth(slot, c.x, c.y) - 24) < 1e-6, `slot ${slot} depth`);
  }
  assert.deepEqual(clampToTile(Number.NaN, 5, 10), { x: CX, y: CY });
  // r is capped below the apothem: the result is still a point of the hexagon.
  const big = clampToTile(0, 0, 1e9);
  assert.ok(inHex(big.x, big.y));
});

test("hex shape: a body sliding along any edge does not jitter (clampToTile every input)", () => {
  const r = 24;
  const step = 6.4;
  for (const slot of EDGE_SLOTS) {
    const f = HEX_EDGE_FRAMES[slot]!;
    // Mostly along the edge, a bit outward: unit (t − 0.35 n).
    const mx = f.tx - 0.35 * f.nx;
    const my = f.ty - 0.35 * f.ny;
    const len = Math.hypot(mx, my);
    let p = edgeToXY(slot, -2_000, r + 40);
    const us: number[] = [];
    const depths: number[] = [];
    for (let i = 0; i < 600; i++) {
      p = clampToTile(p.x + (mx / len) * step, p.y + (my / len) * step, r);
      us.push(xyToEdge(slot, p.x, p.y).u);
      depths.push(hexEdgeDepth(slot, p.x, p.y));
    }
    const contact = depths.findIndex((d) => Math.abs(d - r) < 1e-6);
    assert.ok(contact > 0 && contact < 50, `slot ${slot}: reached the edge`);
    const du = us.slice(contact + 1).map((u, i) => u - us[contact + i]!);
    for (const d of depths.slice(contact)) assert.ok(Math.abs(d - r) < 1e-6, `slot ${slot}: depth ${d}`);
    for (const d of du) assert.ok(d > 0 && Math.abs(d - du[0]!) < 1e-6, `slot ${slot}: steady slide ${d} vs ${du[0]}`);
    assert.ok(us[us.length - 1]! < H, "still on the edge, not at the vertex");
  }
});

test("hex shape: pushed into a corner, a body settles inside without jitter", () => {
  const r = 24;
  for (const k of EDGE_SLOTS) {
    const v = HEX_VERTICES[k]!;
    const ox = v.x - CX;
    const oy = v.y - CY;
    const len = Math.hypot(ox, oy);
    let p = { x: CX + ox * 0.9, y: CY + oy * 0.9 };
    let last = p;
    for (let i = 0; i < 300; i++) {
      last = p;
      p = clampToTile(p.x + (ox / len) * 6.4, p.y + (oy / len) * 6.4, r);
      assert.ok(hexDepth(p.x, p.y) >= r - 1e-6);
    }
    assert.ok(Math.hypot(p.x - last.x, p.y - last.y) < 1e-6, `corner ${k} settled`);
    // It settles on the vertex of the hexagon inset by r: depth r from both edges of the corner.
    const iv = insetVertex(k, r);
    assert.ok(Math.hypot(p.x - iv.x, p.y - iv.y) < 1e-6, `corner ${k} on the inset vertex`);
    assert.ok(Math.abs(hexEdgeDepth(k, p.x, p.y) - r) < 1e-6 && Math.abs(hexEdgeDepth(((k + 1) % 6) as EdgeSlot, p.x, p.y) - r) < 1e-6);
  }
});

/** Vertex k of the hexagon inset by r: all six half-planes share one limit, so it is vertex k scaled by 1 − r / A. */
function insetVertex(k: number, r: number): { x: number; y: number } {
  const v = HEX_VERTICES[k]!;
  const f = 1 - Math.max(0, Math.min(A - 1, r)) / A;
  return { x: CX + (v.x - CX) * f, y: CY + (v.y - CY) * f };
}

/** Brute force: squared distance from (x, y) to the nearest point of the six edges of the hexagon inset by r. */
function insetBoundaryDist2(x: number, y: number, r: number): number {
  let best = Infinity;
  for (let k = 0; k < 6; k++) {
    const a = insetVertex((k + 5) % 6, r);
    const b = insetVertex(k, r);
    const ex = b.x - a.x;
    const ey = b.y - a.y;
    const t = Math.max(0, Math.min(1, ((x - a.x) * ex + (y - a.y) * ey) / (ex * ex + ey * ey)));
    const px = a.x + t * ex - x;
    const py = a.y + t * ey - y;
    best = Math.min(best, px * px + py * py);
  }
  return best;
}

test("hex shape: clampToTile moves an outside point to the nearest point of the inset hexagon (corners too)", () => {
  // The inset vertices are where two inset edge lines meet.
  for (const r of [0, 24, 400]) {
    for (const k of EDGE_SLOTS) {
      const iv = insetVertex(k, r);
      assert.ok(Math.abs(hexEdgeDepth(k, iv.x, iv.y) - r) < 1e-6, `vertex ${k} r ${r}`);
      assert.ok(Math.abs(hexEdgeDepth(((k + 1) % 6) as EdgeSlot, iv.x, iv.y) - r) < 1e-6, `vertex ${k} r ${r}`);
    }
  }
  const rnd = mulberry32(1410);
  const check = (x: number, y: number, r: number) => {
    const c = clampToTile(x, y, r);
    const moved = (c.x - x) * (c.x - x) + (c.y - y) * (c.y - y);
    const ref = insetBoundaryDist2(x, y, r);
    assert.ok(Math.abs(Math.sqrt(moved) - Math.sqrt(ref)) < 1e-6, `(${x}, ${y}) r ${r}: moved ${Math.sqrt(moved)}, nearest ${Math.sqrt(ref)}`);
  };
  // Just outside each corner (the review probe: up to 30 px out, moved 4.5 px too far), at any angle.
  for (const k of EDGE_SLOTS) {
    const v = HEX_VERTICES[k]!;
    for (let i = 0; i < 400; i++) {
      const x = v.x + (rnd() - 0.5) * 120;
      const y = v.y + (rnd() - 0.5) * 120;
      const r = i % 2 === 0 ? 0 : 24;
      if (hexDepth(x, y) < r) check(x, y, r);
    }
  }
  // Anywhere outside, near and far.
  for (let i = 0; i < 5_000; i++) {
    const x = -20_000 + rnd() * 56_000;
    const y = -20_000 + rnd() * 56_000;
    const r = i % 3 === 0 ? 0 : 1 + rnd() * 400;
    if (hexDepth(x, y) < r) check(x, y, r);
  }
});

test("hex shape: segments stop at the edge (bullets, rays), grenades bounce", () => {
  for (const slot of EDGE_SLOTS) {
    const g = hexGateCentre(slot);
    const x1 = CX + (g.x - CX) * 1.5;
    const y1 = CY + (g.y - CY) * 1.5;
    for (const r of [0, 10]) {
      const hit = hexSegmentExit(CX, CY, x1, y1, r);
      assert.ok(hit, `slot ${slot}`);
      assert.equal(hit.slot, slot);
      const px = CX + (x1 - CX) * hit.t;
      const py = CY + (y1 - CY) * hit.t;
      assert.ok(Math.abs(hexEdgeDepth(slot, px, py) - r) < 1e-6);
    }
    // Inside → no exit; a start outside → t = 0.
    assert.equal(hexSegmentExit(CX, CY, (CX + g.x) / 2, (CY + g.y) / 2), null);
    assert.equal(hexSegmentExit(x1, y1, CX, CY)!.t, 0);
    // A bounce flips the outward part, keeps the speed and the along-edge part.
    const f = HEX_EDGE_FRAMES[slot]!;
    const vx = (f.tx * 0.6 - f.nx * 0.8) / R;
    const vy = (f.ty * 0.6 - f.ny * 0.8) / R;
    const b = hexReflect(slot, vx, vy);
    assert.ok(Math.abs(Math.hypot(b.x, b.y) - Math.hypot(vx, vy)) < 1e-9);
    const along = (x: number, y: number) => (x * f.tx + y * f.ty) / f.ll;
    const inward = (x: number, y: number) => (x * f.nx + y * f.ny) / f.ll;
    assert.ok(Math.abs(along(b.x, b.y) - along(vx, vy)) < 1e-9);
    assert.ok(Math.abs(inward(b.x, b.y) + inward(vx, vy)) < 1e-9);
    assert.ok(inward(b.x, b.y) > 0);
    // Moving inward already: unchanged.
    assert.deepEqual(hexReflect(slot, -vx, -vy), { x: -vx, y: -vy });
  }
  // r is capped below the apothem as in clampToTile: a huge or non-finite r never turns an inside
  // segment into an exit at t = 0 through slot 0.
  for (const r of [A - 1, A, A + 5, 1e9]) {
    assert.equal(hexSegmentExit(CX, CY, CX + 1, CY, r), null, `r ${r}`);
    assert.deepEqual(hexSegmentExit(CX, CY, CX + 4, CY, r), hexSegmentExit(CX, CY, CX + 4, CY, A - 1), `r ${r}`);
    // The same cap in clampToTile: the clamped point sits on the inset hexagon of r = A − 1.
    const c = clampToTile(CX + 4, CY, r);
    assert.ok(Math.abs(hexDepth(c.x, c.y) - (A - 1)) < 1e-6, `clampToTile at r ${r}`);
  }
  assert.ok(hexSegmentExit(CX, CY, CX + 4, CY, A - 1), "the inset hexagon of r = A − 1 is a sliver around the centre");
  assert.deepEqual(hexSegmentExit(CX, CY, CX + 1, CY, Number.NaN), hexSegmentExit(CX, CY, CX + 1, CY, 0));
  assert.deepEqual(hexSegmentExit(CX, CY, CX + 1, CY, -5), hexSegmentExit(CX, CY, CX + 1, CY, 0));
});

test("hex shape: clamped and exit points are inside after float rounding — exact checks, no tolerance", () => {
  // The review probe: 6 % of clampToTile(…, 0) results failed inHex, 28 % of clampToTile(…, r) had a
  // depth below r and 13 % of exit points were outside — by ~10⁻¹² px, but on the wrong side.
  const rnd = mulberry32(77);
  for (let i = 0; i < 50_000; i++) {
    const x = -20_000 + rnd() * 56_000;
    const y = -20_000 + rnd() * 56_000;
    const c0 = clampToTile(x, y, 0);
    assert.ok(inHex(c0.x, c0.y), `(${x}, ${y}) → (${c0.x}, ${c0.y})`);
    const r = 1 + rnd() * 400;
    const c = clampToTile(x, y, r);
    assert.ok(hexDepth(c.x, c.y) >= r, `(${x}, ${y}) r ${r} → depth ${hexDepth(c.x, c.y)}`);
    // Pulled in by far less than a pixel: still the nearest point to 10⁻⁶ px.
    if (hexDepth(x, y) < r) assert.ok(hexDepth(c.x, c.y) - r < 1e-6);
    const h = hexSegmentExit(CX, CY, x, y, r);
    if (h) {
      const px = CX + (x - CX) * h.t;
      const py = CY + (y - CY) * h.t;
      assert.ok(hexDepth(px, py) >= r && hexDepth(px, py) - r < 1e-6, `exit (${px}, ${py}) depth ${hexDepth(px, py)}`);
    }
  }
});

test("hex shape: a grenade bouncing around the tile never sticks to an edge nor leaves it", () => {
  // The review probe: moved to its exit point, the grenade started the next step a hair outside, so every
  // later step gave t = 0 — 2.87 M of 2.87 M bounces, the grenade glued to the edge.
  const rnd = mulberry32(5);
  const r = 6;
  let bounces = 0;
  let zero = 0;
  for (let g = 0; g < 60; g++) {
    let px: number = CX;
    let py: number = CY;
    let vx = 1_800 * (rnd() - 0.5);
    let vy = 1_800 * (rnd() - 0.5);
    for (let step = 0; step < 600; step++) {
      let rem = 1;
      for (let guard = 0; rem > 0; guard++) {
        assert.ok(guard < 4, `grenade ${g} step ${step}: stuck`);
        const ex = px + vx * rem;
        const ey = py + vy * rem;
        const h = hexSegmentExit(px, py, ex, ey, r);
        if (!h) {
          px = ex;
          py = ey;
          break;
        }
        bounces++;
        if (h.t === 0) zero++;
        px += (ex - px) * h.t;
        py += (ey - py) * h.t;
        rem *= 1 - h.t;
        const b = hexReflect(h.slot, vx, vy);
        vx = b.x;
        vy = b.y;
      }
      assert.ok(hexDepth(px, py) >= r, `grenade ${g} step ${step}: depth ${hexDepth(px, py)}`);
    }
  }
  assert.ok(bounces > 1_000, `bounces ${bounces}`);
  assert.ok(zero * 100 < bounces, `t = 0 on ${zero} of ${bounces} bounces`);
});

test("hex shape: a non-finite segment stops at its start instead of flying through the edge", () => {
  // The review probe: hexSegmentExit(CX, CY, NaN, CY) was null ("the end stays inside"), so a bullet with a
  // NaN end (a bad aim vector) crossed the rim; clampToTile already sends non-finite input to the centre.
  const g = hexGateCentre(2);
  const nearSE = { x: CX + (g.x - CX) * 0.9, y: CY + (g.y - CY) * 0.9 };
  for (const bad of [Number.NaN, Infinity, -Infinity]) {
    assert.deepEqual(hexSegmentExit(CX, CY, bad, CY), { t: 0, slot: hexNearestEdge(CX, CY) });
    assert.deepEqual(hexSegmentExit(nearSE.x, nearSE.y, nearSE.x, bad), { t: 0, slot: 2 }, "the edge nearest the start");
    assert.deepEqual(hexSegmentExit(bad, CY, CX, CY), { t: 0, slot: 0 }, "no finite start: slot 0");
  }
});

test("hex shape: the shared geometry is frozen — a write cannot move an edge for every room", () => {
  assert.throws(() => {
    (HEX_VERTICES[0] as { x: number }).x = 0;
  }, TypeError);
  assert.throws(() => {
    (HEX_EDGE_FRAMES[1] as { nx: number }).nx = 0;
  }, TypeError);
  assert.throws(() => {
    (HEX_HALF_PLANES[2] as { nn: number }).nn = 1;
  }, TypeError);
  assert.equal(inHex(TILE.HEX.CX + TILE.HEX.R, TILE.HEX.CY), true);
});

test("hex shape: grid masks — RIM cells by their centre, 68 chunks fully outside (GEN.RIM_CHUNKS)", () => {
  const n = TILE.SIZE / WORLD.CHUNK;
  let outside = 0;
  for (let cx = 0; cx < n; cx++) for (let cy = 0; cy < n; cy++) if (hexChunkOutside(cx, cy, WORLD.CHUNK)) outside++;
  assert.equal(outside, GEN.RIM_CHUNKS);
  // A chunk counted as outside has no terrain cell inside; every other chunk has one.
  const per = WORLD.CHUNK / TILE.TERRAIN_CELL;
  for (let cx = 0; cx < n; cx++) {
    for (let cy = 0; cy < n; cy++) {
      let any = false;
      for (let i = 0; i < per && !any; i++) for (let j = 0; j < per && !any; j++) any = hexCellInside(cx * per + i, cy * per + j, TILE.TERRAIN_CELL);
      assert.equal(any, !hexChunkOutside(cx, cy, WORLD.CHUNK), `chunk ${cx},${cy}`);
    }
  }
  // Terrain cells inside ≈ the hex share of the square (165 of 256 blocks²).
  const cells = TILE.SIZE / TILE.TERRAIN_CELL;
  let inside = 0;
  for (let i = 0; i < cells; i++) for (let j = 0; j < cells; j++) if (hexCellInside(i, j, TILE.TERRAIN_CELL)) inside++;
  assert.ok(Math.abs(inside / (cells * cells) - TILE.HEX_AREA_BLOCKS2 / (TILE.BLOCKS * TILE.BLOCKS)) < 0.005, `${inside}`);
  assert.equal(hexCellInside(0, 0, TILE.WALK_CELL), false);
  assert.equal(hexCellInside(TILE.SIZE / TILE.WALK_CELL / 2, TILE.SIZE / TILE.WALK_CELL / 2, TILE.WALK_CELL), true);
});

test("hex shape: a chunk that only touches the hexagon (a vertex or an edge) is inside; one step further is outside", () => {
  const { CX, CY, R, A } = TILE.HEX;
  // West vertex (CX − R, CY) = (40, 8 192): the 8 px chunk whose top-right corner is the vertex touches it.
  assert.equal(CX - R, 40);
  assert.equal(hexChunkOutside(4, CY / 8, 8), false, "corner on the west vertex");
  assert.equal(hexChunkOutside(3, CY / 8, 8), true);
  assert.equal(hexChunkOutside(4, CY / 8 - 1, 8), false, "bottom-right corner on the west vertex");
  // North edge y = CY − A = 1 132: the 4 px chunk whose bottom side lies on it touches it.
  assert.equal((CY - A) % 4, 0);
  assert.equal(hexChunkOutside(CX / 4, (CY - A) / 4 - 1, 4), false, "bottom side on the north edge");
  assert.equal(hexChunkOutside(CX / 4, (CY - A) / 4 - 2, 4), true);
  // East vertex (CX + R, CY) = (16 344, 8 192): the chunk starting at the vertex touches it.
  assert.equal((CX + R) % 8, 0);
  assert.equal(hexChunkOutside((CX + R) / 8, CY / 8, 8), false, "top-left corner on the east vertex");
  assert.equal(hexChunkOutside((CX + R) / 8 + 1, CY / 8, 8), true);
  // Slanted edge NE: its vertex (CX + R/2, CY − A) = (12 268, 1 132) touched by a 4 px chunk's bottom-left corner.
  assert.equal((CX + R / 2) % 4, 0);
  assert.equal(hexChunkOutside((CX + R / 2) / 4, (CY - A) / 4 - 1, 4), false, "corner on the NE-N vertex");
  assert.equal(hexChunkOutside((CX + R / 2) / 4 + 1, (CY - A) / 4 - 1, 4), true);
});

test("hex shape: map/hex sources use integer hex math — no √3, no trig", () => {
  const dir = fileURLToPath(new URL(".", import.meta.url));
  const files = readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
  assert.ok(files.includes("shape.ts") && files.includes("coords.ts"));
  for (const f of files) {
    const code = readFileSync(dir + f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
    assert.doesNotMatch(code, /\bMath\.(sqrt|hypot|sin|cos|tan|atan2?|PI|SQRT)/, f);
  }
});
