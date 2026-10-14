/**
 * Gates of a hex tile (docs/HEX_WORLD.md §7.1): the half-circle GATE.R at the middle of a `gate` edge,
 * the corridor GATE.CORRIDOR (|u| ≤ HALF_U, 0 ≤ v ≤ V in edge coordinates) kept free of MOVE solids
 * but its three low covers (MOVE|VAULT|SHOT: a roll vaults them, bullets stop), and GATE.ARRIVALS.COUNT arrival points in the band
 * v V_MIN–V_MAX, |u| ≤ U_MAX, pairwise ≥ MIN_SEP, each seeing at most MAX_VISIBLE others along a SIGHT
 * ray. Everything is laid out in (u, v) (map/hex/shape.ts edgeToXY), so the six edges are the same
 * up to a rotation.
 *
 * Integer hex math only (no √3, no trig): distances are compared squared, edge frames come from
 * HEX_EDGE_FRAMES. The arrival search reads the generator's collision index for its SIGHT rays.
 */
import { PLAYER } from "../../constants.js";
import { SOLID, circleIsFree, raycastSolidsDDA, segmentCircleT, type CollisionIndex, type Rect } from "../../geometry.js";
import type { Rng } from "../../rng.js";
import { GATE, TILE, type EdgeSlot } from "../../world-rules.js";
import type { GenCtx } from "../context.js";
import { TERRAIN, TERRAIN_INDOOR, TERRAIN_KIND_MASK, type GateCover, type MapCircle, type MapRect } from "../types.js";
import { edgeToXY, hexDepth, xyToEdge, HEX_EDGE_FRAMES } from "./shape.js";

/**
 * Flags of a corridor cover (GATE.CORRIDOR «VAULT|SHOT: перепрыгнуть можно, прострелить нельзя»): a
 * window-like low wall — walking goes around it, the dodge roll vaults it (VAULT is an exemption on a
 * MOVE solid, geometry.ts SOLID), bullets stop. Without MOVE a body could walk into it and stand
 * inside, where bullets and grenades from outside stop on the cover and never reach it (and its own
 * shots never leave): an invulnerable pocket at every gate. These are the corridor's only MOVE solids.
 */
export const GATE_COVER_FLAGS = SOLID.MOVE | SOLID.VAULT | SOLID.SHOT;

/**
 * Where the three covers stand in the corridor, (u, v) px: two side by side, one further in. They
 * keep the half-circle GATE.R and a lane down the middle of the corridor open.
 */
const COVER_UV: ReadonlyArray<readonly [number, number]> = [[-224, 640], [224, 640], [0, 1_088]];

/** Is this slot a horizontal edge (N or S)? Their covers are axis-aligned rects; the slanted ones get circles. */
export function straightEdge(slot: EdgeSlot): boolean {
  return HEX_EDGE_FRAMES[slot]!.ty === 0;
}

/** Corridor of a gate in edge coordinates (GATE.CORRIDOR). */
export function inCorridor(slot: EdgeSlot, x: number, y: number, pad = 0): boolean {
  const { u, v } = xyToEdge(slot, x, y);
  return u >= -GATE.CORRIDOR.HALF_U - pad && u <= GATE.CORRIDOR.HALF_U + pad && v >= -pad && v <= GATE.CORRIDOR.V + pad;
}

/** Does an axis-aligned rect (grown by `pad`) overlap the corridor of `slot`? Separating axes in (u, v). */
export function rectHitsCorridor(slot: EdgeSlot, r: Rect, pad = 0): boolean {
  const pts = [
    xyToEdge(slot, r.x - pad, r.y - pad),
    xyToEdge(slot, r.x + r.w + pad, r.y - pad),
    xyToEdge(slot, r.x - pad, r.y + r.h + pad),
    xyToEdge(slot, r.x + r.w + pad, r.y + r.h + pad),
  ];
  // Axes u and v (the corridor's own).
  let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
  for (const p of pts) {
    if (p.u < uMin) uMin = p.u;
    if (p.u > uMax) uMax = p.u;
    if (p.v < vMin) vMin = p.v;
    if (p.v > vMax) vMax = p.v;
  }
  if (uMax < -GATE.CORRIDOR.HALF_U || uMin > GATE.CORRIDOR.HALF_U || vMax < 0 || vMin > GATE.CORRIDOR.V) return false;
  // Axes x and y (the rect's own): project the corridor's four corners.
  const cs = [
    edgeXYExact(slot, -GATE.CORRIDOR.HALF_U, 0),
    edgeXYExact(slot, GATE.CORRIDOR.HALF_U, 0),
    edgeXYExact(slot, -GATE.CORRIDOR.HALF_U, GATE.CORRIDOR.V),
    edgeXYExact(slot, GATE.CORRIDOR.HALF_U, GATE.CORRIDOR.V),
  ];
  let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
  for (const c of cs) {
    if (c.x < xMin) xMin = c.x;
    if (c.x > xMax) xMax = c.x;
    if (c.y < yMin) yMin = c.y;
    if (c.y > yMax) yMax = c.y;
  }
  return !(xMax < r.x - pad || xMin > r.x + r.w + pad || yMax < r.y - pad || yMin > r.y + r.h + pad);
}

