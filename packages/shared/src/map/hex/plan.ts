/**
 * Plan of a hex tile (docs/HEX_WORLD.md §6.2 steps 2, 4–6 and §8): the edges (gates, home, rim), the
 * T1 extracts on the home edge, the POI zones in the hex corners (and the T1 centre), the road
 * network, the river, the T1 spawn band and the T2 paid exit. Pure placement on the generator's
 * context; tile.ts runs the steps in the order the rng streams expect.
 *
 * Integer hex math only (map/hex rule: no √3, no trig, no square roots): distances are compared
 * squared, road bends are offset along the unnormalised perpendicular, points toward the centre use
 * the known centre–vertex distance R.
 */
import type { Rect } from "../../geometry.js";
import type { Rng } from "../../rng.js";
import { EDGE_SLOTS, EVAC, GATE, GEN, TILE, type Biome, type EdgeSlot, type TileTier } from "../../world-rules.js";
import type { GenCtx } from "../context.js";
import { RIVER_BANK, RIVER_HALF_WIDTH } from "../steppe.js";
import { ROAD_MASK, ZONE_GROUND } from "../terrain.js";
import { TERRAIN, type ExtractSpot, type MapSide, type Road, type Zone } from "../types.js";
import { distSqPointPolyline, overlaps } from "../util.js";
import { applyRim, paintTileForest } from "./biomes.js";
import { circleHitsCorridor, rectHitsCorridor, reserveCorridor } from "./gates.js";
import type { EdgeKind } from "./layout.js";
import { CORNER_NAME, ZONE_KIND_LABEL, type ZonePlan } from "./recipe.js";
import { HEX_VERTICES, edgeToXY, hexDepth, hexGateCentre } from "./shape.js";

const { CX, CY, R } = TILE.HEX;

/** What the generator needs to know about a tile (tile.ts tileDef builds it from a layout). */
export interface TileDef {
  /** "hex/<layoutId>/<q>/<r>". */
  mapId: string;
  layoutId: string;
  key: string;
  q: number;
  r: number;
  name: string;
  tier: TileTier;
  biome: Biome;
  /** The six edges by slot. */
  edges: ReadonlyArray<{ readonly slot: EdgeSlot; readonly kind: EdgeKind; readonly to: string | null }>;
  /** Layout seed of the tile (tileSeed), never the match seed. */
  seed: number;
}

export const d2 = (ax: number, ay: number, bx: number, by: number): number => (ax - bx) * (ax - bx) + (ay - by) * (ay - by);

/** Squared distance from a point to a rect (0 inside). */
export function rectDist2(r: Rect, x: number, y: number): number {
  const dx = x < r.x ? r.x - x : x > r.x + r.w ? x - (r.x + r.w) : 0;
  const dy = y < r.y ? r.y - y : y > r.y + r.h ? y - (r.y + r.h) : 0;
  return dx * dx + dy * dy;
}

/** Do two segments cross (proper or touching)? Cross products only. */
function segmentsCross(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number): boolean {
  const o = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) => Math.sign((qx - px) * (ry - py) - (qy - py) * (rx - px));
  const o1 = o(ax, ay, bx, by, cx, cy), o2 = o(ax, ay, bx, by, dx, dy), o3 = o(cx, cy, dx, dy, ax, ay), o4 = o(cx, cy, dx, dy, bx, by);
  return o1 !== o2 && o3 !== o4;
}

/** Number of crossings of two flat polylines (each pair of segments counts once). */
export function polylineCrossings(a: readonly number[], b: readonly number[]): Array<{ x: number; y: number }> {
  const out: Array<{ x: number; y: number }> = [];
  for (let i = 0; i + 3 < a.length; i += 2) {
    for (let j = 0; j + 3 < b.length; j += 2) {
      const ax = a[i]!, ay = a[i + 1]!, bx = a[i + 2]!, by = a[i + 3]!;
      const cx = b[j]!, cy = b[j + 1]!, dx = b[j + 2]!, dy = b[j + 3]!;
      if (!segmentsCross(ax, ay, bx, by, cx, cy, dx, dy)) continue;
      const den = (bx - ax) * (dy - cy) - (by - ay) * (dx - cx);
      if (den === 0) continue;
      const t = ((cx - ax) * (dy - cy) - (cy - ay) * (dx - cx)) / den;
      out.push({ x: Math.round(ax + (bx - ax) * t), y: Math.round(ay + (by - ay) * t) });
    }
  }
  return out;
}

/** Square quadrant of an edge slot (the legacy MapSide of spawns and extracts): N, NE/SE → E, S, SW/NW → W. */
export function sideOfSlot(slot: EdgeSlot): MapSide {
  return slot === 0 ? 0 : slot === 3 ? 2 : slot === 1 || slot === 2 ? 1 : 3;
}

/** Square quadrant of a point (for extracts not on an edge). */
export function sideOfPoint(x: number, y: number): MapSide {
  const dx = x - CX, dy = y - CY;
  if (Math.abs(dy) >= Math.abs(dx)) return dy < 0 ? 0 : 2;
  return dx > 0 ? 1 : 3;
}

/** Point `inset` px from vertex k toward the centre (|centre − vertex| = R exactly). */
export function vertexInset(k: number, inset: number): { x: number; y: number } {
  const v = HEX_VERTICES[k]!;
  return { x: v.x + Math.round(((CX - v.x) * inset) / R), y: v.y + Math.round(((CY - v.y) * inset) / R) };
}

/** Vertices of edge `slot`: k − 1 and k (vertex k is the clockwise end of edge k). */
export function edgeVertices(slot: EdgeSlot): [number, number] {
  return [(slot + 5) % 6, slot];
}

/** Gate centres of the `gate` edges. */
export function gateCentres(def: TileDef): Array<{ slot: EdgeSlot; x: number; y: number }> {
  return def.edges.filter((e) => e.kind === "gate").map((e) => ({ slot: e.slot, ...hexGateCentre(e.slot) }));
}

// ---------------------------------------------------------------- step 2: edges, E0–E2

/** Reserve every gate corridor; on T1 place E0 on the home edge and E1 / E2 at its two vertices (HW §8.1). */
export function planEdges(ctx: GenCtx, def: TileDef): void {
  for (const e of def.edges) if (e.kind === "gate") reserveCorridor(ctx, e.slot);
  const home = def.edges.find((e) => e.kind === "home");
  if (!home || EVAC.BY_TIER[def.tier] !== "free") return;
  const closesAtMs = TILE.CYCLE_MS - EVAC.EARLY_CLOSE_MS;
  const e0 = edgeToXY(home.slot, 0, EVAC.E0.V);
  addExtract(ctx, { id: "E0", name: EVAC.E0.NAME, x: e0.x, y: e0.y, r: EVAC.E0.R, side: sideOfSlot(home.slot), kind: "always" });
  edgeVertices(home.slot).forEach((k, i) => {
    const p = vertexInset(k, EVAC.E12.VERTEX_INSET_PX);
    addExtract(ctx, { id: `E${i + 1}`, name: `${CORNER_NAME[k]} Trail`, x: p.x, y: p.y, r: EVAC.E0.R, side: sideOfPoint(p.x, p.y), kind: "early", closesAtMs });
  });
}

function addExtract(ctx: GenCtx, e: ExtractSpot): void {
  ctx.extracts.push(e);
  const m = e.r + 64;
  ctx.reserve({ x: e.x - m, y: e.y - m, w: 2 * m, h: 2 * m });
}

// ---------------------------------------------------------------- step 4: zones

