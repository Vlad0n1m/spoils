/**
 * The playable zone of a tile (docs/HEX_WORLD.md §2.1–§2.2, Vlad 14.10): the generator builds the
 * 16-block square, but only the inscribed flat-top hexagon TILE.HEX is playable; everything outside
 * is RIM. One set of functions for the generator, the game server and the client.
 *
 * Integer math, no √3 and no trig (map determinism rules): the hexagon has the integer vertices
 * (CX ± R, CY) and (CX ± R/2, CY ± A); a point is inside iff dy ≤ A and 2A·dx + R·dy ≤ 2A·R
 * (dx = |x − CX|, dy = |y − CY|). Depth from an edge is measured in the "2R scale": the slanted
 * normals (±2A, ±R) are 2R long to 0.002 %, so depth = (2A·R − n·d) / 2R with the division last.
 *
 * Edge coordinates: u runs along edge e from its middle (the gate centre), clockwise around the hex
 * (|u| ≤ R/2 to a vertex); v runs inward along the inner normal. Frames are integer numerators over
 * R: t = the edge vector itself (vertex e−1 → vertex e), n = t turned inward. Everything at a gate
 * (the half-circle, the corridor, covers, arrival points) and at E0 is laid out in (u, v), so the six
 * edges are the same up to a rotation.
 */
import { EDGE_SLOTS, TILE, type EdgeSlot } from "../../world-rules.js";

const { CX, CY, R, A } = TILE.HEX;
const H = R / 2;

/** Divisor of a depth in the 2R scale (2R = 16 304). */
export const HEX_DEPTH_DIV = 2 * R;
/** Every edge's half-plane in the 2R scale: nx·(x − CX) + ny·(y − CY) ≤ HEX_EDGE_LIMIT (= 2A·R). */
export const HEX_EDGE_LIMIT = 2 * A * R;

/** Vertex k is the clockwise end of edge k (shared by edges k and k + 1): x 40 / 16 344 at y CY for k 4 / 1. */
export const HEX_VERTICES: ReadonlyArray<{ readonly x: number; readonly y: number }> = Object.freeze(
  [
    { x: CX + H, y: CY - A },
    { x: CX + R, y: CY },
    { x: CX + H, y: CY + A },
    { x: CX - H, y: CY + A },
    { x: CX - R, y: CY },
    { x: CX - H, y: CY - A },
  ].map((v) => Object.freeze(v)),
);

/** One edge as a half-plane: the outward normal (nx, ny) in the 2R scale and its squared length. */
export interface HexHalfPlane {
  readonly slot: EdgeSlot;
  readonly nx: number;
  readonly ny: number;
  readonly nn: number;
}

/** Frame of edge `slot`: gate centre (gx, gy), along-edge t and inward normal n as numerators over R, ll = |t|². */
export interface HexEdgeFrame {
  readonly slot: EdgeSlot;
  readonly gx: number;
  readonly gy: number;
  readonly tx: number;
  readonly ty: number;
  readonly nx: number;
  readonly ny: number;
  readonly ll: number;
}

export const HEX_EDGE_FRAMES: readonly HexEdgeFrame[] = Object.freeze(
  EDGE_SLOTS.map((slot): HexEdgeFrame => {
    const a = HEX_VERTICES[(slot + 5) % 6]!;
    const b = HEX_VERTICES[slot]!;
    const tx = b.x - a.x;
    const ty = b.y - a.y;
    // Inward normal: t turned a quarter clockwise on screen (y down) — (−ty, tx). Frozen: one process
    // serves every room, so a caller that wrote into a frame would move the edge for all of them.
    return Object.freeze({ slot, gx: (a.x + b.x) / 2, gy: (a.y + b.y) / 2, tx, ty, nx: -ty, ny: tx, ll: tx * tx + ty * ty });
  }),
);

export const HEX_HALF_PLANES: readonly HexHalfPlane[] = Object.freeze(
  HEX_EDGE_FRAMES.map((f): HexHalfPlane => {
    // Outward normal in the 2R scale: −2·n (n is R long on N/S, ≈ R on the slanted edges).
    const nx = -2 * f.nx;
    const ny = -2 * f.ny;
    return Object.freeze({ slot: f.slot, nx, ny, nn: nx * nx + ny * ny });
  }),
);

/** Gate centre of edge `slot` = the middle of the hex edge (TILE.EDGES gateX / gateY). */
export function hexGateCentre(slot: EdgeSlot): { x: number; y: number } {
  const f = HEX_EDGE_FRAMES[slot]!;
  return { x: f.gx, y: f.gy };
}

/** Is (x, y) inside the playable hexagon (the boundary included)? */
export function inHex(x: number, y: number): boolean {
  const dx = Math.abs(x - CX);
  const dy = Math.abs(y - CY);
  return dy <= A && 2 * A * dx + R * dy <= 2 * A * R;
}