/** Does a circle overlap the corridor of `slot`? The corridor is an axis-aligned box in (u, v). */
export function circleHitsCorridor(slot: EdgeSlot, x: number, y: number, r: number): boolean {
  const { u, v } = xyToEdge(slot, x, y);
  const nu = u < -GATE.CORRIDOR.HALF_U ? -GATE.CORRIDOR.HALF_U : u > GATE.CORRIDOR.HALF_U ? GATE.CORRIDOR.HALF_U : u;
  const nv = v < 0 ? 0 : v > GATE.CORRIDOR.V ? GATE.CORRIDOR.V : v;
  return (u - nu) * (u - nu) + (v - nv) * (v - nv) < r * r;
}

/** (u, v) → (x, y) without rounding (the frame numerators over R). */
function edgeXYExact(slot: EdgeSlot, u: number, v: number): { x: number; y: number } {
  const f = HEX_EDGE_FRAMES[slot]!;
  return { x: f.gx + (u * f.tx + v * f.nx) / TILE.HEX.R, y: f.gy + (u * f.ty + v * f.ny) / TILE.HEX.R };
}

/**
 * Reserve the corridor of every gate (props, buildings and zones keep off it; roads may cross): a
 * lattice of 192 px boxes every 128 px of (u, v), which covers the rotated corridor on the slanted
 * edges without reserving its whole bounding box.
 */
export function reserveCorridor(ctx: GenCtx, slot: EdgeSlot): void {
  for (let u = -GATE.CORRIDOR.HALF_U; u <= GATE.CORRIDOR.HALF_U; u += 128) {
    for (let v = 0; v <= GATE.CORRIDOR.V; v += 128) {
      const p = edgeToXY(slot, u, v);
      ctx.reserve({ x: p.x - 96, y: p.y - 96, w: 192, h: 192 });
    }
  }
}

/** The three corridor covers of a gate: VAULT|SHOT rects 128 × 48 on N/S, circles r 56 on the slanted edges. */
export function placeCovers(ctx: GenCtx, slot: EdgeSlot): GateCover[] {
  const out: GateCover[] = [];
  const [cw, ch] = GATE.CORRIDOR.COVER_RECT;
  for (const [u, v] of COVER_UV.slice(0, GATE.CORRIDOR.COVERS)) {
    const p = edgeToXY(slot, u, v);
    if (straightEdge(slot)) {
      const r: MapRect = { x: p.x - cw / 2, y: p.y - ch / 2, w: cw, h: ch, f: GATE_COVER_FLAGS, k: "sandbags", o: 0 };
      ctx.rects.push(r);
      out.push({ x: r.x, y: r.y, w: r.w, h: r.h });
    } else {
      const c: MapCircle = { x: p.x, y: p.y, r: GATE.CORRIDOR.COVER_CIRCLE_R, f: GATE_COVER_FLAGS, k: "rock" };
      ctx.circles.push(c);
      out.push({ x: c.x, y: c.y, r: c.r });
    }
  }
  return out;
}

/** A point of the arrival band (u, v) in px. */
function bandPoint(rng: Rng): [number, number] {
  const A = GATE.ARRIVALS;
  return [-A.U_MAX + Math.floor(rng() * (2 * A.U_MAX + 1)), A.V_MIN + Math.floor(rng() * (A.V_MAX - A.V_MIN + 1))];
}

/**
 * SIGHT screens of the arrival band: rocks, log piles and crates between the future arrival points,
 * so a newcomer is not in plain view of every other arrival. Placed with the props (they reserve),
 * outside the corridor; `n` tries.
 */