const ZONE_GRID = Math.round(GEN.ZONE_GRID_BLOCKS * TILE.BLOCK);
const ZONE_EDGE_MARGIN = GEN.ZONE_EDGE_MARGIN_BLOCKS * TILE.BLOCK;
const ZONE_SITE_MARGIN = Math.round(GEN.ZONE_SITE_MARGIN_BLOCKS * TILE.BLOCK);
const ZONE_GAP = Math.round(GEN.ZONE_GAP_BLOCKS * TILE.BLOCK);

/** Does a zone rect pass every placement rule of HW §6.2 step 4? */
function zoneFits(r: Rect, placed: readonly Zone[], def: TileDef, field: Rect | null, extracts: readonly ExtractSpot[]): boolean {
  const x1 = r.x + r.w, y1 = r.y + r.h;
  if (hexDepth(r.x, r.y) < ZONE_EDGE_MARGIN || hexDepth(x1, r.y) < ZONE_EDGE_MARGIN || hexDepth(r.x, y1) < ZONE_EDGE_MARGIN || hexDepth(x1, y1) < ZONE_EDGE_MARGIN) return false;
  if (field && overlaps(r, field, ZONE_SITE_MARGIN)) return false;
  for (const z of placed) if (overlaps(r, z.rect, ZONE_GAP)) return false;
  const clear = GATE.CLEAR.ZONES * GATE.CLEAR.ZONES;
  for (const e of def.edges) {
    if (e.kind !== "gate") continue;
    const g = hexGateCentre(e.slot);
    if (rectDist2(r, g.x, g.y) < clear) return false;
    if (rectHitsCorridor(e.slot, r, GEN.ZONE_CORRIDOR_PAD_PX)) return false;
  }
  for (const e of extracts) if (rectDist2(r, e.x, e.y) < (e.r + GEN.ZONE_EXTRACT_CLEAR_PX) * (e.r + GEN.ZONE_EXTRACT_CLEAR_PX)) return false;
  return true;
}

/**
 * Place the recipe's zones (HW §6.3): a centre zone (T1's L) on the hex centre, corner zones one per
 * hex corner in the seeded corner order (on T1 the two corners of the home edge come last: E1 / E2
 * sit there). A corner zone takes the grid position nearest to its vertex (jittered by the seed) that
 * passes every rule — as deep into its corner as the margins let it, which leaves the middle to the
 * others; a size that does not fit shrinks in 64 px steps to its class floor, then the zone tries the
 * remaining corners. An attempt that leaves a zone out is redrawn (GEN.ZONE_ATTEMPTS); the fullest
 * attempt wins and validateTile reports a short recipe.
 */
export function placeZones(ctx: GenCtx, def: TileDef, plans: readonly ZonePlan[], rng: Rng, field: Rect | null): Zone[] {
  let best: Zone[] = [];
  for (let a = 0; a < GEN.ZONE_ATTEMPTS; a++) {
    const got = placeZonesOnce(ctx, def, plans, rng, field);
    if (got.length > best.length) best = got;
    if (best.length === plans.length) break;
  }
  return best;
}


function placeZonesOnce(ctx: GenCtx, def: TileDef, plans: readonly ZonePlan[], rng: Rng, field: Rect | null): Zone[] {
  const homeSlot = def.edges.find((e) => e.kind === "home")?.slot;
  const homeVerts: number[] = homeSlot === undefined ? [] : edgeVertices(homeSlot);
  const corners = [0, 1, 2, 3, 4, 5];
  for (let i = corners.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const t = corners[i]!;
    corners[i] = corners[j]!;
    corners[j] = t;
  }
  const free = [...corners.filter((k) => !homeVerts.includes(k)), ...corners.filter((k) => homeVerts.includes(k))];
  const placed: Zone[] = [];
  const sizeOf = (p: ZonePlan) => p.minPx + Math.floor((rng() * (p.maxPx - p.minPx + 1)) / 64) * 64;
  for (const p of plans) {
    const want = Math.min(p.maxPx, Math.max(p.minPx, sizeOf(p)));
    const wantH = Math.min(p.maxPx, Math.max(p.minPx, sizeOf(p)));
    if (p.at === "centre") {
      for (let s = 0; s <= 8; s++) {
        const w = Math.max(p.minPx, want - 64 * s), h = Math.max(p.minPx, wantH - 64 * s);
        const r = { x: CX - Math.round(w / 2), y: CY - Math.round(h / 2), w, h };
        if (!zoneFits(r, placed, def, field, ctx.extracts)) continue;
        placed.push(makeZone(p, r, `${def.name} ${ZONE_KIND_LABEL[p.kind]}`));
        break;
      }
      continue;
    }
    const jx = Math.floor(rng() * (2 * GEN.ZONE_CORNER_JITTER_PX + 1)) - GEN.ZONE_CORNER_JITTER_PX, jy = Math.floor(rng() * (2 * GEN.ZONE_CORNER_JITTER_PX + 1)) - GEN.ZONE_CORNER_JITTER_PX;
    let done = false;
    for (let ci = 0; ci < free.length && !done; ci++) {
      const k = free[ci]!;
      const v = HEX_VERTICES[k]!;
      const tx = v.x + jx, ty = v.y + jy;
      for (let w = want, h = wantH; !done; w -= 64, h -= 64) {
        const ww = Math.max(p.minPx, w), hh = Math.max(p.minPx, h);
        const best = bestPosition(ww, hh, tx, ty, (r) => zoneFits(r, placed, def, field, ctx.extracts) && cornerOf(r) === k);
        if (best) {
          placed.push(makeZone(p, best, `${CORNER_NAME[k]} ${ZONE_KIND_LABEL[p.kind]}`));
          free.splice(ci, 1);
          done = true;
        }
        if (ww === p.minPx && hh === p.minPx) break;
      }
    }
  }
  return placed;
}

/** The corner (vertex index) a rect's centre lies toward: the vertex nearest to it. */
function cornerOf(r: Rect): number {
  const x = r.x + r.w / 2, y = r.y + r.h / 2;
  let best = 0, bd = Infinity;
  HEX_VERTICES.forEach((v, k) => {
    const d = d2(v.x, v.y, x, y);
    if (d < bd) {
      bd = d;
      best = k;
    }
  });
  return best;
}

/** The ZONE_GRID position of a w × h rect whose centre is nearest (tx, ty) and passes `ok` (scan order breaks ties). */
function bestPosition(w: number, h: number, tx: number, ty: number, ok: (r: Rect) => boolean): Rect | null {
  const span = 4_608;
  const x0 = Math.floor((tx - w / 2 - span) / ZONE_GRID) * ZONE_GRID;
  const y0 = Math.floor((ty - h / 2 - span) / ZONE_GRID) * ZONE_GRID;
  const cand: Array<{ d: number; x: number; y: number }> = [];
  for (let y = y0; y <= ty - h / 2 + span; y += ZONE_GRID) {
    for (let x = x0; x <= tx - w / 2 + span; x += ZONE_GRID) {
      if (x < 0 || y < 0 || x + w > TILE.SIZE || y + h > TILE.SIZE) continue;
      cand.push({ d: d2(x + w / 2, y + h / 2, tx, ty), x, y });
    }
  }
  cand.sort((a, b) => a.d - b.d || a.y - b.y || a.x - b.x);
  for (const c of cand) {
    const r = { x: c.x, y: c.y, w, h };
    if (ok(r)) return r;
  }
  return null;
}

