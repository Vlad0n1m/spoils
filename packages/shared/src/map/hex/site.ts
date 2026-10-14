/**
 * The event yard of a T2–T4 tile (docs/HEX_WORLD.md §6.6): one universal site per tile, the event kind
 * switches on at the room's start. GEN.SITE_BLOCKS² blocks around the hex centre shifted by the seed
 * (≤ GEN.SITE_CENTER_MAX_SHIFT_PX), its GEN.SITE_MARGIN_PX field; the base — a fence with passes where
 * the roads come in (at least SITE_BASE.FENCE_PASSES, each ≥ PASS_MIN_PX), SITE_BASE.COVERS MOVE|SHOT
 * covers, GRAVEL / CONCRETE ground (plan.ts paintTile); and a building set per kind of SITE_KINDS.
 *
 * Sets are inert in MapData: their rects and circles carry the flags they get when ON but live only in
 * MapData.site.sets; the collision index appends them with flags 0 (map/query.ts installLockOverlay)
 * and a match switches its kind on (setSiteKind). Each set is islands no wider than
 * GEN.SITE_ISLAND_MAX_PX with corridors ≥ GEN.SITE_CORRIDOR_MIN_PX between them and the base, so the
 * yard's walk regions never split (validateTile floods every set). Anchors name the points an event
 * needs: the pump, valves, wrecks, terminals, the vault, the Chemist, NPC posts, the drop point.
 * The convoy set lies along convoyPath (gate → yard → the farthest gate) instead.
 *
 * Integer hex math only (no square roots): fixed offset tables, squared distances.
 */
import { PLAYER } from "../../constants.js";
import { SOLID, type Rect } from "../../geometry.js";
import type { Rng } from "../../rng.js";
import { GEN, SITE_KINDS, TILE, type EdgeSlot, type SiteKind } from "../../world-rules.js";
import { LOW, type GenCtx } from "../context.js";
import { fenceLine } from "../props.js";
import { WALK_CLEARANCE, getWalkGrid, stampSolids, type WalkWindow } from "../query.js";
import type { MapCircle, MapData, MapRect, SiteAnchor, SiteSet, WalkGrid } from "../types.js";
import { overlaps } from "../util.js";
import { rectHitsCorridor } from "./gates.js";
import { polylineCrossings, rectDist2 } from "./plan.js";
import { edgeToXY, hexDepth } from "./shape.js";

/** Anchor kinds of the building sets (SiteAnchor.k). */
export const SITE_ANCHOR_KINDS = ["drop", "npc", "wave", "pump", "valve", "wreck", "crash", "terminal", "vault", "drill", "boss", "start", "end"] as const;
export type SiteAnchorKind = (typeof SITE_ANCHOR_KINDS)[number];

/** Anchors every set must have (validateTile; the event runner of WP-10 reads them). */
export const SITE_REQUIRED_ANCHORS: Readonly<Record<SiteKind, ReadonlyArray<readonly [SiteAnchorKind, number]>>> = {
  idle: [["drop", 1]],
  oilfield: [["pump", 1], ["npc", 14], ["wave", 6]],
  waterworks: [["valve", 3], ["npc", 9], ["wave", 4]],
  scrapyard: [["wreck", 12], ["npc", 8], ["wave", 6]],
  crash: [["crash", 1], ["terminal", 5], ["npc", 12]],
  vault: [["vault", 1], ["drill", 1], ["npc", 8], ["wave", 4]],
  lab: [["boss", 1], ["npc", 8], ["wave", 6]],
  convoy: [["start", 1], ["end", 1]],
};

const SIDE = GEN.SITE_BLOCKS * TILE.BLOCK;
const ISLAND = GEN.SITE_ISLAND_MAX_PX;
const CORRIDOR = GEN.SITE_CORRIDOR_MIN_PX;
/** Set solids and anchors stay this far inside the yard rect (the fence runs 32 px in). */
const SET_INSET = 320;
const ANCHOR_INSET = 200;
const ANCHOR_CLEAR = PLAYER.RADIUS + 40;

/**
 * Yard rect (HW §6.6): the hex centre shifted by the seed on a 64 px lattice within
 * GEN.SITE_CENTER_MAX_SHIFT_PX; the shift that keeps GATE.CLEAR.SITE from every gate centre and the
 * field GEN.SITE_EDGE_DEPTH_PX inside the hexagon (any shift ≤ 512 does on layout s1a; the first that
 * passes of 24 tries, else none).
 */