/** Depth of (x, y) from the nearest hex edge, px: min(A − dy, (2A·R − 2A·dx − R·dy) / 2R); negative outside. */
export function hexDepth(x: number, y: number): number {
  const dx = Math.abs(x - CX);
  const dy = Math.abs(y - CY);
  return Math.min(A - dy, (2 * A * R - 2 * A * dx - R * dy) / HEX_DEPTH_DIV);
}

/** Depth of (x, y) from edge `slot` (its line, not the segment), px; negative beyond it. */
export function hexEdgeDepth(slot: EdgeSlot, x: number, y: number): number {
  const p = HEX_HALF_PLANES[slot]!;
  return (HEX_EDGE_LIMIT - (p.nx * (x - CX) + p.ny * (y - CY))) / HEX_DEPTH_DIV;
}

/** The edge (x, y) is closest to (the smallest edge depth; ties — the lower slot). */
export function hexNearestEdge(x: number, y: number): EdgeSlot {
  let best: EdgeSlot = 0;
  let bestD = Infinity;
  for (const s of EDGE_SLOTS) {
    const d = hexEdgeDepth(s, x, y);
    if (d < bestD) {
      bestD = d;
      best = s;
    }
  }
  return best;
}

/** (u, v) of edge `slot` → (x, y), px, rounded to whole pixels: g + (u·t + v·n) / R. */
export function edgeToXY(slot: EdgeSlot, u: number, v: number): { x: number; y: number } {
  const f = HEX_EDGE_FRAMES[slot]!;
  return { x: f.gx + Math.round((u * f.tx + v * f.nx) / R), y: f.gy + Math.round((u * f.ty + v * f.ny) / R) };
}

/** (x, y) → (u, v) of edge `slot`: the exact inverse of edgeToXY before its rounding (t ⟂ n, |t| = |n|). */
export function xyToEdge(slot: EdgeSlot, x: number, y: number): { u: number; v: number } {
  const f = HEX_EDGE_FRAMES[slot]!;
  const dx = x - f.gx;
  const dy = y - f.gy;
  // `+ 0` turns −0 into 0 (a point on the gate centre is (0, 0) on every edge).
  return { u: ((dx * f.tx + dy * f.ty) * R) / f.ll + 0, v: ((dx * f.nx + dy * f.ny) * R) / f.ll + 0 };
}

/**
 * Half-plane limit of the hexagon inset by a circle of radius r (2R scale): r is capped to
 * [0, A − 1] (a circle at least as wide as the apothem has no room left), non-finite r is 0.
 */
function insetLimit(r: number): number {
  const rr = Number.isFinite(r) ? Math.max(0, Math.min(A - 1, r)) : 0;
  return HEX_EDGE_LIMIT - HEX_DEPTH_DIV * rr;
}

/**
 * Margin of a computed boundary point, in the 2R scale (≈ 6·10⁻⁸ px). A point put exactly on an edge
 * line lands on either side of it after float rounding (half-plane values are ~10⁸, so ~10⁻⁸ off):
 * without it 6 % of clampToTile(…, 0) results failed inHex and a grenade moved to its exit point could
 * start the next step "outside" and stick (t = 0). Points are put this much inside instead; the rounding
 * error is four orders smaller, the margin is far below a pixel.
 */
const INSIDE_EPS = 1e-3;

/** Does (dx, dy) (from the centre) satisfy every half-plane but `skip` at the limit `lim`? */
function insideBut(dx: number, dy: number, lim: number, skip: HexHalfPlane): boolean {
  for (const q of HEX_HALF_PLANES) if (q !== skip && q.nx * dx + q.ny * dy > lim) return false;
  return true;
}

/**
 * Keep a circle of radius r inside the hexagon: a point inside the hexagon inset by r stays; any
 * other goes to the nearest point of that inset hexagon (an exact projection onto a convex polygon),
 * pulled INSIDE_EPS further in so it passes inHex / hexDepth ≥ r after float rounding. Off one edge
 * the foot on its line at depth r is that point: only the normal part of the move goes, the
 * tangential part stays, so a body slides along a slanted edge without jitter. Off a corner it is
 * the inset vertex. All six half-planes share one limit, so the inset hexagon is the hexagon scaled
 * about the centre by lim / HEX_EDGE_LIMIT and its vertices need no √3 either. r is capped below the
 * apothem; non-finite input lands in the centre.
 */