function makeZone(p: ZonePlan, rect: Rect, name: string): Zone {
  return { id: p.id, name, kind: p.kind, tier: p.tier, rect, ...(p.boss ? { boss: p.boss } : {}) };
}

// ---------------------------------------------------------------- step 5: roads

export interface RoadPlan {
  /** Where every gate / home road meets the network: the hub (yard centre on T2–T4, hex centre on T1). */
  hub: { x: number; y: number };
  /** Road polyline per gate / home slot (gate centre → hub). */
  bySlot: Map<EdgeSlot, number[]>;
  /** Ids of the roads NPC road camps may sit on (gate, home and link roads; no zone streets). */
  campRoads: string[];
  /** The convoy gate pair (T2–T4, at least two gates): the two gate centres farthest apart. */
  convoy: [EdgeSlot, EdgeSlot] | null;
}

const ROAD = { asphalt: GEN.ROAD_ASPHALT_PX, dirt: GEN.ROAD_DIRT_PX, rail: 128 } as const;

function addRoad(ctx: GenCtx, id: string, kind: Road["kind"], pts: number[]): void {
  ctx.roads.push({ kind, width: ROAD[kind], pts });
  ctx.roadIds.push(id);
}

/** A bend between a and b: the midpoint pushed sideways by s × |ab| (unnormalised perpendicular), kept inside. */
function bend(rng: Rng, ax: number, ay: number, bx: number, by: number, maxS: number): [number, number] {
  const s = (rng() * 2 - 1) * maxS;
  const mx = Math.round((ax + bx) / 2 - (by - ay) * s), my = Math.round((ay + by) / 2 + (bx - ax) * s);
  return hexDepth(mx, my) >= 800 ? [mx, my] : [Math.round((ax + bx) / 2), Math.round((ay + by) / 2)];
}

/**
 * Roads (HW §6.2 step 5): zone streets first (a village's N–S street, a checkpoint's W–E road, the
 * rail yard's two side tracks, the T1 town's crossroads); then a road from every gate and the home
 * edge — straight down its corridor, then bent toward the hub; then the zones join the network by a
 * minimum spanning tree over the hub and the zone centres (a zone centred on the hub counts as the hub)
 * plus GEN.ROAD_EXTRA_EDGES shortest extra links. Gate roads of the convoy pair (and the home road) are asphalt, the rest dirt.
 */
export function planRoads(ctx: GenCtx, def: TileDef, zones: readonly Zone[], hub: { x: number; y: number }, rng: Rng): RoadPlan {
  for (const z of zones) {
    const { x, y, w, h } = z.rect;
    const mx = x + Math.round(w / 2), my = y + Math.round(h / 2);
    if (z.kind === "village" && z.rect.w >= GEN.ZONE_SIZES.L[0] * TILE.BLOCK) {
      addRoad(ctx, `town-ew:${z.id}`, "asphalt", [x - 192, my, x + w + 192, my]);
      addRoad(ctx, `town-ns:${z.id}`, "dirt", [mx, y - 192, mx, y + h + 192]);
    } else if (z.kind === "village") {
      addRoad(ctx, `street:${z.id}`, "dirt", [mx, y - 160, mx, y + h + 160]);
    } else if (z.kind === "checkpoint") {
      addRoad(ctx, `street:${z.id}`, "dirt", [x - 160, my, x + w + 160, my]);
    } else if (z.kind === "rail") {
      const yn = y + Math.round(h * 0.34), ys = y + Math.round(h * 0.66);
      addRoad(ctx, `track-n:${z.id}`, "rail", [x + 64, yn, x + w - 64, yn]);
      addRoad(ctx, `track-s:${z.id}`, "rail", [x + 64, ys, x + w - 64, ys]);
    }
  }
  const gates = def.edges.filter((e) => e.kind === "gate");
  let convoy: [EdgeSlot, EdgeSlot] | null = null;
  if (def.tier >= 2 && gates.length >= 2) {
    let best = -1;
    for (let i = 0; i < gates.length; i++) {
      for (let j = i + 1; j < gates.length; j++) {
        const a = hexGateCentre(gates[i]!.slot), b = hexGateCentre(gates[j]!.slot);
        const d = d2(a.x, a.y, b.x, b.y);
        if (d > best) {
          best = d;
          convoy = [gates[i]!.slot, gates[j]!.slot];
        }
      }
    }
  }
  const bySlot = new Map<EdgeSlot, number[]>();
  const campRoads: string[] = [];
  for (const e of def.edges) {
    if (e.kind === "rim") continue;
    const g = hexGateCentre(e.slot);
    const out = edgeToXY(e.slot, 0, GATE.CORRIDOR.V + 256);
    const [bx, by] = bend(rng, out.x, out.y, hub.x, hub.y, 0.12);
    const pts = [g.x, g.y, out.x, out.y, bx, by, hub.x, hub.y];
    const asphalt = e.kind === "home" || (convoy !== null && convoy.includes(e.slot));
    const id = e.kind === "home" ? "home" : `gate:${e.slot}`;
    addRoad(ctx, id, asphalt ? "asphalt" : "dirt", pts);
    bySlot.set(e.slot, pts);
    campRoads.push(id);
  }
  // Zones join the hub component: Kruskal over hub + zone centres, squared lengths (same order). A zone
  // centred on the hub (the T1 centre zone) is the hub already: no zero-length link, no duplicate extra.
  const centres = zones.map((z) => ({ x: z.rect.x + Math.round(z.rect.w / 2), y: z.rect.y + Math.round(z.rect.h / 2) }));
  const nodes = [hub, ...centres.filter((c) => c.x !== hub.x || c.y !== hub.y)];
  const edges: Array<{ a: number; b: number; d: number }> = [];
  for (let a = 0; a < nodes.length; a++) for (let b = a + 1; b < nodes.length; b++) edges.push({ a, b, d: d2(nodes[a]!.x, nodes[a]!.y, nodes[b]!.x, nodes[b]!.y) });
  edges.sort((p, q) => p.d - q.d || p.a - q.a || p.b - q.b);
  const parent = nodes.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  const tree: typeof edges = [];
  const rest: typeof edges = [];
  for (const e of edges) {
    const ra = find(e.a), rb = find(e.b);
    if (ra === rb) {
      rest.push(e);
      continue;
    }
    parent[ra] = rb;
    tree.push(e);
  }
  const links = [...tree, ...rest.slice(0, GEN.ROAD_EXTRA_EDGES)];
  links.forEach((e, i) => {
    const a = nodes[e.a]!, b = nodes[e.b]!;
    const [bx, by] = bend(rng, a.x, a.y, b.x, b.y, 0.1);
    const id = `link:${i}`;
    addRoad(ctx, id, "dirt", [a.x, a.y, bx, by, b.x, b.y]);
    campRoads.push(id);
  });
  return { hub, bySlot, campRoads, convoy };
}

// ---------------------------------------------------------------- step 6: river

export interface RiverPlan {
  /** Centre line, flat [x0, y0, …]: a mouth on the edge, the course inside, the other mouth; empty when the tile has none. */
  pts: number[];
  /** Ford points: where SHALLOW bands cross the water when the roads give fewer than GEN.RIVER_MIN_CROSSINGS bridges. */
  fords: Array<{ x: number; y: number }>;
}