export function placeYard(rng: Rng, gates: ReadonlyArray<{ x: number; y: number }>, siteClear: number): Rect | null {
  const max = GEN.SITE_CENTER_MAX_SHIFT_PX;
  const steps = Math.floor(max / 64);
  for (let t = 0; t < 24; t++) {
    const sx = t === 23 ? 0 : (Math.floor(rng() * (2 * steps + 1)) - steps) * 64;
    const sy = t === 23 ? 0 : (Math.floor(rng() * (2 * steps + 1)) - steps) * 64;
    if (sx * sx + sy * sy > max * max) continue;
    const rect = { x: TILE.HEX.CX - SIDE / 2 + sx, y: TILE.HEX.CY - SIDE / 2 + sy, w: SIDE, h: SIDE };
    if (gates.some((g) => rectDist2(rect, g.x, g.y) < siteClear * siteClear)) continue;
    const f = siteField(rect);
    const corners = [[f.x, f.y], [f.x + f.w, f.y], [f.x, f.y + f.h], [f.x + f.w, f.y + f.h]] as const;
    if (corners.some(([x, y]) => hexDepth(x, y) < GEN.SITE_EDGE_DEPTH_PX)) continue;
    return rect;
  }
  return null;
}

/** The yard grown by its field (GEN.SITE_MARGIN_PX). */
export function siteField(rect: Rect): Rect {
  const m = GEN.SITE_MARGIN_PX;
  return { x: rect.x - m, y: rect.y - m, w: rect.w + 2 * m, h: rect.h + 2 * m };
}

/** cos 30° in thousandths: hexagon ring offsets in integer math (HW §6.8, no trig in map/hex). */
const COS30_MILLI = 866;
/** Six points of a ring `r` px out, from `first` (0: east, then every 60°; 1: 30° off, every 60°). */
function ring6(r: number, first: 0 | 1): Array<readonly [number, number]> {
  const a = Math.round((r * COS30_MILLI) / 1_000), h = r / 2;
  return first === 0
    ? [[r, 0], [h, a], [-h, a], [-r, 0], [-h, -a], [h, -a]]
    : [[a, h], [0, r], [-a, h], [-a, -h], [0, -r], [a, -h]];
}
const CB = GEN.SITE_BASE;
/** The six base covers (MOVE|SHOT sandbags) on a ring GEN.SITE_BASE.COVER_RING_PX from the yard centre. */
const BASE_COVER_RING = ring6(CB.COVER_RING_PX, 0);
/** A ring slot taken by a road tries these shifts along its side (0, ±step … ±COVER_SHIFT_MAX_PX), at these radial nudges. */
const BASE_COVER_SHIFTS: number[] = [0];
for (let d = CB.COVER_SHIFT_STEP_PX; d <= CB.COVER_SHIFT_MAX_PX; d += CB.COVER_SHIFT_STEP_PX) BASE_COVER_SHIFTS.push(d, -d);
const BASE_COVER_RADIAL: readonly number[] = [0, -CB.COVER_RADIAL_PX, CB.COVER_RADIAL_PX];
/** Spare spots (12 directions on the GEN.SITE_BASE.COVER_SPARE_RINGS_PX rings) when the ring still holds fewer than SITE_BASE.COVERS. */
const BASE_COVER_SPARE: ReadonlyArray<readonly [number, number]> = CB.COVER_SPARE_RINGS_PX.flatMap((r) => ring6(r, 1));

/**
 * The yard's permanent geometry (GEN.SITE_BASE): a corrugated fence 32 px inside the rect with a pass
 * where every road crosses it (road width + 128, at least PASS_MIN_PX) and passes in the middle of
 * bare sides until there are FENCE_PASSES; SITE_BASE.COVERS sandbags (LOW: MOVE|SHOT) on a ring
 * COVER_RING_PX out — a slot a road takes slides along its side and in or out (BASE_COVER_SHIFTS,
 * BASE_COVER_RADIAL), then spare spots fill up (BASE_COVER_SPARE). Returns the base solids (the sets
 * keep their corridors from them).
 */