export function placeScreens(ctx: GenCtx, rng: Rng, slot: EdgeSlot, n: number): void {
  for (let t = 0; t < n; t++) {
    const [u, v] = bandPoint(rng);
    const p = edgeToXY(slot, u, v);
    if (inCorridor(slot, p.x, p.y, 160)) continue;
    const k = Math.floor(rng() * 3);
    if (k === 0) {
      const r = 60 + Math.floor(rng() * 50);
      const box = { x: p.x - r, y: p.y - r, w: 2 * r, h: 2 * r };
      if (ctx.free(box, 72)) ctx.circle(p.x, p.y, r, SOLID.ALL, "rock", r);
    } else if (k === 1) {
      const vert = rng() < 0.5;
      const w = vert ? 80 : 200, h = vert ? 200 : 80;
      const box = { x: p.x - w / 2, y: p.y - h / 2, w, h };
      if (ctx.free(box, 72)) ctx.rect(box.x, box.y, w, h, SOLID.ALL, "logpile", vert ? 1 : 0);
    } else {
      const box = { x: p.x - 32, y: p.y - 32, w: 64, h: 64 };
      if (ctx.free(box, 72)) ctx.rect(box.x, box.y, 64, 64, SOLID.ALL, "crate", undefined, 0, 1);
    }
  }
}

/** Squared distance. */
const d2 = (ax: number, ay: number, bx: number, by: number): number => (ax - bx) * (ax - bx) + (ay - by) * (ay - by);

/** Squared distance from a point to a rect (0 inside). */
function rectDist2(r: Rect, x: number, y: number): number {
  const dx = x < r.x ? r.x - x : x > r.x + r.w ? x - (r.x + r.w) : 0;
  const dy = y < r.y ? r.y - y : y > r.y + r.h ? y - (r.y + r.h) : 0;
  return dx * dx + dy * dy;
}

/**
 * GATE.ARRIVALS.COUNT arrival points of a gate (HW §7.1), chosen greedily from seeded candidates in the
 * band: free ground for a player (no MOVE solid within PLAYER.RADIUS + 8, outdoors, not water, ford,
 * bridge or rim, outside `avoid` — the yard), `walkable` (reached by the walk flood); pairwise
 * ≥ MIN_SEP; visibility — a SIGHT ray between two points with nothing on it — at most MAX_VISIBLE per
 * point, counted both ways. Zones may hold arrival points (outdoors): NPC posts then keep
 * GATE.CLEAR.POSTS from them, as HW §6.5 asks. After the first ARRIVAL_PLAIN_TRIES candidates a
 * candidate that sees too many gets a rock screen on the ray to each nearest visible point (an ALL
 * circle the generator adds to the map) when one fits. Returns fewer than COUNT only when the band is
 * hopeless; validateTile reports it.
 * `zones`: the tries come in ARRIVAL_ZONE_PHASES — a candidate first has to keep GATE.CLEAR.POSTS from
 * every zone rect, then two thirds of it, a third, nothing — so the zones by the gate keep more ground
 * for their NPC posts (posts keep GATE.CLEAR.POSTS from arrival points, HW §6.5).
 */