/** River banks keep off gate corridors by this much (half width, bank, 96 px). */
const RIVER_CORRIDOR_PAD = RIVER_HALF_WIDTH + RIVER_BANK + 96;
/** Mouths every RIVER_MOUTH_STEP px along an edge; the two mouths at least GEN.RIVER_MIN_SPAN_PX apart (a river crosses the tile, it does not nick a corner). */
const RIVER_MOUTH_STEP = 128;
/** The margin the course's search cells (GEN.RIVER_CELL_PX) keep beyond the rules (≥ half a cell diagonal: a step between two free cells stays clear). */
const RIVER_CELL_MARGIN = 64;
/** Fords stay this deep inside (GEN.RIVER_FORD_SEP_PX from bridges and from each other). */
const FORD_DEPTH = 600;

/** Is (x, y) clear for the river's centre line by `m` px beyond every rule (the depth aside)? */
function riverPointOk(def: TileDef, zones: readonly Zone[], yard: Rect | null, extracts: readonly ExtractSpot[], x: number, y: number, m: number): boolean {
  const gc = (GEN.RIVER_CLEAR_PX + m) * (GEN.RIVER_CLEAR_PX + m);
  for (const e of def.edges) {
    if (e.kind !== "gate") continue;
    const g = hexGateCentre(e.slot);
    if (d2(g.x, g.y, x, y) < gc) return false;
    if (circleHitsCorridor(e.slot, x, y, RIVER_CORRIDOR_PAD + m)) return false;
  }
  if (yard && rectDist2(yard, x, y) < gc) return false;
  const zc = (GEN.RIVER_ZONE_CLEAR_PX + m) * (GEN.RIVER_ZONE_CLEAR_PX + m);
  for (const z of zones) if (rectDist2(z.rect, x, y) < zc) return false;
  const ec = (GEN.RIVER_EXTRACT_CLEAR_PX + m) * (GEN.RIVER_EXTRACT_CLEAR_PX + m);
  for (const e of extracts) if (d2(e.x, e.y, x, y) < ec) return false;
  return true;
}

/** Is a straight stretch of the course clear (sampled every 64 px; `inner`: deeper than GEN.RIVER_INNER_DEPTH_PX / 2 too)? */
function riverStretchOk(def: TileDef, zones: readonly Zone[], yard: Rect | null, extracts: readonly ExtractSpot[], ax: number, ay: number, bx: number, by: number, inner: boolean): boolean {
  const n = Math.max(1, Math.ceil(Math.max(Math.abs(bx - ax), Math.abs(by - ay)) / 64));
  for (let s = 0; s <= n; s++) {
    const x = ax + ((bx - ax) * s) / n, y = ay + ((by - ay) * s) / n;
    if (inner && hexDepth(x, y) < GEN.RIVER_INNER_DEPTH_PX / 2) return false;
    if (!riverPointOk(def, zones, yard, extracts, x, y, 0)) return false;
  }
  return true;
}

/** A mouth of the river: the point on the edge, where its course starts inside, the search cell there. */
interface Mouth {
  slot: EdgeSlot;
  x: number;
  y: number;
  ex: number;
  ey: number;
  cell: number;
}

/** Does the tile roll a river (GEN.BIOMES[b].river, the first draw of the "river" stream)? */
export function rollRiver(def: TileDef, rng: Rng): boolean {
  return rng() < GEN.BIOMES[def.biome].river;
}

/**
 * The river's course (HW §6.2 step 6) on a tile that rolled one (rollRiver): from a mouth on one edge
 * to a mouth on another, GEN.RIVER_MIN_SPAN_PX apart. A mouth is any point of a `rim` edge, or of a gate /
 * home edge farther than GEN.RIVER_CLEAR_PX from its middle (the stretches toward its vertices) —
 * never through a gate. The centre line keeps GEN.RIVER_CLEAR_PX from gate centres and from the yard,
 * its banks off every corridor, GEN.RIVER_ZONE_CLEAR_PX from zones, GEN.RIVER_EXTRACT_CLEAR_PX from extracts, and runs
 * deeper than GEN.RIVER_INNER_DEPTH_PX between its mouths. The course is found on a GEN.RIVER_CELL_PX grid of free
 * cells (each clear by RIVER_CELL_MARGIN more): seeded mouth pairs in one connected region (the
 * farther third of the candidates), then Dijkstra from one mouth to the other with integer step costs
 * (10 / 14), a penalty near anything it keeps clear of and a seeded per-cell noise, so it meanders
 * through the gaps; the cell path is simplified (GEN.RIVER_SIMPLIFY_PX, every stretch re-checked against
 * the rules). On T1 mouths where no spawn may stand anyway (by a gate, by E0) are tried first. Fords are added where the roads cross it fewer than GEN.RIVER_MIN_CROSSINGS times; a pair
 * that cannot get them is skipped; GEN.RIVER_PAIRS pairs without a course — none (planTile then redraws
 * the zones, the second half of the GEN.RIVER_ZONE_REDRAWS layouts with a new yard shift too).
 */