export function buildYardBase(ctx: GenCtx, rect: Rect): Rect[] {
  const B = GEN.SITE_BASE;
  const f0 = ctx.rects.length;
  const x0 = rect.x + 32, y0 = rect.y + 32, x1 = rect.x + rect.w - 32, y1 = rect.y + rect.h - 32;
  // Sides: N, S (full width), W, E (40 px short of the corners: touching panels refuse each other).
  const sides: Array<{ ax: number; ay: number; bx: number; by: number; gaps: Array<[number, number]> }> = [
    { ax: x0, ay: y0, bx: x1, by: y0, gaps: [] },
    { ax: x0, ay: y1, bx: x1, by: y1, gaps: [] },
    { ax: x0, ay: y0 + 40, bx: x0, by: y1 - 40, gaps: [] },
    { ax: x1, ay: y0 + 40, bx: x1, by: y1 - 40, gaps: [] },
  ];
  for (const s of sides) {
    for (const road of ctx.roads) {
      for (const c of polylineCrossings(road.pts, [s.ax, s.ay, s.bx, s.by])) {
        const w = Math.max(B.PASS_MIN_PX, road.width + 128);
        const at = s.ay === s.by ? c.x - s.ax : c.y - s.ay;
        s.gaps.push([Math.round(at - w / 2), w]);
      }
    }
  }
  // Passes as the fence will have them (fencePanels): fenceLine drops a panel that hits anything (a road
  // running along the fence) or is shorter than 48 px, and the openings on either side of it merge; a
  // gap cut short by the side's end may be narrower than PASS_MIN_PX — so a road crossing is not always
  // a pass of its own (counting crossings left 3 passes on ~0.1 % of seeds, e.g. 3,-3 with seed 500 013).
  type Side = (typeof sides)[number];
  const sideLen = (s: Side) => (s.ay === s.by ? s.bx - s.ax : s.by - s.ay);
  const panelFree = (s: Side) => (a: number, b: number) =>
    ctx.free(s.ay === s.by ? { x: s.ax + a, y: s.ay - 8, w: b - a, h: 16 } : { x: s.ax - 8, y: s.ay + a, w: 16, h: b - a }, 4);
  const panels = (s: Side) => fencePanels(sideLen(s), s.gaps, panelFree(s));
  const passes = () => sides.reduce((n, s) => n + fencePasses(sideLen(s), panels(s)), 0);
  for (let i = 0; passes() < B.FENCE_PASSES && i < sides.length; i++) {
    const s = sides[i]!;
    if (s.gaps.length > 0) continue;
    s.gaps.push([Math.round(sideLen(s) / 2 - B.PASS_MIN_PX / 2), B.PASS_MIN_PX]);
  }
  // Still short (every side has a road): a pass in the middle of the longest panel that leaves panels
  // on both sides of it.
  for (let guard = 0; passes() < B.FENCE_PASSES && guard < B.FENCE_PASSES; guard++) {
    let best: { s: (typeof sides)[number]; a: number; b: number } | null = null;
    for (const s of sides) for (const [a, b] of panels(s)) if (!best || b - a > best.b - best.a) best = { s, a, b };
    if (!best || best.b - best.a < B.PASS_MIN_PX + 2 * FENCE_PANEL_MIN_PX) break;
    best.s.gaps.push([Math.round((best.a + best.b) / 2 - B.PASS_MIN_PX / 2), B.PASS_MIN_PX]);
  }
  for (const s of sides) fenceLine(ctx, s.ax, s.ay, s.bx, s.by, s.gaps, 2);
  const cx = rect.x + rect.w / 2, cy = rect.y + rect.h / 2;
  let covers = 0;
  const cover = (px: number, py: number, vert: boolean): boolean => {
    const w = vert ? 48 : 192, h = vert ? 192 : 48;
    const x = Math.round(px - w / 2), y = Math.round(py - h / 2);
    if (!ctx.free({ x, y, w, h }, 24)) return false;
    ctx.rect(x, y, w, h, LOW, "sandbags", vert ? 1 : 0);
    covers++;
    return true;
  };
  ring: for (let i = 0; i < BASE_COVER_RING.length && covers < B.COVERS; i++) {
    const [dx, dy] = BASE_COVER_RING[i]!;
    const vert = i % 3 === 0;
    for (const rad of BASE_COVER_RADIAL) {
      for (const shift of BASE_COVER_SHIFTS) {
        const px = cx + dx + Math.round((dx * rad) / CB.COVER_RING_PX) + (vert ? 0 : shift), py = cy + dy + Math.round((dy * rad) / CB.COVER_RING_PX) + (vert ? shift : 0);
        if (cover(px, py, vert)) continue ring;
      }
    }
  }
  for (const [dx, dy] of BASE_COVER_SPARE) {
    if (covers >= B.COVERS) break;
    if (!cover(cx + dx, cy + dy, false)) cover(cx + dx, cy + dy, true);
  }
  return ctx.rects.slice(f0).map((r) => ({ x: r.x, y: r.y, w: r.w, h: r.h }));
}

/** fenceLine drops a panel shorter than this (props.ts): the gaps on either side of it merge into one opening. */
const FENCE_PANEL_MIN_PX = 48;

/**
 * The panels fenceLine (props.ts) puts on a line of length `len` with these gaps ([start, length]
 * offsets), as [from, to] offsets: pieces shorter than FENCE_PANEL_MIN_PX and pieces `free` refuses
 * (fenceLine's ctx.free test) are dropped, as fenceLine drops them.
 */
