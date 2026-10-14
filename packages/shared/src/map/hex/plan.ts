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
/** Zones keep this far from an extract circle and from a corridor. */
const ZONE_EXTRACT_CLEAR = 400;
const ZONE_CORRIDOR_PAD = 128;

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
    if (rectHitsCorridor(e.slot, r, ZONE_CORRIDOR_PAD)) return false;
  }
  for (const e of extracts) if (rectDist2(r, e.x, e.y) < (e.r + ZONE_EXTRACT_CLEAR) * (e.r + ZONE_EXTRACT_CLEAR)) return false;
  return true;
}

/**
 * Place the recipe's zones (HW §6.3): a centre zone (T1's L) on the hex centre, corner zones one per
 * hex corner in the seeded corner order (on T1 the two corners of the home edge come last: E1 / E2
 * sit there). A corner zone takes the grid position nearest to its vertex (jittered by the seed) that
 * passes every rule — as deep into its corner as the margins let it, which leaves the middle to the
 * others; a size that does not fit shrinks in 64 px steps to its class floor, then the zone tries the
 * remaining corners. An attempt that leaves a zone out is redrawn (ZONE_ATTEMPTS); the fullest
 * attempt wins and validateTile reports a short recipe.
 */
export function placeZones(ctx: GenCtx, def: TileDef, plans: readonly ZonePlan[], rng: Rng, field: Rect | null): Zone[] {
  let best: Zone[] = [];
  for (let a = 0; a < ZONE_ATTEMPTS; a++) {
    const got = placeZonesOnce(ctx, def, plans, rng, field);
    if (got.length > best.length) best = got;
    if (best.length === plans.length) break;
  }
  return best;
}

const ZONE_ATTEMPTS = 12;
/** Jitter of a corner target around its vertex, px. */
const CORNER_JITTER = 900;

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
    const jx = Math.floor(rng() * (2 * CORNER_JITTER + 1)) - CORNER_JITTER, jy = Math.floor(rng() * (2 * CORNER_JITTER + 1)) - CORNER_JITTER;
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
 * minimum spanning tree over the hub and the zone centres plus GEN.ROAD_EXTRA_EDGES shortest extra
 * links. Gate roads of the convoy pair (and the home road) are asphalt, the rest dirt.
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
  // Zones join the hub component: Kruskal over hub + zone centres, squared lengths (same order).
  const nodes = [hub, ...zones.map((z) => ({ x: z.rect.x + Math.round(z.rect.w / 2), y: z.rect.y + Math.round(z.rect.h / 2) }))];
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
  /** Centre line, flat [x0, y0, …]; empty when the tile has none. */
  pts: number[];
  /** Ford points: where SHALLOW bands cross the water when the roads give fewer than GEN.RIVER_MIN_CROSSINGS bridges. */
  fords: Array<{ x: number; y: number }>;
}

/** Clearances of the river centre line (HW §6.2 step 6). */
const RIVER_ZONE_CLEAR = RIVER_HALF_WIDTH + RIVER_BANK + 160;
const RIVER_EXTRACT_CLEAR = 900;

/**
 * The river (HW §6.2 step 6): with the biome's chance (GEN.BIOMES[b].river) it enters and leaves at
 * hex vertices or through the middle of `rim` edges — never through a gate — and keeps
 * GEN.RIVER_CLEAR_PX from gate centres (its banks off every corridor) and from the yard, and clear of
 * zones and extracts. Seeded candidates (two bends offset along the unnormalised perpendicular); the
 * first that passes wins, none passing — no river. Fords are added where the roads cross it fewer
 * than GEN.RIVER_MIN_CROSSINGS times, spread along it and away from the bridges.
 */