export function planRiver(ctx: GenCtx, def: TileDef, zones: readonly Zone[], yard: Rect | null, rng: Rng): RiverPlan {
  const extracts = ctx.extracts;
  const cols = Math.ceil(TILE.SIZE / GEN.RIVER_CELL_PX), rows = cols, n = cols * rows;
  const centre = (i: number): [number, number] => [(i % cols) * GEN.RIVER_CELL_PX + GEN.RIVER_CELL_PX / 2, Math.floor(i / cols) * GEN.RIVER_CELL_PX + GEN.RIVER_CELL_PX / 2];
  const free = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const [x, y] = centre(i);
    if (hexDepth(x, y) < GEN.RIVER_INNER_DEPTH_PX + RIVER_CELL_MARGIN) continue;
    if (riverPointOk(def, zones, yard, extracts, x, y, RIVER_CELL_MARGIN)) free[i] = 1;
  }
  // Mouths: along every edge (half a step off its vertices, so a mouth is on one edge only), the
  // course starting at the first free cell inward from it.
  const mouths: Mouth[] = [];
  const half = R / 2;
  for (const e of def.edges) {
    for (let u = -half + RIVER_MOUTH_STEP / 2; u < half; u += RIVER_MOUTH_STEP) {
      if (e.kind !== "rim" && Math.abs(u) < GEN.RIVER_CLEAR_PX) continue;
      const m = edgeToXY(e.slot, u, 0);
      for (let v = GEN.RIVER_INNER_DEPTH_PX; v <= 2 * GEN.RIVER_INNER_DEPTH_PX; v += GEN.RIVER_CELL_PX) {
        const p = edgeToXY(e.slot, u, v);
        const cell = Math.floor(p.y / GEN.RIVER_CELL_PX) * cols + Math.floor(p.x / GEN.RIVER_CELL_PX);
        if (!free[cell]) continue;
        if (riverStretchOk(def, zones, yard, extracts, m.x, m.y, p.x, p.y, false)) mouths.push({ slot: e.slot, x: m.x, y: m.y, ex: p.x, ey: p.y, cell });
        break;
      }
    }
  }
  if (mouths.length < 2) return { pts: [], fords: [] };
  // Regions of free cells (8-connected, no corner cutting): a pair of mouths must share one.
  const region = new Int32Array(n).fill(-1);
  const queue = new Int32Array(n);
  const step = (i: number, k: number): number => {
    const c = i % cols, r = Math.floor(i / cols);
    const [dc, dr] = NEIGHBOURS[k]!;
    const nc = c + dc, nr = r + dr;
    if (nc < 0 || nr < 0 || nc >= cols || nr >= rows) return -1;
    const j = nr * cols + nc;
    if (!free[j]) return -1;
    if (dc !== 0 && dr !== 0 && (!free[r * cols + nc] || !free[nr * cols + c])) return -1;
    return j;
  };
  let regions = 0;
  for (let i0 = 0; i0 < n; i0++) {
    if (!free[i0] || region[i0] !== -1) continue;
    let head = 0, tail = 0;
    queue[tail++] = i0;
    region[i0] = regions;
    while (head < tail) {
      const i = queue[head++]!;
      for (let k = 0; k < 8; k++) {
        const j = step(i, k);
        if (j < 0 || region[j] !== -1) continue;
        region[j] = regions;
        queue[tail++] = j;
      }
    }
    regions++;
  }
  // Clearance in cells (chamfer distance to the nearest non-free cell) and the seeded noise: the costs.
  const clr = chamferDistance(free, cols, rows);
  const cost = new Int32Array(n);
  for (let i = 0; i < n; i++) cost[i] = Math.max(0, RIVER_CLEAR_WANT - clr[i]!) * 6 + Math.floor(rng() * 9);
  const shuffled = mouths.map((_, i) => i);
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const t = shuffled[i]!;
    shuffled[i] = shuffled[j]!;
    shuffled[j] = t;
  }
  // On T1 a mouth where no spawn may stand anyway (GATE.CLEAR.SPAWNS of a gate, E0_CLEAR_PX of E0)
  // goes first: a mouth elsewhere cuts the spawn band and can leave a tile short of T1_SPAWNS_MIN.
  const spawnFree = (m: Mouth): boolean => {
    if (def.tier !== 1) return true;
    if (def.edges.some((e) => e.kind === "gate" && d2(hexGateCentre(e.slot).x, hexGateCentre(e.slot).y, m.x, m.y) < GATE.CLEAR.SPAWNS * GATE.CLEAR.SPAWNS)) return true;
    const e0 = extracts.find((e) => e.id === "E0");
    return e0 !== undefined && d2(e0.x, e0.y, m.x, m.y) < EVAC.T1_SPAWN.E0_CLEAR_PX * EVAC.T1_SPAWN.E0_CLEAR_PX;
  };
  const order = [...shuffled.filter((i) => spawnFree(mouths[i]!)), ...shuffled.filter((i) => !spawnFree(mouths[i]!))];
  const span2 = GEN.RIVER_MIN_SPAN_PX * GEN.RIVER_MIN_SPAN_PX;
  let tried = 0;
  for (const ai of order) {
    if (tried >= GEN.RIVER_PAIRS) break;
    const a = mouths[ai]!;
    const all = mouths.filter((b) => b.slot !== a.slot && region[b.cell] === region[a.cell] && d2(a.x, a.y, b.x, b.y) >= span2);
    const free = all.filter(spawnFree);
    const cands = free.length > 0 ? free : all;
    if (cands.length === 0) continue;
    tried++;
    // Longer rivers first: a seeded pick among the farthest third of the candidates.
    cands.sort((p, q) => d2(a.x, a.y, q.x, q.y) - d2(a.x, a.y, p.x, p.y) || p.slot - q.slot || p.x - q.x || p.y - q.y);
    const b = cands[Math.floor(rng() * Math.ceil(cands.length / 3))]!;
    const path = riverCourse(a.cell, b.cell, n, cost, step);
    if (!path) continue;
    const course: number[] = [a.ex, a.ey];
    for (let k = 1; k < path.length - 1; k++) course.push(...centre(path[k]!));
    course.push(b.ex, b.ey);
    const inner = simplifyCourse(course, (ax, ay, bx, by) => riverStretchOk(def, zones, yard, extracts, ax, ay, bx, by, true));
    if (!inner) continue;
    const pts = [a.x, a.y, ...inner, b.x, b.y];
    const fords = riverFords(ctx, pts);
    if (fords === null) continue;
    return { pts, fords };
  }
  return { pts: [], fords: [] };
}

/** Neighbour steps of the course search: four straight (cost 10), four diagonal (cost 14). */
const NEIGHBOURS: ReadonlyArray<readonly [number, number]> = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
/** Cells of clearance below which a course cell costs extra (it keeps to the middle of a gap). */
const RIVER_CLEAR_WANT = 4;

/** Chamfer distance (in cells, 8-neighbour) of every free cell to the nearest blocked one; integers. */
function chamferDistance(free: Uint8Array, cols: number, rows: number): Int32Array {
  const big = cols + rows;
  const d = new Int32Array(cols * rows);
  for (let i = 0; i < d.length; i++) d[i] = free[i] ? big : 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      if (d[i] === 0) continue;
      let v = d[i]!;
      if (c > 0) v = Math.min(v, d[i - 1]! + 1);
      if (r > 0) {
        v = Math.min(v, d[i - cols]! + 1);
        if (c > 0) v = Math.min(v, d[i - cols - 1]! + 1);
        if (c < cols - 1) v = Math.min(v, d[i - cols + 1]! + 1);
      }
      d[i] = v;
    }
  }
  for (let r = rows - 1; r >= 0; r--) {
    for (let c = cols - 1; c >= 0; c--) {
      const i = r * cols + c;
      if (d[i] === 0) continue;
      let v = d[i]!;
      if (c < cols - 1) v = Math.min(v, d[i + 1]! + 1);
      if (r < rows - 1) {
        v = Math.min(v, d[i + cols]! + 1);
        if (c < cols - 1) v = Math.min(v, d[i + cols + 1]! + 1);
        if (c > 0) v = Math.min(v, d[i + cols - 1]! + 1);
      }
      d[i] = v;
    }
  }
  return d;
}

/**
 * Cheapest course from cell `from` to cell `to` (Dijkstra, binary heap of (cost, cell) with the cell
 * index breaking ties): a step costs 10 straight / 14 diagonal plus the cost of the cell it enters.
 */
function riverCourse(from: number, to: number, n: number, cost: Int32Array, step: (i: number, k: number) => number): number[] | null {
  const dist = new Int32Array(n).fill(0x7fffffff);
  const prev = new Int32Array(n).fill(-1);
  const heapD: number[] = [];
  const heapI: number[] = [];
  const less = (a: number, b: number) => heapD[a]! < heapD[b]! || (heapD[a] === heapD[b] && heapI[a]! < heapI[b]!);
  const swap = (a: number, b: number) => {
    const d = heapD[a]!, i = heapI[a]!;
    heapD[a] = heapD[b]!;
    heapI[a] = heapI[b]!;
    heapD[b] = d;
    heapI[b] = i;
  };
  const push = (d: number, i: number) => {
    heapD.push(d);
    heapI.push(i);
    for (let k = heapD.length - 1; k > 0; ) {
      const p = (k - 1) >> 1;
      if (!less(k, p)) break;
      swap(k, p);
      k = p;
    }
  };
  const pop = (): [number, number] => {
    const top: [number, number] = [heapD[0]!, heapI[0]!];
    const ld = heapD.pop()!, li = heapI.pop()!;
    if (heapD.length > 0) {
      heapD[0] = ld;
      heapI[0] = li;
      for (let k = 0; ; ) {
        const l = 2 * k + 1, r = l + 1;
        let m = k;
        if (l < heapD.length && less(l, m)) m = l;
        if (r < heapD.length && less(r, m)) m = r;
        if (m === k) break;
        swap(k, m);
        k = m;
      }
    }
    return top;
  };
  dist[from] = 0;
  push(0, from);
  while (heapD.length > 0) {
    const [d, i] = pop();
    if (d !== dist[i]) continue;
    if (i === to) break;
    for (let k = 0; k < 8; k++) {
      const j = step(i, k);
      if (j < 0) continue;
      const nd = d + (k < 4 ? 10 : 14) + cost[j]!;
      if (nd < dist[j]!) {
        dist[j] = nd;
        prev[j] = i;
        push(nd, j);
      }
    }
  }
  if (prev[to] === -1 && to !== from) return null;
  const path: number[] = [];
  for (let i = to; i !== -1; i = prev[i]!) path.push(i);
  return path.reverse();
}