function fencePanels(len: number, gaps: ReadonlyArray<readonly [number, number]>, free: (a: number, b: number) => boolean): Array<[number, number]> {
  const sorted = gaps.map((g, i) => ({ at: g[0], gl: g[1], i })).sort((p, q) => p.at - q.at || p.gl - q.gl || p.i - q.i);
  const out: Array<[number, number]> = [];
  let cur = 0;
  const emit = (a: number, b: number) => {
    if (b - a >= FENCE_PANEL_MIN_PX && free(a, b)) out.push([a, b]);
  };
  for (const { at, gl } of sorted) {
    emit(cur, at);
    cur = Math.max(cur, at + gl);
  }
  emit(cur, len);
  return out;
}

/** Openings of at least GEN.SITE_BASE.PASS_MIN_PX between the panels of a line of length `len` (and at its ends). */
function fencePasses(len: number, panels: ReadonlyArray<readonly [number, number]>): number {
  let n = 0, cur = 0;
  for (const [a, b] of panels) {
    if (a - cur >= GEN.SITE_BASE.PASS_MIN_PX) n++;
    cur = Math.max(cur, b);
  }
  if (len - cur >= GEN.SITE_BASE.PASS_MIN_PX) n++;
  return n;
}

/** A set under construction: islands, corridors, anchors on free ground. */
class SetBuilder {
  readonly rects: MapRect[] = [];
  readonly circles: MapCircle[] = [];
  readonly anchors: SiteAnchor[] = [];
  private readonly boxes: Rect[] = [];

  constructor(
    readonly kind: SiteKind,
    private readonly yard: Rect,
    private readonly base: readonly Rect[],
    private readonly keepOut: (r: Rect) => boolean,
  ) {}

  private inYard(r: Rect, inset: number): boolean {
    const y = this.yard;
    return r.x >= y.x + inset && r.y >= y.y + inset && r.x + r.w <= y.x + y.w - inset && r.y + r.h <= y.y + y.h - inset;
  }

  /** Can a solid with this box stand here (islands apart by CORRIDOR, off the base, inside)? */
  fits(box: Rect, inYard = true): boolean {
    if (inYard && !this.inYard(box, SET_INSET)) return false;
    if (hexDepth(box.x, box.y) < 128 || hexDepth(box.x + box.w, box.y + box.h) < 128 || hexDepth(box.x + box.w, box.y) < 128 || hexDepth(box.x, box.y + box.h) < 128) return false;
    for (const b of this.boxes) if (overlaps(box, b, CORRIDOR)) return false;
    for (const b of this.base) if (overlaps(box, b, CORRIDOR)) return false;
    return !this.keepOut(box);
  }

  rect(x: number, y: number, w: number, h: number, f: number, k: MapRect["k"], inYard = true): boolean {
    const r = { x: Math.round(x), y: Math.round(y), w, h };
    if (Math.min(w, h) > ISLAND || !this.fits(r, inYard)) return false;
    this.rects.push({ ...r, f, k, ...(w < h ? { o: 1 as const } : {}) });
    this.boxes.push(r);
    return true;
  }

  circle(x: number, y: number, r: number, f: number, k: MapCircle["k"], inYard = true): boolean {
    const box = { x: Math.round(x) - r, y: Math.round(y) - r, w: 2 * r, h: 2 * r };
    if (2 * r > ISLAND || !this.fits(box, inYard)) return false;
    this.circles.push({ x: Math.round(x), y: Math.round(y), r, f, k });
    this.boxes.push(box);
    return true;
  }

  /** An anchor on free ground: inside the yard (unless `anywhere`), clear of every solid of the set and the base. */
  anchor(k: SiteAnchorKind, x: number, y: number, anywhere = false): boolean {
    const p = { x: Math.round(x), y: Math.round(y) };
    const box = { x: p.x - ANCHOR_CLEAR, y: p.y - ANCHOR_CLEAR, w: 2 * ANCHOR_CLEAR, h: 2 * ANCHOR_CLEAR };
    if (!anywhere && !this.inYard(box, ANCHOR_INSET - ANCHOR_CLEAR)) return false;
    if (hexDepth(p.x, p.y) < 256) return false;
    for (const b of this.boxes) if (overlaps(box, b, 0)) return false;
    for (const b of this.base) if (overlaps(box, b, 0)) return false;
    this.anchors.push({ k, x: p.x, y: p.y });
    return true;
  }

  /** `n` anchors of kind `k`: the first free of each offset (dx, dy) from (cx, cy), then nudged ±128 px. */
  anchorsAt(k: SiteAnchorKind, cx: number, cy: number, offsets: ReadonlyArray<readonly [number, number]>, n: number): number {
    let placed = 0;
    for (const [dx, dy] of offsets) {
      if (placed >= n) break;
      for (const [ox, oy] of NUDGE) {
        if (this.anchor(k, cx + dx + ox, cy + dy + oy)) {
          placed++;
          break;
        }
      }
    }
    return placed;
  }