export function planRiver(ctx: GenCtx, def: TileDef, zones: readonly Zone[], site: Rect | null, rng: Rng): RiverPlan {
  if (!(rng() < GEN.BIOMES[def.biome].river)) return { pts: [], fords: [] };
  const anchors: Array<{ x: number; y: number }> = HEX_VERTICES.map((v) => ({ x: v.x, y: v.y }));
  for (const e of def.edges) if (e.kind === "rim") anchors.push(hexGateCentre(e.slot));
  const gates = gateCentres(def);
  const clear2 = GEN.RIVER_CLEAR_PX * GEN.RIVER_CLEAR_PX;
  const ok = (pts: readonly number[]): boolean => {
    for (const g of gates) if (distSqPointPolyline(g.x, g.y, pts) < clear2) return false;
    for (let i = 0; i + 3 < pts.length; i += 2) {
      // Sample the centre line every ~256 px: inside (but its ends), clear of corridors, zones, the yard, extracts.
      const ax = pts[i]!, ay = pts[i + 1]!, bx = pts[i + 2]!, by = pts[i + 3]!;
      const n = Math.max(1, Math.ceil(Math.max(Math.abs(bx - ax), Math.abs(by - ay)) / 256));
      for (let s = 0; s <= n; s++) {
        const x = ax + ((bx - ax) * s) / n, y = ay + ((by - ay) * s) / n;
        const atEnd = (i === 0 && s === 0) || (i + 4 >= pts.length && s === n);
        if (!atEnd && hexDepth(x, y) < 0) return false;
        for (const g of gates) if (circleHitsCorridor(g.slot, x, y, RIVER_HALF_WIDTH + RIVER_BANK + 96)) return false;
        for (const z of zones) if (rectDist2(z.rect, x, y) < RIVER_ZONE_CLEAR * RIVER_ZONE_CLEAR) return false;
        if (site && rectDist2(site, x, y) < clear2) return false;
        for (const e of ctx.extracts) if (d2(e.x, e.y, x, y) < RIVER_EXTRACT_CLEAR * RIVER_EXTRACT_CLEAR) return false;
      }
    }
    return true;
  };
  for (let t = 0; t < 60; t++) {
    const a = anchors[Math.floor(rng() * anchors.length)]!;
    const b = anchors[Math.floor(rng() * anchors.length)]!;
    if (d2(a.x, a.y, b.x, b.y) < (R * 9) / 10 * ((R * 9) / 10)) continue;
    const s1 = (rng() * 2 - 1) * 0.22, s2 = (rng() * 2 - 1) * 0.22;
    const dx = b.x - a.x, dy = b.y - a.y;
    const p1 = { x: Math.round(a.x + dx / 3 - dy * s1), y: Math.round(a.y + dy / 3 + dx * s1) };
    const p2 = { x: Math.round(a.x + (2 * dx) / 3 - dy * s2), y: Math.round(a.y + (2 * dy) / 3 + dx * s2) };
    const pts = [a.x, a.y, p1.x, p1.y, p2.x, p2.y, b.x, b.y];
    if (!ok(pts)) continue;
    let bridges = 0;
    const bridgeAt: Array<{ x: number; y: number }> = [];
    for (const road of ctx.roads) {
      if (road.kind === "rail") continue;
      const c = polylineCrossings(road.pts, pts);
      bridges += c.length;
      bridgeAt.push(...c);
    }
    const fords: Array<{ x: number; y: number }> = [];
    for (const frac of [1 / 3, 2 / 3, 1 / 2, 1 / 6, 5 / 6]) {
      if (bridges + fords.length >= GEN.RIVER_MIN_CROSSINGS) break;
      const p = pointAlong(pts, frac);
      if (hexDepth(p.x, p.y) < 600) continue;
      if (bridgeAt.some((q) => d2(q.x, q.y, p.x, p.y) < 1_500 * 1_500)) continue;
      if (fords.some((q) => d2(q.x, q.y, p.x, p.y) < 1_500 * 1_500)) continue;
      fords.push(p);
    }
    if (bridges + fords.length < GEN.RIVER_MIN_CROSSINGS) continue;
    return { pts, fords };
  }
  return { pts: [], fords: [] };
}