/**
 * Douglas–Peucker over the course (flat [x, y, …]), squared distances only: a stretch stays straight
 * when every point between its ends is within GEN.RIVER_SIMPLIFY_PX of it and `ok` passes it; else it
 * splits at its farthest point (or its middle). Ends are kept; null when a stretch between two
 * neighbouring points of the path fails `ok` (the course is unusable).
 */
function simplifyCourse(pts: readonly number[], ok: (ax: number, ay: number, bx: number, by: number) => boolean): number[] | null {
  const m = pts.length / 2;
  const keep = new Uint8Array(m);
  keep[0] = 1;
  keep[m - 1] = 1;
  const stack: Array<[number, number]> = [[0, m - 1]];
  const tol2 = GEN.RIVER_SIMPLIFY_PX * GEN.RIVER_SIMPLIFY_PX;
  while (stack.length > 0) {
    const [i, j] = stack.pop()!;
    const ax = pts[2 * i]!, ay = pts[2 * i + 1]!, bx = pts[2 * j]!, by = pts[2 * j + 1]!;
    if (j - i < 2) {
      // Neighbouring cells of the searched path: their stretch must pass as it is.
      if (!ok(ax, ay, bx, by)) return null;
      continue;
    }
    const ll = (bx - ax) * (bx - ax) + (by - ay) * (by - ay);
    let worst = -1, at = -1;
    for (let k = i + 1; k < j; k++) {
      const cr = (bx - ax) * (pts[2 * k + 1]! - ay) - (by - ay) * (pts[2 * k]! - ax);
      const dev = cr * cr;
      if (dev > worst) {
        worst = dev;
        at = k;
      }
    }
    if (worst <= tol2 * ll && ok(ax, ay, bx, by)) continue;
    const k = worst > tol2 * ll ? at : (i + j) >> 1;
    keep[k] = 1;
    stack.push([i, k], [k, j]);
  }
  const out: number[] = [];
  for (let k = 0; k < m; k++) if (keep[k]) out.push(pts[2 * k]!, pts[2 * k + 1]!);
  return out;
}

/**
 * Fords of a river course (null: it cannot get GEN.RIVER_MIN_CROSSINGS): where the roads (not the rail)
 * cross it are bridges; fords fill up to the minimum at fractions of its length (Chebyshev steps, no
 * square roots), deeper than FORD_DEPTH and GEN.RIVER_FORD_SEP_PX from bridges and each other.
 */
function riverFords(ctx: GenCtx, pts: readonly number[]): Array<{ x: number; y: number }> | null {
  const bridgeAt: Array<{ x: number; y: number }> = [];
  for (const road of ctx.roads) if (road.kind !== "rail") bridgeAt.push(...polylineCrossings(road.pts, pts));
  const fords: Array<{ x: number; y: number }> = [];
  const sep2 = GEN.RIVER_FORD_SEP_PX * GEN.RIVER_FORD_SEP_PX;
  for (const frac of [1 / 3, 2 / 3, 1 / 2, 1 / 6, 5 / 6, 1 / 4, 3 / 4]) {
    if (bridgeAt.length + fords.length >= GEN.RIVER_MIN_CROSSINGS) break;
    const p = pointAlong(pts, frac);
    if (hexDepth(p.x, p.y) < FORD_DEPTH) continue;
    if (bridgeAt.some((q) => d2(q.x, q.y, p.x, p.y) < sep2) || fords.some((q) => d2(q.x, q.y, p.x, p.y) < sep2)) continue;
    fords.push(p);
  }
  return bridgeAt.length + fords.length >= GEN.RIVER_MIN_CROSSINGS ? fords : null;
}

/** The point at fraction `f` of a polyline's length, measured in Chebyshev steps (max |dx|, |dy|: integers, no square roots). */
export function pointAlong(pts: readonly number[], f: number): { x: number; y: number } {
  let total = 0;
  for (let i = 0; i + 3 < pts.length; i += 2) total += Math.max(Math.abs(pts[i + 2]! - pts[i]!), Math.abs(pts[i + 3]! - pts[i + 1]!));
  let left = f * total;
  for (let i = 0; i + 3 < pts.length; i += 2) {
    const ax = pts[i]!, ay = pts[i + 1]!, bx = pts[i + 2]!, by = pts[i + 3]!;
    const len = Math.max(Math.abs(bx - ax), Math.abs(by - ay));
    if (left <= len && len > 0) return { x: Math.round(ax + ((bx - ax) * left) / len), y: Math.round(ay + ((by - ay) * left) / len) };
    left -= len;
  }
  return { x: pts[pts.length - 2]!, y: pts[pts.length - 1]! };
}

// ---------------------------------------------------------------- step 7: paint

/** Bridge decks (GEN.BRIDGE_PAD_PX wider than the road) reach this far from the crossing. */
const BRIDGE_REACH = 4 * (RIVER_HALF_WIDTH + RIVER_BANK);

/**
 * Ground of the tile (HW §6.2 step 7): forest by biome with RIM outside the hexagon, zone grounds,
 * the yard (GRAVEL, a CONCRETE pad in its middle), the river with its muddy banks, roads (BRIDGE where
 * they cross the water, the deck GEN.BRIDGE_PAD_PX wider), fords (SHALLOW), then the rim again over everything
 * painted past the edge.
 */
export function paintTile(ctx: GenCtx, def: TileDef, rng: Rng, zones: readonly Zone[], site: Rect | null, river: RiverPlan): void {
  const t = ctx.terrain;
  paintTileForest(ctx, def.biome, rng);
  for (const z of zones) {
    const g = ZONE_GROUND[z.kind];
    t.paintRect(z.rect, () => g);
  }
  if (site) {
    t.paintRect(site, () => TERRAIN.GRAVEL);
    const pad = { x: site.x + site.w / 4, y: site.y + site.h / 4, w: site.w / 2, h: site.h / 2 };
    t.paintRect(pad, () => TERRAIN.CONCRETE);
  }
  if (river.pts.length > 0) {
    t.paintPolyline(river.pts, RIVER_HALF_WIDTH + RIVER_BANK, (old) => (old === TERRAIN.WATER ? old : TERRAIN.DIRT));
    t.paintPolyline(river.pts, RIVER_HALF_WIDTH, () => TERRAIN.WATER);
  }
  ctx.river = river.pts;
  ctx.roads.forEach((road) => {
    const kind = road.kind === "asphalt" ? TERRAIN.ASPHALT : road.kind === "rail" ? TERRAIN.GRAVEL : TERRAIN.DIRT;
    const mask = road.kind === "asphalt" ? ROAD_MASK.ASPHALT : road.kind === "rail" ? ROAD_MASK.RAIL : ROAD_MASK.DIRT;
    t.paintPolyline(road.pts, road.width / 2, (old, i) => {
      if (old === TERRAIN.WATER || old === TERRAIN.BRIDGE) {
        // A road over the river is a bridge (rail lines never reach the water: zones keep off it).
        if (road.kind === "rail") return old;
        t.roadMask[i] = ROAD_MASK.ASPHALT;
        return TERRAIN.BRIDGE;
      }
      if (!(mask === ROAD_MASK.RAIL && t.roadMask[i] !== ROAD_MASK.NONE)) t.roadMask[i] = mask;
      return kind;
    });
  });
  // Bridge decks: GEN.BRIDGE_PAD_PX px wider than the road each side near every crossing, so a road that
  // crosses at a slant still leaves a walkable deck between the water rects.
  if (river.pts.length > 0) {
    const reach2 = BRIDGE_REACH * BRIDGE_REACH;
    for (const road of ctx.roads) {
      if (road.kind === "rail") continue;
      for (const c of polylineCrossings(road.pts, river.pts)) {
        t.paintPolyline(road.pts, road.width / 2 + GEN.BRIDGE_PAD_PX, (old, i) => {
          if (old !== TERRAIN.WATER) return old;
          const x = (i % t.cols) * t.cell + t.cell / 2, y = Math.floor(i / t.cols) * t.cell + t.cell / 2;
          if (d2(x, y, c.x, c.y) > reach2) return old;
          t.roadMask[i] = ROAD_MASK.ASPHALT;
          return TERRAIN.BRIDGE;
        });
      }
    }
  }
  for (const f of river.fords) {
    const half = GEN.RIVER_FORD_PX / 2;
    t.paintRect({ x: f.x - half, y: f.y - half, w: GEN.RIVER_FORD_PX, h: GEN.RIVER_FORD_PX }, (old, i) => {
      if (old !== TERRAIN.WATER) return old;
      t.roadMask[i] = ROAD_MASK.DIRT;
      return TERRAIN.SHALLOW;
    });
  }
  applyRim(ctx);
}