  /** Take back the last solid (a wreck whose anchor did not fit). */
  dropLast(): void {
    const b = this.boxes.pop();
    if (!b) return;
    const r = this.rects[this.rects.length - 1];
    if (r && r.x === b.x && r.y === b.y && r.w === b.w && r.h === b.h) this.rects.pop();
    else this.circles.pop();
  }

  done(): SiteSet {
    return { kind: this.kind, rects: this.rects, circles: this.circles, anchors: this.anchors };
  }
}

const NUDGE: ReadonlyArray<readonly [number, number]> = [[0, 0], [128, 0], [-128, 0], [0, 128], [0, -128], [128, 128], [-128, -128], [128, -128], [-128, 128], [256, 0], [-256, 0], [0, 256], [0, -256]];

/** A ring of `n` offsets of radius ~r (a fixed integer table scaled; no trig). */
function ring(n: number, r: number, phase = 0): Array<readonly [number, number]> {
  // Unit points of a 16-gon ×1000 (cos, sin of k·22.5°), integers.
  const U: ReadonlyArray<readonly [number, number]> = [
    [1000, 0], [924, 383], [707, 707], [383, 924], [0, 1000], [-383, 924], [-707, 707], [-924, 383],
    [-1000, 0], [-924, -383], [-707, -707], [-383, -924], [0, -1000], [383, -924], [707, -707], [924, -383],
  ];
  const out: Array<readonly [number, number]> = [];
  for (let i = 0; i < n; i++) {
    const u = U[(Math.floor((i * 16) / n) + phase) % 16]!;
    out.push([Math.round((u[0] * r) / 1000), Math.round((u[1] * r) / 1000)]);
  }
  return out;
}

/** Points along the yard's inner edge (event waves come in from there). */
function edgeRing(rect: Rect, n: number): Array<readonly [number, number]> {
  const half = rect.w / 2 - ANCHOR_INSET - 160;
  const pts: Array<readonly [number, number]> = [];
  const per = Math.ceil(n / 4);
  for (let i = 0; i < per; i++) {
    const t = Math.round(-half + ((2 * half) * (i + 0.5)) / per);
    pts.push([t, -half], [half, t], [-t, half], [-half, -t]);
  }
  return pts;
}

/** Jitter ±j px from the seed (integer). */
const jit = (rng: Rng, j: number) => Math.floor(rng() * (2 * j + 1)) - j;

/**
 * Every building set of the yard (HW §6.6), in SITE_KINDS order. `keepOut` refuses boxes on the
 * gate corridors; `convoy` is the convoy path (gate → yard → farthest gate) and the slots of its ends.
 */