export function clampToTile(x: number, y: number, r = 0): { x: number; y: number } {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return { x: CX, y: CY };
  const lim = insetLimit(r);
  const dx = x - CX;
  const dy = y - CY;
  let outside = false;
  for (const p of HEX_HALF_PLANES) {
    if (p.nx * dx + p.ny * dy > lim) {
      outside = true;
      break;
    }
  }
  if (!outside) return { x, y };
  // Project onto the polygon of limit `lin` (inset by r and INSIDE_EPS).
  const lin = lim - INSIDE_EPS;
  for (const p of HEX_HALF_PLANES) {
    const s = p.nx * dx + p.ny * dy;
    if (!(s > lin)) continue;
    // A foot that every other edge accepts is the nearest point: no point of the inset hexagon is
    // closer than the deepest violation, and this foot is exactly that far.
    const k = (s - lin) / p.nn;
    const fx = dx - k * p.nx;
    const fy = dy - k * p.ny;
    if (insideBut(fx, fy, lin, p)) return { x: CX + fx, y: CY + fy };
  }
  // No foot fits: the nearest point is a vertex of the inset hexagon (the nearest of the six).
  const f = lin / HEX_EDGE_LIMIT;
  let bx = 0;
  let by = 0;
  let best = Infinity;
  for (const v of HEX_VERTICES) {
    const vx = (v.x - CX) * f;
    const vy = (v.y - CY) * f;
    const d = (vx - dx) * (vx - dx) + (vy - dy) * (vy - dy);
    if (d < best) {
      best = d;
      bx = vx;
      by = vy;
    }
  }
  return { x: CX + bx, y: CY + by };
}

/**
 * Where a segment (a bullet, a ray, a thrown grenade; a circle of radius r) first leaves the
 * hexagon: t ∈ [0, 1] along (x0, y0) → (x1, y1) and the edge it crosses; null when the end stays
 * inside. A start already outside gives t = 0. r is capped below the apothem, as in clampToTile.
 * The point at t sits INSIDE_EPS inside the edge (t = 0 when the start is closer than that), so a
 * grenade moved there, bounced and sent inward is inside on the next step — never stuck at t = 0.
 * A non-finite end is not "inside": every comparison with NaN is false, so it would fly through the
 * edge — it stops at its start (t = 0, the edge nearest the start, or slot 0 with no finite start).
 */
export function hexSegmentExit(x0: number, y0: number, x1: number, y1: number, r = 0): { t: number; slot: EdgeSlot } | null {
  if (!(Number.isFinite(x0) && Number.isFinite(y0) && Number.isFinite(x1) && Number.isFinite(y1))) {
    return { t: 0, slot: Number.isFinite(x0) && Number.isFinite(y0) ? hexNearestEdge(x0, y0) : 0 };
  }
  const lim = insetLimit(r);
  const lin = lim - INSIDE_EPS;
  let best: { t: number; slot: EdgeSlot } | null = null;
  for (const p of HEX_HALF_PLANES) {
    const s0 = p.nx * (x0 - CX) + p.ny * (y0 - CY);
    const s1 = p.nx * (x1 - CX) + p.ny * (y1 - CY);
    let t: number;
    if (s0 > lim) t = 0;
    else if (s1 > lim) t = Math.max(0, (lin - s0) / (s1 - s0));
    else continue;
    if (best === null || t < best.t) best = { t, slot: p.slot };
  }
  return best;
}

/** Velocity bounced off edge `slot` (a grenade): the outward normal part flips, the rest stays; inward motion is unchanged. */
export function hexReflect(slot: EdgeSlot, vx: number, vy: number): { x: number; y: number } {
  const p = HEX_HALF_PLANES[slot]!;
  const d = vx * p.nx + vy * p.ny;
  if (!(d > 0)) return { x: vx, y: vy };
  const k = (2 * d) / p.nn;
  return { x: vx - k * p.nx, y: vy - k * p.ny };
}

/** Is the centre of grid cell (col, row) inside the hexagon? Cells of the terrain / walk grids outside are RIM. */
export function hexCellInside(col: number, row: number, cell: number): boolean {
  return inHex(col * cell + cell / 2, row * cell + cell / 2);
}

/**
 * Is the whole square chunk (col, row) of `size` px strictly outside the hexagon? A chunk that only
 * touches the boundary (an edge or a vertex) counts as inside and is baked. Chunks outside are not
 * baked: one rim fill (GEN.RIM_CHUNKS of the 16 × 16 chunks of a tile).
 */
export function hexChunkOutside(col: number, row: number, size: number): boolean {
  const x0 = col * size;
  const y0 = row * size;
  const x1 = x0 + size;
  const y1 = y0 + size;
  if (x1 < CX - R || x0 > CX + R || y1 < CY - A || y0 > CY + A) return true;
  for (const p of HEX_HALF_PLANES) {
    const s = (x: number, y: number) => p.nx * (x - CX) + p.ny * (y - CY);
    if (s(x0, y0) > HEX_EDGE_LIMIT && s(x1, y0) > HEX_EDGE_LIMIT && s(x0, y1) > HEX_EDGE_LIMIT && s(x1, y1) > HEX_EDGE_LIMIT) return true;
  }
  return false;
}