// ---------------------------------------------------------------- step 8: T1 spawns, the T2 paid exit

/**
 * T1 spawns (HW §8.4, EVAC.T1_SPAWN): a band BAND_MIN–BAND_MAX px from the hex edge, ≥ MIN_SEP_PX
 * apart; ≥ GATE.CLEAR.SPAWNS from gate centres, ≥ E0_CLEAR_PX from E0, ≥ PORTER_ROAD_CLEAR_PX from the
 * porter roads (from the ring-2 gates to E0); on free, dry ground outside zones. One greedy walk
 * around the whole perimeter (corners included, so two edges never both take a vertex): a spawn at
 * the first point of the band that passes (depths in a seeded order), the next search STEP_PX further
 * on, else SPAWN_WALK_PX on. The walk starts at the home edge's middle (always excluded: E0), at
 * SPAWN_STARTS offsets; the start that fits the most spawns wins. A tile that stays under
 * EVAC.T1_SPAWNS_MIN this way walks again with MIN_SEP_PX as the step, from every phase of that step;
 * still under (~0.04 % of T1 tiles: five gates and the home edge leave short runs of band), the
 * most spawns that finer candidates (SPAWN_PACK_WALK_PX along, every SPAWN_PACK_DEPTH_STEP_PX deep)
 * hold MIN_SEP_PX apart — packSpawns, exact. Reserved like the Steppe's spawns.
 */
export function placeT1Spawns(ctx: GenCtx, def: TileDef, rng: Rng, porter: ReadonlyArray<readonly number[]>): void {
  const S = EVAC.T1_SPAWN;
  const gates = gateCentres(def);
  const e0 = ctx.extracts.find((e) => e.id === "E0");
  const half = R / 2;
  const depths = [450, 375, 525, 300, 600, 412, 488];
  const order = depths.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const t = order[i]!;
    order[i] = order[j]!;
    order[j] = t;
  }
  const fixedOk = (x: number, y: number): boolean => {
    const depth = hexDepth(x, y);
    if (depth < S.BAND_MIN_PX || depth > S.BAND_MAX_PX) return false;
    if (gates.some((g) => d2(g.x, g.y, x, y) < GATE.CLEAR.SPAWNS * GATE.CLEAR.SPAWNS)) return false;
    if (e0 && d2(e0.x, e0.y, x, y) < S.E0_CLEAR_PX * S.E0_CLEAR_PX) return false;
    if (porter.some((p) => distSqPointPolyline(x, y, p) < S.PORTER_ROAD_CLEAR_PX * S.PORTER_ROAD_CLEAR_PX)) return false;
    if (ctx.extracts.some((e) => d2(e.x, e.y, x, y) < (e.r + 400) * (e.r + 400))) return false;
    const k = ctx.terrain.kindAt(x, y);
    if (k === TERRAIN.WATER || k === TERRAIN.SHALLOW || k === TERRAIN.BRIDGE || k === TERRAIN.RIM) return false;
    if (ctx.zones.some((z) => rectDist2(z.rect, x, y) < 64 * 64)) return false;
    return ctx.free({ x: x - 64, y: y - 64, w: 128, h: 128 }, 24);
  };
  // Perimeter samples every `walk` px, edge after edge (cyclic); each with its candidate points by depth.
  type Cand = { x: number; y: number; slot: EdgeSlot };
  const sampleBand = (walk: number, ds: readonly number[]): Cand[][] => {
    const out: Cand[][] = [];
    for (const slot of EDGE_SLOTS) {
      for (let u = -half + walk / 2; u <= half - walk / 2; u += walk) {
        const pts: Cand[] = [];
        for (const d of ds) {
          const p = edgeToXY(slot, u, d);
          if (fixedOk(p.x, p.y)) pts.push({ ...p, slot });
        }
        out.push(pts);
      }
    }
    return out;
  };
  const samples = sampleBand(SPAWN_WALK_PX, order.map((i) => depths[i]!));
  const perEdge = samples.length / EDGE_SLOTS.length;
  const homeSlot = def.edges.find((e) => e.kind === "home")?.slot ?? 0;
  const origin = homeSlot * perEdge + Math.floor(perEdge / 2);
  let best: Cand[] = [];
  // STEP_PX first; a tile that cannot reach EVAC.T1_SPAWNS_MIN that way packs at MIN_SEP_PX (the hard rule).
  for (const step of [S.STEP_PX, S.MIN_SEP_PX]) {
    if (best.length >= EVAC.T1_SPAWNS_MIN) break;
    const stepSamples = Math.round(step / SPAWN_WALK_PX);
    // The packed walk tries every phase of its step (a river's two mouths can cost the 8 starts a spawn).
    const starts = step === S.STEP_PX ? SPAWN_STARTS : Array.from({ length: stepSamples }, (_, i) => i);
    for (const off of starts) {
      const got: Cand[] = [];
      for (let k = 0; k < samples.length; ) {
        const pts = samples[(origin + off + k) % samples.length]!;
        const p = pts.find((q) => got.every((s) => d2(s.x, s.y, q.x, q.y) >= S.MIN_SEP_PX * S.MIN_SEP_PX));
        if (p) {
          got.push(p);
          k += stepSamples;
        } else k++;
      }
      if (got.length > best.length) best = got;
    }
  }
  // Still short (a crowded tile: five gates and the home edge, a zone or the river at the band): the
  // most spawns a finer set of candidates (SPAWN_PACK_WALK_PX, every SPAWN_PACK_DEPTH_STEP_PX of the
  // band) can hold MIN_SEP_PX apart, exactly.
  if (best.length < EVAC.T1_SPAWNS_MIN) {
    const ds: number[] = [];
    for (let d = S.BAND_MIN_PX; d <= S.BAND_MAX_PX; d += SPAWN_PACK_DEPTH_STEP_PX) ds.push(d);
    const fine = sampleBand(SPAWN_PACK_WALK_PX, ds);
    const fineEdge = fine.length / EDGE_SLOTS.length;
    const packed = packSpawns(fine, homeSlot * fineEdge + Math.floor(fineEdge / 2), S.MIN_SEP_PX, SPAWN_PACK_WALK_PX);
    if (packed.length > best.length) best = packed;
  }
  for (const p of best) {
    ctx.spawns.push({ x: p.x, y: p.y, side: sideOfSlot(p.slot), edge: p.slot });
    ctx.reserve({ x: p.x - 80, y: p.y - 80, w: 160, h: 160 });
  }
}