export function buildSiteSets(
  ctx: GenCtx,
  rng: Rng,
  rect: Rect,
  base: readonly Rect[],
  convoy: { path: number[]; from: EdgeSlot; to: EdgeSlot } | null,
  gateSlots: readonly EdgeSlot[],
): SiteSet[] {
  const cx = rect.x + rect.w / 2, cy = rect.y + rect.h / 2;
  const keepOut = (b: Rect) => gateSlots.some((s) => rectHitsCorridor(s, b, 64));
  const sets: SiteSet[] = [];
  for (const kind of SITE_KINDS) {
    const s = new SetBuilder(kind, rect, base, keepOut);
    switch (kind) {
      case "idle": {
        const want = GEN.SITE_IDLE_COVERS[0] + Math.floor(rng() * (GEN.SITE_IDLE_COVERS[1] - GEN.SITE_IDLE_COVERS[0] + 1));
        let n = 0;
        for (const [dx, dy] of ring(16, 800 + jit(rng, 100), Math.floor(rng() * 16))) {
          if (n >= want) break;
          const vert = (n & 1) === 1;
          if (s.rect(cx + dx - (vert ? 24 : 96), cy + dy - (vert ? 96 : 24), vert ? 48 : 192, vert ? 192 : 48, LOW, "sandbags")) n++;
        }
        for (const [dx, dy] of ring(16, 1_650, 3)) {
          if (n >= want) break;
          if (s.rect(cx + dx - 32, cy + dy - 32, 64, 64, SOLID.ALL, "crate")) n++;
        }
        s.anchorsAt("drop", cx, cy, [[jit(rng, 200), jit(rng, 200)], [0, 0], [400, 0], [-400, 0]], 1);
        break;
      }
      case "oilfield": {
        const px = cx + jit(rng, 128), py = cy + jit(rng, 128);
        s.circle(px, py, 96, SOLID.ALL, "silo");
        s.anchor("pump", px, py + 160) || s.anchor("pump", px, py - 160) || s.anchor("pump", px + 160, py);
        for (const [dx, dy] of [[-1_150, -1_100], [1_150, -1_100], [-1_150, 1_150], [1_150, 1_150]] as const) s.circle(cx + dx, cy + dy, 120, SOLID.ALL, "silo");
        for (const [dx, dy] of [[0, -1_350], [0, 1_350], [-1_450, 0], [1_450, 0]] as const) {
          const vert = dx !== 0;
          s.rect(cx + dx - (vert ? 24 : 192), cy + dy - (vert ? 192 : 24), vert ? 48 : 384, vert ? 384 : 48, LOW, "concrete_wall");
        }
        for (const [dx, dy] of ring(8, 1_000, 1)) s.circle(px + dx, py + dy, 22, LOW, "barrel");
        s.anchorsAt("npc", px, py, [...ring(14, 760), ...ring(14, 900, 1)], 14);
        s.anchorsAt("wave", cx, cy, edgeRing(rect, 6), 6);
        break;
      }
      case "waterworks": {
        const valves: ReadonlyArray<readonly [number, number]> = [[0, -693], [600, 346], [-600, 346]];
        for (const [dx, dy] of valves) {
          const vx = cx + dx, vy = cy + dy;
          s.anchor("valve", vx, vy) || s.anchor("valve", vx + 128, vy) || s.anchor("valve", vx - 128, vy);
          // The valve housing stands just outside the valve (away from the yard centre).
          s.circle(vx + Math.round(dx / 4), vy + Math.round(dy / 4) + (dy < 0 ? -80 : 80), 48, SOLID.ALL, "silo");
        }
        for (const [dx, dy] of [[-1_350, -1_250], [1_350, -1_250], [0, 1_400]] as const) s.circle(cx + dx, cy + dy, 128, SOLID.ALL, "silo");
        for (const [dx, dy] of [[-1_300, 250], [1_300, 250]] as const) s.rect(cx + dx - 24, cy + dy - 192, 48, 384, LOW, "concrete_wall");
        const npc: Array<readonly [number, number]> = [];
        for (const [dx, dy] of valves) for (const [ox, oy] of ring(3, 360, 2)) npc.push([dx + ox, dy + oy]);
        s.anchorsAt("npc", cx, cy, [...npc, ...ring(12, 1_100)], 9);
        s.anchorsAt("wave", cx, cy, edgeRing(rect, 4), 4);
        break;
      }
      case "scrapyard": {
        // 12 wrecks (cars or scrap heaps) on a seeded walk over a 6 × 5 lattice 600 px apart; the
        // anchor is where a player stands to strip one, 72 px off its side.
        const cells: Array<readonly [number, number]> = [];
        for (const gy of [-1_200, -600, 0, 600, 1_200]) for (const gx of [-1_500, -900, -300, 300, 900, 1_500]) cells.push([gx, gy]);
        for (let i = cells.length - 1; i > 0; i--) {
          const j = Math.floor(rng() * (i + 1));
          const t = cells[i]!;
          cells[i] = cells[j]!;
          cells[j] = t;
        }
        let n = 0;
        for (const [gx, gy] of cells) {
          if (n >= 12) break;
          const wx = cx + gx + jit(rng, 48), wy = cy + gy + jit(rng, 48);
          const car = rng() < 0.5, vert = rng() < 0.4;
          const hw = car ? (vert ? 56 : 112) : 96, hh = car ? (vert ? 112 : 56) : 96;
          const ok = car
            ? s.rect(wx - hw, wy - hh, 2 * hw, 2 * hh, LOW, "car", true)
            : s.circle(wx, wy, 96, SOLID.ALL, "rock");
          if (!ok) continue;
          if (s.anchor("wreck", wx, wy + hh + 72) || s.anchor("wreck", wx, wy - hh - 72) || s.anchor("wreck", wx + hw + 72, wy) || s.anchor("wreck", wx - hw - 72, wy)) n++;
          else s.dropLast();
        }
        s.anchorsAt("npc", cx, cy, [...ring(8, 450, 1), ...ring(8, 1_050, 0), ...ring(8, 1_500, 1)], 8);
        s.anchorsAt("wave", cx, cy, edgeRing(rect, 6), 6);
        break;
      }
      case "crash": {
        const kx = cx + jit(rng, 200), ky = cy + jit(rng, 200);
        s.anchor("crash", kx, ky) || s.anchor("crash", kx + 200, ky) || s.anchor("crash", kx, ky + 200);
        for (const [dx, dy] of ring(6, 560, Math.floor(rng() * 16))) {
          if (rng() < 0.5) s.rect(kx + dx - 192, ky + dy - 80, 384, 160, SOLID.ALL, "ship_container");
          else s.circle(kx + dx, ky + dy, 80 + Math.floor(rng() * 40), SOLID.ALL, "rock");
        }
        const pent: ReadonlyArray<readonly [number, number]> = [[0, -1_250], [1_189, -386], [735, 1_011], [-735, 1_011], [-1_189, -386]];
        for (const [dx, dy] of pent) {
          const tx = cx + dx, ty = cy + dy;
          s.rect(tx - 32, ty - 32, 64, 64, SOLID.ALL, "crate");
          s.anchor("terminal", tx, ty + 120) || s.anchor("terminal", tx, ty - 120) || s.anchor("terminal", tx + 120, ty) || s.anchor("terminal", tx - 120, ty);
        }
        s.anchorsAt("npc", kx, ky, [...ring(12, 900, 1), ...ring(12, 1_400, 0)], 12);
        break;
      }
      case "vault": {
        const vx = cx + jit(rng, 128), vy = cy - 300 + jit(rng, 64);
        s.rect(vx - 128, vy - 128, 256, 256, SOLID.ALL, "concrete_wall");
        s.anchor("vault", vx, vy + 220) || s.anchor("vault", vx, vy - 220);
        s.anchor("drill", vx + 140, vy + 240) || s.anchor("drill", vx - 140, vy + 240) || s.anchor("drill", vx, vy + 360);
        for (const [dx, dy, w, h] of [[-900, -500, 48, 640], [900, -500, 48, 640], [-500, 700, 640, 48], [500, 700, 640, 48]] as const) {
          s.rect(cx + dx - w / 2, cy + dy - h / 2, w, h, SOLID.ALL, "wall");
        }
        s.anchorsAt("npc", vx, vy, [...ring(8, 640, 1), ...ring(8, 1_100)], 8);
        s.anchorsAt("wave", cx, cy, edgeRing(rect, 4), 4);
        break;
      }
      case "lab": {
        for (const [dx, dy, vert] of [[-700, -200, true], [700, -200, true], [0, -1_100, false]] as const) {
          const w = vert ? 256 : 640, h = vert ? 640 : 256;
          s.rect(cx + dx - w / 2, cy + dy - h / 2, w, h, SOLID.ALL, "ship_container");
        }
        s.anchor("boss", cx, cy + 200) || s.anchor("boss", cx, cy + 400);
        s.anchorsAt("npc", cx, cy + 200, [...ring(8, 560), ...ring(8, 1_000, 1)], 8);
        s.anchorsAt("wave", cx, cy, edgeRing(rect, 6), 6);
        break;
      }
      case "convoy": {
        if (convoy) {
          // GEN.SITE_CONVOY_INSET_PX in from the gate centre: deeper than the anchor floor (256) with room for rounding.
          const a = edgeToXY(convoy.from, 0, GEN.SITE_CONVOY_INSET_PX), b = edgeToXY(convoy.to, 0, GEN.SITE_CONVOY_INSET_PX);
          s.anchor("start", a.x, a.y, true);
          s.anchor("end", b.x, b.y, true);
          convoyWrecks(ctx, s, rng, convoy.path, gateSlots);
        }
        break;
      }
    }
    sets.push(s.done());
  }
  return sets;
}