/** The point at fraction `f` of the polyline's vertex-to-vertex steps (by segment count, not length: no square roots). */
function pointAlong(pts: readonly number[], f: number): { x: number; y: number } {
  const segs = pts.length / 2 - 1;
  const s = Math.min(segs - 1, Math.floor(f * segs));
  const k = f * segs - s;
  const ax = pts[2 * s]!, ay = pts[2 * s + 1]!, bx = pts[2 * s + 2]!, by = pts[2 * s + 3]!;
  return { x: Math.round(ax + (bx - ax) * k), y: Math.round(ay + (by - ay) * k) };
}

// ---------------------------------------------------------------- step 7: paint

/**
 * Ground of the tile (HW §6.2 step 7): forest by biome with RIM outside the hexagon, zone grounds,
 * the yard (GRAVEL, a CONCRETE pad in its middle), the river with its muddy banks, roads (BRIDGE where
 * they cross the water), fords (SHALLOW), then the rim again over everything painted past the edge.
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
  for (const f of river.fords) {
    t.paintRect({ x: f.x - 256, y: f.y - 256, w: 512, h: 512 }, (old, i) => {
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
 * EVAC.T1_SPAWNS_MIN this way walks again with MIN_SEP_PX as the step. Reserved like the Steppe's spawns.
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
  // Perimeter samples every SPAWN_WALK_PX, edge after edge (cyclic); each with its candidate points by depth.
  const samples: Array<Array<{ x: number; y: number; slot: EdgeSlot }>> = [];
  for (const slot of EDGE_SLOTS) {
    for (let u = -half + SPAWN_WALK_PX / 2; u <= half - SPAWN_WALK_PX / 2; u += SPAWN_WALK_PX) {
      const pts: Array<{ x: number; y: number; slot: EdgeSlot }> = [];
      for (const i of order) {
        const p = edgeToXY(slot, u, depths[i]!);
        if (fixedOk(p.x, p.y)) pts.push({ ...p, slot });
      }
      samples.push(pts);
    }
  }
  const perEdge = samples.length / EDGE_SLOTS.length;
  const homeSlot = def.edges.find((e) => e.kind === "home")?.slot ?? 0;
  const origin = homeSlot * perEdge + Math.floor(perEdge / 2);
  let best: Array<{ x: number; y: number; slot: EdgeSlot }> = [];
  // STEP_PX first; a tile that cannot reach EVAC.T1_SPAWNS_MIN that way packs at MIN_SEP_PX (the hard rule).
  for (const step of [S.STEP_PX, S.MIN_SEP_PX]) {
    if (best.length >= EVAC.T1_SPAWNS_MIN) break;
    const stepSamples = Math.round(step / SPAWN_WALK_PX);
    for (const off of SPAWN_STARTS) {
      const got: Array<{ x: number; y: number; slot: EdgeSlot }> = [];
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
  for (const p of best) {
    ctx.spawns.push({ x: p.x, y: p.y, side: sideOfSlot(p.slot), edge: p.slot });
    ctx.reserve({ x: p.x - 80, y: p.y - 80, w: 160, h: 160 });
  }
}

/** Perimeter walk of placeT1Spawns, px, and the start offsets it tries (in samples). */
const SPAWN_WALK_PX = 50;
const SPAWN_STARTS = [0, 2, 4, 6, 8, 10, 12, 14];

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
 * EDGE_DEPTH_PX, off zones, water and anything placed; closes EVAC.EARLY_CLOSE_MS before the wipe.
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
      if (ctx.zones.some((z) => rectDist2(z.rect, x, y) < (r + 300) * (r + 300))) continue;
      const k = ctx.terrain.kindAt(x, y);
      if (k === TERRAIN.WATER || k === TERRAIN.SHALLOW || k === TERRAIN.RIM) continue;
      if (!ctx.free({ x: x - r - 64, y: y - r - 64, w: 2 * (r + 64), h: 2 * (r + 64) }, 0)) continue;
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