/** Perimeter walk of placeT1Spawns, px, and the start offsets it tries (in samples). */
const SPAWN_WALK_PX = 50;
const SPAWN_STARTS = [0, 2, 4, 6, 8, 10, 12, 14];
/**
 * Walk distance past which two spawn candidates are always MIN_SEP_PX apart, px: along one edge the
 * gap is at least the walk distance; across a 120° corner two edge points a + b apart along the edges
 * are ≥ (a + b)·√3/2 apart, minus two depths of ≤ BAND_MAX_PX — 2 400 px leaves 878 > 800.
 */
const SPAWN_PACK_WINDOW_PX = 2_400;
/** The packing pass' candidates: every 25 px of the walk, every 25 px of the band's depth. */
const SPAWN_PACK_WALK_PX = 25;
const SPAWN_PACK_DEPTH_STEP_PX = 25;

/**
 * The most spawns the perimeter candidates hold MIN_SEP_PX apart (placeT1Spawns' last pass): a longest
 * chain in walk order from the home edge's middle — E0's clearance leaves a gap there, so the cycle is
 * cut without losing a candidate. Each candidate extends the best chain that ends SPAWN_PACK_WINDOW_PX
 * or more behind it (always far enough) or the best one within the window that is ≥ `sep` from it;
 * ties keep the earlier candidate. Exact for these candidates; ~N × window distance tests.
 */
function packSpawns<P extends { x: number; y: number }>(samples: ReadonlyArray<readonly P[]>, origin: number, sep: number, walk: number): P[] {
  const n = samples.length;
  const win = Math.ceil(SPAWN_PACK_WINDOW_PX / walk);
  const pts: P[] = [];
  const first: number[] = [];
  for (let k = 0; k < n; k++) {
    first.push(pts.length);
    for (const p of samples[(origin + k) % n]!) pts.push(p);
  }
  first.push(pts.length);
  const len = new Int32Array(pts.length);
  const prev = new Int32Array(pts.length).fill(-1);
  // upTo[k]: the candidate with the longest chain among samples < k (−1: none).
  const upTo = new Int32Array(n + 1).fill(-1);
  const sep2 = sep * sep;
  for (let k = 0; k < n; k++) {
    const farArg = k - win >= 0 ? upTo[k - win + 1]! : -1;
    const lo = first[Math.max(0, k - win + 1)]!;
    for (let j = first[k]!; j < first[k + 1]!; j++) {
      let arg = farArg;
      let got = farArg >= 0 ? len[farArg]! : 0;
      for (let i = lo; i < first[k]!; i++) {
        if (len[i]! > got && d2(pts[i]!.x, pts[i]!.y, pts[j]!.x, pts[j]!.y) >= sep2) {
          got = len[i]!;
          arg = i;
        }
      }
      len[j] = got + 1;
      prev[j] = arg;
    }
    let top = upTo[k]!;
    for (let j = first[k]!; j < first[k + 1]!; j++) if (top < 0 || len[j]! > len[top]!) top = j;
    upTo[k + 1] = top;
  }
  const chain: P[] = [];
  for (let j = upTo[n]!; j >= 0; j = prev[j]!) chain.push(pts[j]!);
  chain.reverse();
  // Neighbours in the chain are `sep` apart by construction, and along the band so is every other pair
  // (and the last and first, across E0's gap); a spawn that still crowds an earlier one is dropped.
  const out: P[] = [];
  for (const p of chain) if (out.every((q) => d2(q.x, q.y, p.x, p.y) >= sep2)) out.push(p);
  return out;
}

/**
 * The porter roads of a T1 (EVAC.T1_SPAWN.PORTER_ROAD_CLEAR_PX): from each gate toward a ring-2 tile
 * to E0 — its gate road to the hub, then the home road back out.
 */
export function porterRoads(def: TileDef, roads: RoadPlan, ring2: (key: string) => boolean): number[][] {
  const home = def.edges.find((e) => e.kind === "home");
  if (!home) return [];
  const homeRoad = roads.bySlot.get(home.slot) ?? [];
  const out: number[][] = [homeRoad];
  for (const e of def.edges) {
    if (e.kind !== "gate" || e.to === null || !ring2(e.to)) continue;
    const r = roads.bySlot.get(e.slot);
    if (r) out.push(r);
  }
  return out;
}

/**
 * The T2 paid exit "Smuggler's Exit" (HW §8.1, EVAC.PAID): the point farthest from every gate centre
 * (on a 128 px grid) that is ≥ GATE_CLEAR_PX from them, ≥ SITE_CLEAR_PX from the yard, deeper than
 * EDGE_DEPTH_PX, GEN.ZONE_EXTRACT_CLEAR_PX beyond its radius from zones, off water and anything placed,
 * GEN.RIVER_EXTRACT_CLEAR_PX from the river; closes
 * EVAC.EARLY_CLOSE_MS before the wipe.
 */
export function placePaidExit(ctx: GenCtx, def: TileDef, site: Rect | null): ExtractSpot | null {
  if (EVAC.BY_TIER[def.tier] !== "paid") return null;
  const P = EVAC.PAID;
  const gates = gateCentres(def);
  const r = EVAC.E0.R;
  let best: { x: number; y: number; d: number } | null = null;
  for (let y = 128; y < TILE.SIZE; y += 128) {
    for (let x = 128; x < TILE.SIZE; x += 128) {
      if (hexDepth(x, y) < P.EDGE_DEPTH_PX) continue;
      let dmin = Infinity;
      for (const g of gates) dmin = Math.min(dmin, d2(g.x, g.y, x, y));
      if (dmin < P.GATE_CLEAR_PX * P.GATE_CLEAR_PX) continue;
      if (best && dmin <= best.d) continue;
      if (site && rectDist2(site, x, y) < P.SITE_CLEAR_PX * P.SITE_CLEAR_PX) continue;
      const zc = r + GEN.ZONE_EXTRACT_CLEAR_PX;
      if (ctx.zones.some((z) => rectDist2(z.rect, x, y) < zc * zc)) continue;
      const k = ctx.terrain.kindAt(x, y);
      if (k === TERRAIN.WATER || k === TERRAIN.SHALLOW || k === TERRAIN.RIM) continue;
      if (!ctx.free({ x: x - r - 64, y: y - r - 64, w: 2 * (r + 64), h: 2 * (r + 64) }, 0)) continue;
      if (ctx.river.length > 0 && distSqPointPolyline(x, y, ctx.river) < GEN.RIVER_EXTRACT_CLEAR_PX * GEN.RIVER_EXTRACT_CLEAR_PX) continue;
      best = { x, y, d: dmin };
    }
  }
  if (!best) return null;
  const e: ExtractSpot = {
    id: "P1", name: P.NAME, x: best.x, y: best.y, r, side: sideOfPoint(best.x, best.y), kind: "paid",
    closesAtMs: TILE.CYCLE_MS - EVAC.EARLY_CLOSE_MS,
  };
  addExtract(ctx, e);
  return e;
}