/** Car wrecks every ~1 100 px along the convoy path, beside the road (inside or outside the yard), off corridors and anything placed. */
function convoyWrecks(ctx: GenCtx, s: SetBuilder, rng: Rng, path: readonly number[], gateSlots: readonly EdgeSlot[]): void {
  const off = GEN.ROAD_ASPHALT_PX / 2 + 140;
  let carry = 600;
  for (let i = 0; i + 3 < path.length; i += 2) {
    const ax = path[i]!, ay = path[i + 1]!, bx = path[i + 2]!, by = path[i + 3]!;
    const dx = bx - ax, dy = by - ay;
    // Steps along the segment by its larger axis (no square roots): ~1 100 px apart.
    const span = Math.max(Math.abs(dx), Math.abs(dy));
    let k = carry;
    for (; k < span; k += 1_100) {
      const f = k / span;
      const px = ax + dx * f, py = ay + dy * f;
      // Perpendicular unit-ish offset: (−dy, dx) / span keeps |offset| between off and off·√2.
      const side = rng() < 0.5 ? 1 : -1;
      const ox = (-dy / span) * off * side, oy = (dx / span) * off * side;
      const vert = Math.abs(dy) > Math.abs(dx);
      const w = vert ? 112 : 224, h = vert ? 224 : 112;
      const x = Math.round(px + ox - w / 2), y = Math.round(py + oy - h / 2);
      const box = { x, y, w, h };
      if (gateSlots.some((sl) => rectHitsCorridor(sl, box, 96))) continue;
      if (!ctx.free(box, 48)) continue;
      s.rect(x, y, w, h, LOW, "car", false);
    }
    carry = k - span;
  }
}