export function chooseArrivals(
  ctx: GenCtx,
  rng: Rng,
  slot: EdgeSlot,
  idx: CollisionIndex,
  walkable: (x: number, y: number) => boolean,
  avoid: ReadonlyArray<Rect>,
  screens: MapCircle[],
  existing: ReadonlyArray<{ x: number; y: number }> = [],
  plainTries = ARRIVAL_PLAIN_TRIES,
  zones: ReadonlyArray<Rect> = [],
): Array<{ x: number; y: number }> {
  const A = GATE.ARRIVALS;
  const clear = PLAYER.RADIUS + 8;
  const sep2 = A.MIN_SEP * A.MIN_SEP;
  const sees = (ax: number, ay: number, bx: number, by: number): boolean => {
    for (const s of screens) if (segmentCircleT(ax, ay, bx - ax, by - ay, s.x, s.y, s.r) <= 1) return false;
    return raycastSolidsDDA(idx, ax, ay, bx, by, SOLID.SIGHT) === Infinity;
  };
  // Points kept from an earlier round (some were dropped as unreachable): their mutual counts.
  const out: Array<{ x: number; y: number }> = existing.map((p) => ({ x: p.x, y: p.y }));
  const seen: number[] = out.map(() => 0);
  for (let i = 0; i < out.length; i++) {
    for (let j = i + 1; j < out.length; j++) {
      if (!sees(out[i]!.x, out[i]!.y, out[j]!.x, out[j]!.y)) continue;
      seen[i] = seen[i]! + 1;
      seen[j] = seen[j]! + 1;
    }
  }
  const ground = (x: number, y: number): boolean => {
    if (hexDepth(x, y) < 160) return false;
    const b = ctx.terrain.byteAt(x, y);
    if ((b & TERRAIN_INDOOR) !== 0) return false;
    const k = b & TERRAIN_KIND_MASK;
    if (k === TERRAIN.WATER || k === TERRAIN.SHALLOW || k === TERRAIN.BRIDGE || k === TERRAIN.RIM) return false;
    for (const r of avoid) if (x > r.x - 160 && x < r.x + r.w + 160 && y > r.y - 160 && y < r.y + r.h + 160) return false;
    for (const s of screens) if (d2(s.x, s.y, x, y) < (s.r + clear + 48) * (s.r + clear + 48)) return false;
    if (!circleIsFree(idx, x, y, clear + 16, SOLID.MOVE)) return false;
    return walkable(x, y);
  };
  const phase = Math.ceil(ARRIVAL_TRIES / ARRIVAL_ZONE_PHASES.length);
  for (let t = 0; t < ARRIVAL_TRIES && out.length < A.COUNT; t++) {
    const [u, v] = bandPoint(rng);
    const { x, y } = edgeToXY(slot, u, v);
    if (out.some((p) => d2(p.x, p.y, x, y) < sep2)) continue;
    const keep = ARRIVAL_ZONE_PHASES[Math.min(ARRIVAL_ZONE_PHASES.length - 1, Math.floor(t / phase))]!;
    if (keep > 0 && zones.some((z) => rectDist2(z, x, y) < keep * keep)) continue;
    if (!ground(x, y)) continue;
    const vis: number[] = [];
    for (let i = 0; i < out.length; i++) if (sees(x, y, out[i]!.x, out[i]!.y)) vis.push(i);
    const over = () => vis.length > A.MAX_VISIBLE || vis.some((i) => seen[i]! >= A.MAX_VISIBLE);
    if (over() && t >= plainTries) {
      // Screen the nearest visible points first, with a rock a third of the way to them.
      vis.sort((i, j) => d2(out[i]!.x, out[i]!.y, x, y) - d2(out[j]!.x, out[j]!.y, x, y) || i - j);
      for (const i of [...vis]) {
        if (!over()) break;
        const p = out[i]!;
        for (const [num, r] of SCREEN_TRIES) {
          const sx = Math.round(x + ((p.x - x) * num) / 10), sy = Math.round(y + ((p.y - y) * num) / 10);
          const keep = (r + clear + 40) * (r + clear + 40);
          if (d2(sx, sy, x, y) < keep || out.some((q) => d2(q.x, q.y, sx, sy) < keep)) continue;
          if (!ctx.free({ x: sx - r, y: sy - r, w: 2 * r, h: 2 * r }, 32) || circleHitsCorridor(slot, sx, sy, r + 32)) continue;
          if (hexDepth(sx, sy) < r + 64) continue;
          const c: MapCircle = { x: sx, y: sy, r, f: SOLID.ALL, k: "rock" };
          screens.push(c);
          ctx.reserve({ x: sx - r, y: sy - r, w: 2 * r, h: 2 * r });
          vis.splice(vis.indexOf(i), 1);
          break;
        }
      }
    }
    if (over()) continue;
    // Counts only go down when a later screen hides a pair already counted, so the bound holds.
    for (const i of vis) seen[i] = seen[i]! + 1;
    seen.push(vis.length);
    out.push({ x, y });
    ctx.reserve({ x: x - clear, y: y - clear, w: 2 * clear, h: 2 * clear });
  }
  return out;
}

/** Candidates per gate, and how many are tried before screens are added. */
const ARRIVAL_TRIES = 6_000;
/** How far from zone rects the arrival candidates must keep, by phase of the tries (GATE.CLEAR.POSTS first, nothing last). */
const ARRIVAL_ZONE_PHASES: readonly number[] = [GATE.CLEAR.POSTS, (GATE.CLEAR.POSTS * 2) / 3, GATE.CLEAR.POSTS / 3, 0];
const ARRIVAL_PLAIN_TRIES = 300;
/** Screen rocks: where on the ray (tenths of the way to the visible point) and how big. */
const SCREEN_TRIES: ReadonlyArray<readonly [number, number]> = [[3, 64], [5, 64], [4, 56], [2, 56], [6, 72], [7, 56], [8, 48], [1, 48]];

/** Visible pairs among `pts` along SIGHT rays (validateTile): count per point. */
export function arrivalVisibility(idx: CollisionIndex, pts: ReadonlyArray<{ x: number; y: number }>): number[] {
  const n = pts.length;
  const out = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const a = pts[i]!, b = pts[j]!;
      if (raycastSolidsDDA(idx, a.x, a.y, b.x, b.y, SOLID.SIGHT) === Infinity) {
        out[i] = out[i]! + 1;
        out[j] = out[j]! + 1;
      }
    }
  }
  return out;
}