/**
 * The convoy path: gate a's road (gate a → hub), then gate b's road backwards (hub → gate b), the hub
 * once. Both roads end at the hub (plan.ts planRoads).
 */
export function convoyPathOf(a: readonly number[], b: readonly number[]): number[] {
  const out = [...a];
  for (let i = b.length - 4; i >= 0; i -= 2) out.push(b[i]!, b[i + 1]!);
  return out;
}

/**
 * Reserve the yard for the generator after its base and sets: nothing else (props, posts of the
 * POIs, containers) lands in the yard rect; roads keep running through it.
 */
export function reserveYard(ctx: GenCtx, rect: Rect, sets: readonly SiteSet[]): void {
  ctx.reserve(rect);
  for (const set of sets) {
    for (const r of set.rects) ctx.reserve({ x: r.x - 96, y: r.y - 96, w: r.w + 192, h: r.h + 192 });
    for (const c of set.circles) ctx.reserve({ x: c.x - c.r - 96, y: c.y - c.r - 96, w: 2 * c.r + 192, h: 2 * c.r + 192 });
  }
}

/**
 * The window of a walk grid (`cell`, `cols` × `rows`) that covers the yard's field and, with a set,
 * every solid of that set grown by the walk clearance and a cell — the convoy's wrecks stand along its
 * whole path, gate to gate, far outside the field.
 */
export function siteWalkWindow(g: Pick<WalkGrid, "cell" | "cols" | "rows">, field: Rect, set?: SiteSet): WalkWindow {
  let x0 = field.x, y0 = field.y, x1 = field.x + field.w, y1 = field.y + field.h;
  if (set) {
    const m = WALK_CLEARANCE + g.cell;
    for (const r of set.rects) {
      x0 = Math.min(x0, r.x - m);
      y0 = Math.min(y0, r.y - m);
      x1 = Math.max(x1, r.x + r.w + m);
      y1 = Math.max(y1, r.y + r.h + m);
    }
    for (const c of set.circles) {
      x0 = Math.min(x0, c.x - c.r - m);
      y0 = Math.min(y0, c.y - c.r - m);
      x1 = Math.max(x1, c.x + c.r + m);
      y1 = Math.max(y1, c.y + c.r + m);
    }
  }
  const c0 = Math.max(0, Math.floor(x0 / g.cell)), r0 = Math.max(0, Math.floor(y0 / g.cell));
  const c1 = Math.min(g.cols - 1, Math.floor(x1 / g.cell)), r1 = Math.min(g.rows - 1, Math.floor(y1 / g.cell));
  return { c0, r0, cols: c1 - c0 + 1, rows: r1 - r0 + 1 };
}

/**
 * The window of the walk grid that a yard's walk patch covers (HW §6.6): the field; with `kind` (an
 * index of SITE_KINDS) also every solid of that set (siteWalkWindow — the convoy's wrecks).
 */
export function siteWindow(map: MapData, kind?: number): WalkWindow | null {
  if (!map.site) return null;
  return siteWalkWindow(getWalkGrid(map), map.site.field, kind === undefined ? undefined : map.site.sets[kind]);
}

/**
 * The walk patch of building set `kind` (an index of SITE_KINDS): the base walk grid over the set's
 * window (the yard's field, and for the convoy every wreck along its path) with that set's MOVE solids
 * stamped in (the same rasterisation as buildWalkGrid). A match pastes it over its walk grid for its
 * cycle (~26 thousand cells for a yard set, up to ~90 thousand for the convoy). Null without a yard.
 */
export function siteWalkPatch(map: MapData, kind: number): { window: WalkWindow; blocked: Uint8Array } | null {
  const window = siteWindow(map, kind);
  const set = map.site?.sets[kind];
  if (!window || !set) return null;
  const g = getWalkGrid(map);
  const blocked = new Uint8Array(window.cols * window.rows);
  for (let r = 0; r < window.rows; r++) {
    const src = (window.r0 + r) * g.cols + window.c0;
    blocked.set(g.blocked.subarray(src, src + window.cols), r * window.cols);
  }
  stampSolids(blocked, window, g.cell, clearanceOf(), set.rects, (i) => set.rects[i]!.f, set.circles, (i) => set.circles[i]!.f);
  return { window, blocked };
}

const clearanceOf = () => WALK_CLEARANCE;
