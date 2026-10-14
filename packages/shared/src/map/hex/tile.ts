/**
 * Hex tile generator (docs/HEX_WORLD.md §6): generateTile(def) builds the map of one tile of a layout,
 * deterministic per (layout, tile key, TILE.GEN_VERSION) — the seed comes from the layout and the tile
 * key, never from a match; the map lives the whole season (HW §6.1). generateMap(id) (map/generate.ts)
 * dispatches "hex/…" ids here; the Steppe keeps its template and MAP_GEN_VERSION.
 *
 * The square generator grid of TILE.SIZE is kept, but only the hexagon TILE.HEX is playable: cells
 * outside are RIM, the hex edge is a primitive of the collision index (map/query.ts HEX_BOUND), and
 * every footprint stays inside (GenCtx `hex`). Pipeline (HW §6.2; the order fixes the rng streams):
 *   1. the hex mask (GenCtx, applyRim after painting);
 *   2. edges: gate corridors reserved, E0 / E1 / E2 on the T1 home edge (plan.ts planEdges);
 *   3. the event yard on T2–T4 (site.ts placeYard), first;
 *   4. POI zones in the hex corners, the T1 centre zone (recipe.ts, plan.ts placeZones);
 *   5. roads: zone streets, gate and home roads to the hub, MST + 1 between the zones (planRoads);
 *   6. the river by biome (rollRiver, planRiver): a rolled river without a course redraws the zones
 *      (steps 1–6 are planTile);
 *   7. paintTile, reserveTerrain;
 *   8. the T2 paid exit, the yard base and every building set, POI layouts by kind, hunter cabins
 *      (T1 / T2), T1 spawns, gate covers, props (road cars, arrival screens, the wild), spots, bosses;
 *   9. the walk flood: arrival points, unreachable spots out, density to TILE_SPOTS, ambient, NPC
 *      posts (zone camps, building posts, yard posts, road camps), the garrison (zone posts, outposts:
 *      NPC_TILE), validateTile, the lock layer.
 */
import { PLAYER, WORLD } from "../../constants.js";
import { SOLID, buildCollisionIndex, type Rect } from "../../geometry.js";
import { MARAUDER, NPC, NPC_CLASSES, POI_GARRISON, garrisonRange, npcClassOfPost, rollNpcSpawns, type NpcClass } from "../../npc.js";
import { RES_PLAN } from "../../resource-events.js";
import { TILE_SPOTS } from "../../tile-loot.js";
import { EVAC, GATE, GEN, NPC_TILE, SITE_KINDS, TILE, type EdgeSlot, type TileTier } from "../../world-rules.js";
import { ALL, GenCtx, reserveTerrain } from "../context.js";
import { buildHexZone, hunterCabins, zoneSigns } from "../pois.js";
import { roadCars, wildProps } from "../props.js";
import {
  HEX_BOUND,
  buildWalkGrid,
  floodWalk,
  getCollisionIndex,
  getWalkGrid,
  mapHash,
  reachedNear,
  stampSolids,
  walkCellOf,
} from "../query.js";
import { lockedRooms } from "../locks.js";
import {
  balanceTileSpots,
  placeAmbient,
  placeBosses,
  placeBuildingPosts,
  placeBuildingSpots,
  placeNpcPosts,
  placeRoadCamps,
  placeTileWildSpots,
  settleTileSpots,
} from "../spots.js";
import { BOSS_CHANCE, CAMP_BY_TIER, RIVER_BANK, RIVER_HALF_WIDTH } from "../steppe.js";
import {
  TERRAIN,
  TERRAIN_INDOOR,
  TERRAIN_KIND_MASK,
  type BossKind,
  type MapCircle,
  type MapData,
  type MapId,
  type NpcPost,
  type TileGate,
  type WalkGrid,
  type Zone,
} from "../types.js";
import { distSqPointPolyline, overlaps } from "../util.js";
import { GATE_COVER_FLAGS, arrivalVisibility, chooseArrivals, circleHitsCorridor, placeCovers, placeScreens, rectHitsCorridor } from "./gates.js";
import { hexMapId, parseHexMapId } from "./coords.js";
import { hexLayout, layoutTile, type HexLayout } from "./layout.js";
import {
  d2,
  gateCentres,
  placePaidExit,
  placeT1Spawns,
  placeZones,
  planEdges,
  planRiver,
  planRoads,
  porterRoads,
  polylineCrossings,
  rectDist2,
  paintTile,
  rollRiver,
  type RiverPlan,
  type RoadPlan,
  type TileDef,
} from "./plan.js";
import { tileRecipe, type ZonePlan } from "./recipe.js";
import { SITE_REQUIRED_ANCHORS, buildSiteSets, buildYardBase, convoyPathOf, placeYard, reserveYard, siteField } from "./site.js";
import { edgeToXY, hexDepth, hexGateCentre, hexNearestEdge, xyToEdge } from "./shape.js";

export type { TileDef } from "./plan.js";

/** Generator version of hex tiles (TILE.GEN_VERSION; MAP_GEN_VERSION 5 stays with the Steppe). */
export const TILE_GEN_VERSION = TILE.GEN_VERSION;

/** FNV-1a of a string (seeds, digests): integer math only. */
function fnv(s: string, h = 0x811c9dc5): number {
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Layout seed of a tile: FNV-1a of its map id and the generator version (the map lives the season, HW §6.1). */
export function tileSeed(layoutId: string, q: number, r: number): number {
  return fnv(`${hexMapId(layoutId, q, r)}#${TILE_GEN_VERSION}`);
}

/** The generator input of a layout tile; `seed` overrides the tile's own (property tests). */
export function tileDef(layout: HexLayout, key: string, seed?: number): TileDef {
  const t = layoutTile(layout, key);
  if (!t) throw new Error(`hex tile ${key} is not in layout ${layout.id}`);
  return {
    mapId: t.mapId, layoutId: layout.id, key: t.key, q: t.q, r: t.r, name: t.name, tier: t.tier, biome: t.biome,
    edges: t.edges.map((e) => ({ slot: e.slot, kind: e.kind, to: e.to })),
    seed: seed ?? tileSeed(layout.id, t.q, t.r),
  };
}

/** The def of a hex map id, or null (not a hex id, unknown layout, no such tile). */
export function tileDefOfMapId(id: string): TileDef | null {
  const p = parseHexMapId(id);
  if (!p) return null;
  let layout: HexLayout;
  try {
    layout = hexLayout(p.layoutId);
  } catch {
    return null;
  }
  const key = `${p.q},${p.r}`;
  return layoutTile(layout, key) ? tileDef(layout, key) : null;
}

/** Is `id` a hex tile of a layout this build knows? */
export function isHexTileId(id: string): boolean {
  return tileDefOfMapId(id) !== null;
}

export interface TileReport {
  errors: string[];
  /** Containers and loose loot dropped while settling (unreachable, too near a gate). */
  dropped: { containers: number; loot: number };
  counts: Record<string, number>;
}

/** Point a gate's walk is tested at: GATE.R / 2 inside the edge, on the gate's centre line. */
function gateProbe(slot: EdgeSlot): { x: number; y: number } {
  return edgeToXY(slot, 0, GATE.R / 2);
}

/** The flood start of a tile (HW §6.8): E0 on T1, else the first gate. */
function floodStart(map: Pick<MapData, "extracts" | "gates">): { x: number; y: number } | null {
  const e0 = map.extracts.find((e) => e.id === "E0");
  if (e0) return { x: e0.x, y: e0.y };
  const g = map.gates?.[0];
  return g ? edgeToXY(g.slot as EdgeSlot, 0, GATE.ARRIVALS.V_MIN) : null;
}

export interface GenerateTileOpts {
  /** Throw when validateTile reports errors (default); false returns the map with its report. */
  strict?: boolean;
  /**
   * "full" (default): every check of validateTile, the per-set floods included (CI, the property
   * test, world meta); "basic": without the per-set floods (generateMap at runtime — the sets are
   * proven by CI for this layout's seeds); "none": no validation (timing the generator alone).
   */
  validate?: "full" | "basic" | "none";
}

/** Steps 1–6 of a tile (HW §6.2): the context with the edges, the yard rect, zones, roads and river planned, nothing painted. */
export interface TilePlan {
  ctx: GenCtx;
  gateSlots: EdgeSlot[];
  gates: Array<{ slot: EdgeSlot; x: number; y: number }>;
  /** The yard rect and its field (T2–T4), else null. */
  yard: Rect | null;
  field: Rect | null;
  /** The recipe's zones (plans) and the ones placed. */
  plans: ZonePlan[];
  zones: Zone[];
  roads: RoadPlan;
  river: RiverPlan;
}

/**
 * Plan a tile (HW §6.2 steps 1–6): the square frame, gate corridors and the T1 extracts, the yard,
 * the zones, roads and the river — every placement rule decided, nothing built yet. generateTile
 * continues from it; tests read the plan without building the POIs.
 */
export function planTile(def: TileDef): TilePlan {
  const size = TILE.SIZE;
  const ctx = new GenCtx(def.seed, size, size, TILE.BLOCK, WORLD.BORDER, TILE.TERRAIN_CELL, true);
  const W = ctx.width, H = ctx.height, Bd = ctx.border;
  // The square frame stays behind the rim (TILE.RIM): rects[0..3] like the Steppe.
  ctx.rect(0, 0, W, Bd, ALL, "border", 0);
  ctx.rect(0, H - Bd, W, Bd, ALL, "border", 0);
  ctx.rect(0, Bd, Bd, H - 2 * Bd, ALL, "border", 1);
  ctx.rect(W - Bd, Bd, Bd, H - 2 * Bd, ALL, "border", 1);

  const gateSlots = def.edges.filter((e) => e.kind === "gate").map((e) => e.slot);
  const gates = gateCentres(def);
  // 2. edges.
  planEdges(ctx, def);
  // 3. the yard (T2–T4), 4. zones, 5. roads, 6. river. A tile that rolls a river (its biome's chance)
  // and finds no course for it redraws the zone layout, from the second half of the tries with a new
  // yard shift too (GEN.RIVER_ZONE_REDRAWS layouts in all); none fits — the first layout without the river.
  const siteRng = ctx.rng("site");
  const placeSite = () => {
    const rect = def.tier >= 2 ? placeYard(siteRng, gates, GATE.CLEAR.SITE) : null;
    return { yard: rect, field: rect ? siteField(rect) : null };
  };
  const plans = tileRecipe(def.tier, def.biome, TILE.BLOCK, ctx.rng("recipe"));
  const zoneRng = ctx.rng("zones");
  const riverRng = ctx.rng("river");
  const wantRiver = rollRiver(def, riverRng);
  type Layout = { yard: Rect | null; field: Rect | null; zones: Zone[]; roads: RoadPlan; river: RiverPlan };
  const layoutOnce = (site: { yard: Rect | null; field: Rect | null }, zones: Zone[], river: boolean): Layout => {
    const { yard, field } = site;
    const hub = yard ? { x: yard.x + yard.w / 2, y: yard.y + yard.h / 2 } : { x: TILE.HEX.CX, y: TILE.HEX.CY };
    ctx.zones.splice(0, ctx.zones.length, ...zones);
    ctx.roads.length = 0;
    ctx.roadIds.length = 0;
    const roads = planRoads(ctx, def, zones, hub, ctx.rng("roads"));
    return { yard, field, zones, roads, river: river ? planRiver(ctx, def, zones, yard, riverRng) : { pts: [], fords: [] } };
  };
  let site = placeSite();
  let first: { site: typeof site; zones: Zone[] } | null = null;
  let got: Layout | null = null;
  for (let a = 0; a < (wantRiver ? GEN.RIVER_ZONE_REDRAWS : 1); a++) {
    if (a >= GEN.RIVER_ZONE_REDRAWS / 2 && def.tier >= 2) site = placeSite();
    const zones = placeZones(ctx, def, plans, zoneRng, site.field);
    if (first === null || zones.length > first.zones.length) first = { site, zones };
    if (zones.length < plans.length && wantRiver) continue;
    const l = layoutOnce(site, zones, wantRiver);
    if (!wantRiver || l.river.pts.length > 0) {
      got = l;
      break;
    }
  }
  const { yard, field, zones, roads, river } = got ?? layoutOnce(first!.site, first!.zones, false);
  return { ctx, gateSlots, gates, yard, field, plans, zones, roads, river };
}

/**
 * Build a tile. `strict` (default) throws when validateTile reports errors; `strict: false` returns
 * the map with its report for inspection.
 */
export function generateTile(def: TileDef, opts: GenerateTileOpts = {}): { map: MapData; report: TileReport } {
  const { ctx, gateSlots, gates, yard, field, plans, zones, roads, river } = planTile(def);
  const W = ctx.width, H = ctx.height;
  // 7. ground.
  paintTile(ctx, def, ctx.rng("forest"), zones, yard, river);
  reserveTerrain(ctx);
  // 8. extracts, the yard, POIs, spawns, covers, props, spots.
  placePaidExit(ctx, def, yard);
  let site: MapData["site"];
  if (yard && field) {
    const base = buildYardBase(ctx, yard);
    const convoy = roads.convoy
      ? { path: convoyPathOf(roads.bySlot.get(roads.convoy[0])!, roads.bySlot.get(roads.convoy[1])!), from: roads.convoy[0], to: roads.convoy[1] }
      : null;
    const sets = buildSiteSets(ctx, ctx.rng("site-sets"), yard, base, convoy, gateSlots);
    reserveYard(ctx, yard, sets);
    site = { rect: yard, field, sets, convoyPath: convoy ? convoy.path : [] };
  }
  for (const z of zones) buildHexZone(ctx, z);
  if (def.tier <= 2) hunterCabins(ctx);
  zoneSigns(ctx);
  if (def.tier === 1) {
    const layout = hexLayout(def.layoutId);
    const ring2 = (key: string) => (layoutTile(layout, key)?.ring ?? 0) === 2;
    placeT1Spawns(ctx, def, ctx.rng("spawns"), porterRoads(def, roads, ring2));
  }
  const covers = new Map<EdgeSlot, TileGate["covers"]>();
  for (const s of gateSlots) covers.set(s, placeCovers(ctx, s));
  roadCars(ctx);
  const screenRng = ctx.rng("screens");
  for (const s of gateSlots) placeScreens(ctx, screenRng, s, GATE.ARRIVALS.SCREENS);
  wildProps(ctx);

  const gateClear2 = GATE.CLEAR.LOOT * GATE.CLEAR.LOOT;
  const yardBox = field;
  const keepSpot = (x: number, y: number) =>
    !gates.some((g) => d2(g.x, g.y, x, y) < gateClear2) && !(yardBox && x > yardBox.x && x < yardBox.x + yardBox.w && y > yardBox.y && y < yardBox.y + yardBox.h);
  placeBuildingSpots(ctx);
  const spots = TILE_SPOTS.TIERS[def.tier];
  placeTileWildSpots(ctx, spots.containers[0]!, Math.round(spots.lootSpots * 0.3), keepSpot);
  placeBosses(ctx);
  for (const b of ctx.bosses) b.chance = def.tier >= 2 ? RES_PLAN.BOSS_P[def.tier as 2 | 3 | 4] : BOSS_CHANCE[b.kind];

  // 9. the walk flood, arrival points.
  const idx = buildCollisionIndex({ rects: ctx.rects, circles: ctx.circles }, W, H);
  idx.bound = HEX_BOUND;
  const g = buildWalkGrid({ width: W, height: H }, idx);
  const start0 = def.tier === 1 ? ctx.extracts.find((e) => e.id === "E0")! : edgeToXY(gateSlots[0]!, 0, GATE.ARRIVALS.V_MIN);
  let reached = floodWalk(g, start0.x, start0.y);
  // Arrival points keep off the yard's field and every building set's solids (the convoy's wrecks stand
  // along its path, near its two gates): a set switched on never covers an arrival point.
  const avoid: Rect[] = field ? [field] : [];
  const inField = (q: Rect) => field !== null && q.x >= field.x && q.y >= field.y && q.x + q.w <= field.x + field.w && q.y + q.h <= field.y + field.h;
  for (const set of site?.sets ?? []) {
    const boxes = [...set.rects.map((q) => ({ x: q.x, y: q.y, w: q.w, h: q.h })), ...set.circles.map((c) => ({ x: c.x - c.r, y: c.y - c.r, w: 2 * c.r, h: 2 * c.r }))];
    // The field is avoided already: only the solids outside it (the convoy's wrecks) are added.
    avoid.push(...boxes.filter((q) => !inField(q)));
  }
  const zoneRects = zones.map((z) => z.rect);
  const screens: MapCircle[] = [];
  const tileGates: TileGate[] = [];
  const arrRng = ctx.rng("arrivals");
  for (const s of gateSlots) {
    const e = def.edges[s]!;
    const c = hexGateCentre(s);
    tileGates.push({ slot: s, to: e.to!, x: c.x, y: c.y, r: GATE.R, arrivals: [], covers: covers.get(s)! });
  }
  // Rounds: choose (or top up) every gate's points, add the new screen rocks, re-flood; a point a
  // later screen walled off is dropped and its gate tops up in the next round.
  // A gate still short after two rounds starts over with screens from its first candidate.
  let stamped = 0;
  for (let round = 0; round < 4; round++) {
    for (const tg of tileGates) {
      if (tg.arrivals.length >= GATE.ARRIVALS.COUNT) continue;
      const restart = round >= 2;
      tg.arrivals = chooseArrivals(ctx, arrRng, tg.slot as EdgeSlot, idx, (x, y) => reached[walkCellOf(g, x, y)] === 1, avoid, screens, restart ? [] : tg.arrivals, restart ? 0 : undefined, zoneRects);
    }
    if (screens.length === stamped) {
      if (tileGates.every((tg) => tg.arrivals.length >= GATE.ARRIVALS.COUNT)) break;
      continue;
    }
    const fresh = screens.slice(stamped);
    stamped = screens.length;
    stampSolids(g.blocked, { c0: 0, r0: 0, cols: g.cols, rows: g.rows }, g.cell, PLAYER.RADIUS + 4, [], () => 0, fresh, () => SOLID.ALL);
    reached = floodWalk(g, start0.x, start0.y);
    let lost = false;
    for (const tg of tileGates) {
      const kept = tg.arrivals.filter((a) => reachedNear(g, reached, a.x, a.y, 48));
      if (kept.length < tg.arrivals.length) lost = true;
      tg.arrivals = kept;
    }
    if (!lost && tileGates.every((tg) => tg.arrivals.length >= GATE.ARRIVALS.COUNT)) break;
  }
  ctx.circles.push(...screens);
  const reachedAt = (x: number, y: number) => reached[walkCellOf(g, x, y)] === 1;

  const dropped = settleTileSpots(ctx, g, reached, keepSpot);
  balanceTileSpots(ctx, ctx.rng("tier-balance"), spots, keepSpot, reachedAt);
  placeAmbient(ctx);
  const ambient = ctx.ambient.filter((a) => hexDepth(a.x, a.y) >= 0);
  ctx.ambient.splice(0, ctx.ambient.length, ...ambient);

  // NPC posts: GATE.CLEAR.POSTS from gate centres and arrival points (HW §6.5).
  const postClear2 = GATE.CLEAR.POSTS * GATE.CLEAR.POSTS;
  const arrivalPts = tileGates.flatMap((t) => t.arrivals);
  const postClear = (x: number, y: number) =>
    hexDepth(x, y) >= 2 * GEN.VALIDATE_EDGE_DEPTH_PX &&
    !gates.some((q) => d2(q.x, q.y, x, y) < postClear2) &&
    !arrivalPts.some((q) => d2(q.x, q.y, x, y) < postClear2) &&
    reachedAt(x, y);
  // Zone posts and road camps keep out of the yard (its own posts are placeSitePosts').
  ctx.postOk = (x, y) => postClear(x, y) && !(yardBox && x > yardBox.x && x < yardBox.x + yardBox.w && y > yardBox.y && y < yardBox.y + yardBox.h);
  placeNpcPosts(ctx, { ids: roads.campRoads, squads: GEN.ROAD_CAMPS });
  const RC = GEN.ROAD_CAMP_RELAXED;
  const campRng = ctx.rng("npc-road-camps");
  for (const sep of [RC.SEP_PX, NPC.POST_MIN_SEP_PX]) placeRoadCamps(ctx, campRng, roads.campRoads, GEN.ROAD_CAMPS, { zone: RC.ZONE_CLEAR_PX, campSep: sep, step: RC.STEP_PX });
  placeBuildingPosts(ctx);
  if (site) placeSitePosts(ctx, def.tier, site, postClear);
  settlePosts(ctx, g, reached);
  placeGarrison(ctx, def.tier, roads, postClear, yardBox, ctx.rng("npc-garrison"));
  assignNpcMix(ctx.npcPosts, def.tier);

  const map: MapData = {
    id: def.mapId as MapId,
    genVersion: TILE_GEN_VERSION,
    seed: def.seed,
    width: W,
    height: H,
    terrain: ctx.terrain.data,
    terrainCols: ctx.terrain.cols,
    terrainRows: ctx.terrain.rows,
    terrainCell: ctx.terrain.cell,
    zones: ctx.zones,
    roads: ctx.roads,
    river: ctx.river,
    rects: ctx.rects,
    circles: ctx.circles,
    bushes: ctx.bushes,
    decals: ctx.decals,
    buildings: ctx.buildings,
    containers: ctx.containers,
    lootSpots: ctx.lootSpots,
    spawns: ctx.spawns,
    extracts: ctx.extracts,
    bosses: ctx.bosses,
    ambient: ctx.ambient,
    npcPosts: ctx.npcPosts,
    shape: { kind: "hex", cx: TILE.HEX.CX, cy: TILE.HEX.CY, r: TILE.HEX.R, a: TILE.HEX.A },
    tile: { layoutId: def.layoutId, key: def.key, q: def.q, r: def.r, tier: def.tier, biome: def.biome, name: def.name },
    edges: def.edges.map((e) => ({ slot: e.slot, kind: e.kind, to: e.to })),
    gates: tileGates,
    ...(site ? { site } : {}),
  };
  const mode = opts.validate ?? "full";
  const v = mode === "none" ? { errors: [] } : validateTile(map, { expectZones: plans.length, skipSets: mode === "basic" });
  const report: TileReport = {
    errors: v.errors,
    dropped,
    counts: {
      rects: map.rects.length, circles: map.circles.length, buildings: map.buildings.length, containers: map.containers.length,
      lootSpots: map.lootSpots.length, spawns: map.spawns.length, extracts: map.extracts.length, bosses: map.bosses.length,
      npcPosts: map.npcPosts?.length ?? 0, zones: map.zones.length, screens: screens.length,
    },
  };
  if (opts.strict !== false && v.errors.length > 0) throw new Error(`map ${def.mapId} (seed ${def.seed}): ${v.errors.join("; ")}`);
  return { map, report };
}

/** Yard posts of a cycle without an event (GEN.SITE_POSTS[tier], kind "site"): free ground in the yard, apart, off the idle set. */
function placeSitePosts(ctx: GenCtx, tier: TileTier, site: NonNullable<MapData["site"]>, clear: (x: number, y: number) => boolean): void {
  const want = tier >= 2 ? GEN.SITE_POSTS[tier as 2 | 3 | 4] : 0;
  const rng = ctx.rng("npc-site");
  const idle = site.sets[0]!;
  const r = site.rect;
  const sep = POI_GARRISON.POST_SEP_PX;
  const mine: NpcPost[] = [];
  const blockedBy = (x: number, y: number) =>
    idle.rects.some((q) => x > q.x - 96 && x < q.x + q.w + 96 && y > q.y - 96 && y < q.y + q.h + 96) ||
    idle.circles.some((c) => d2(c.x, c.y, x, y) < (c.r + 96) * (c.r + 96)) ||
    ctx.rects.some((q) => (q.f & SOLID.MOVE) !== 0 && x > q.x - 72 && x < q.x + q.w + 72 && y > q.y - 72 && y < q.y + q.h + 72 && overlaps(q, r, 0));
  for (let t = 0; t < 600 && mine.length < want; t++) {
    const x = Math.round(r.x + 400 + rng() * (r.w - 800)), y = Math.round(r.y + 400 + rng() * (r.h - 800));
    if (blockedBy(x, y)) continue;
    if (mine.some((p) => d2(p.x, p.y, x, y) < sep * sep)) continue;
    if (!clear(x, y)) continue;
    const p: NpcPost = { id: ctx.npcPosts.length, zone: null, tier: tier as NpcPost["tier"], kind: "site", x, y, patrol: [], size: [1, 2], chance: 1 };
    ctx.npcPosts.push(p);
    mine.push(p);
  }
}

// ---------------------------------------------------------------- the garrison (HW §6.5, NPC_TILE)

/** Match seeds of the garrison estimate, NPC_TILE.GARRISON_SEEDS of them (fixed: the generator and the tests read the same number). */
const GARRISON_SEEDS: readonly number[] = Array.from({ length: NPC_TILE.GARRISON_SEEDS }, (_, i) => Math.imul(i + 1, 0x9e3779b1) >>> 0);
/** Outpost batches at most (each re-estimates the garrison). */
const GARRISON_ROUNDS = 8;

/**
 * Expected NPCs of every post in a cycle without an event (index = post index): the mean members of
 * rollNpcSpawns (the chance roll, the building groups, the POI minimums, the cap) over GARRISON_SEEDS
 * fixed match seeds. Classes do not change it (the roll reads tiers and kinds, not `cls`).
 */
export function postExpectations(posts: readonly NpcPost[]): number[] {
  const at = new Map(posts.map((p, i) => [p.id, i]));
  const e = posts.map(() => 0);
  for (const s of GARRISON_SEEDS) for (const q of rollNpcSpawns(s, posts)) e[at.get(q.postId)!]! += q.members / GARRISON_SEEDS.length;
  return e;
}

/**
 * Expected NPCs on a tile's posts in a cycle without an event (Σ postExpectations): the garrison of
 * HW §6.5 — what validateTile compares with NPC_TILE.TIERS[tier].garrison.
 */
export function tileGarrison(posts: readonly NpcPost[]): number {
  let n = 0;
  for (const s of GARRISON_SEEDS) for (const q of rollNpcSpawns(s, posts)) n += q.members;
  return n / GARRISON_SEEDS.length;
}

/** Expected NPCs by marauder class (npcClassOfPost) on a tile's posts — the class mix of HW §6.5, NPC_TILE.TIERS[t].mix. */
export function tileNpcMix(posts: readonly NpcPost[]): Record<NpcClass, number> {
  const e = postExpectations(posts);
  const out: Record<NpcClass, number> = { low: 0, mid: 0, high: 0, top: 0 };
  posts.forEach((p, i) => (out[npcClassOfPost(p)] += e[i]!));
  return out;
}

/** Order of post kinds inside one class rank: the first ones take a lower class of the mix, the last ones a higher one. */
const MIX_KIND_ORDER = (p: NpcPost): number => (p.kind === "road" ? 0 : p.zone === null && p.kind === "poi" ? 1 : p.kind === "site" ? 2 : p.kind === "bld" ? 4 : 3);

/** Posts on either side of a class boundary that the mix's local search may move across it. */
const MIX_WINDOW = 8;

/**
 * Give every post its marauder class from the tile's mix (HW §6.5, NPC_TILE.TIERS[tier].mix): posts in
 * the order of the class they would have (road camps low, POI posts by zone tier), then by kind (road
 * camps, outposts, yard posts, zone posts, building posts — so a lower class of the mix is taken by the
 * roads and outposts first and a higher one by the buildings), then by id; walking that order, a post
 * takes the class whose share of the expected garrison (postExpectations) holds its midpoint. Then a
 * local search near each class boundary (MIX_WINDOW posts each side): moving one post across it, or
 * swapping two, while the squared misses of the classes shrink — a squad is 1–4 NPCs, so the boundary
 * alone misses by up to two. Classes outside the mix get none (on T3/T4 the road camps are not low).
 * Patrol points beyond half the new leash are dropped.
 */
function assignNpcMix(posts: NpcPost[], tier: TileTier): void {
  const mix = NPC_TILE.TIERS[tier].mix as Readonly<Partial<Record<NpcClass, number>>>;
  const classes = NPC_CLASSES.filter((c) => (mix[c] ?? 0) > 0);
  const e = postExpectations(posts);
  const total = e.reduce((a, b) => a + b, 0);
  const pct = classes.reduce((a, c) => a + mix[c]!, 0);
  const target = classes.map((c) => (mix[c]! * total) / pct);
  const bounds: number[] = [];
  let acc = 0;
  for (const t of target) bounds.push((acc += t));
  const rank = (p: NpcPost) => NPC_CLASSES.indexOf(npcClassOfPost({ kind: p.kind, tier: p.tier }));
  const order = posts.map((p, i) => ({ i, r: rank(p), k: MIX_KIND_ORDER(p), id: p.id }));
  order.sort((a, b) => a.r - b.r || a.k - b.k || a.id - b.id);
  // Class index per post (index into `classes`), by the midpoint of each post's share.
  const cls = posts.map(() => 0);
  const have = classes.map(() => 0);
  let sum = 0;
  for (const { i } of order) {
    const mid = sum + e[i]! / 2;
    let j = 0;
    while (j < classes.length - 1 && mid >= bounds[j]!) j++;
    cls[i] = j;
    have[j]! += e[i]!;
    sum += e[i]!;
  }
  // Local search: squared misses of the two classes of a boundary.
  const miss = (j: number) => (have[j]! - target[j]!) * (have[j]! - target[j]!);
  for (let pass = 0, better = true; pass < 4 && better; pass++) {
    better = false;
    for (let j = 0; j + 1 < classes.length; j++) {
      const at = order.findIndex(({ i }) => cls[i]! > j);
      const pos = at < 0 ? order.length : at;
      const near = order.slice(Math.max(0, pos - MIX_WINDOW), pos + MIX_WINDOW).map((o) => o.i).filter((i) => cls[i] === j || cls[i] === j + 1);
      const tryMove = (moves: ReadonlyArray<readonly [number, number]>): boolean => {
        const before = miss(j) + miss(j + 1);
        for (const [i, to] of moves) {
          have[cls[i]!]! -= e[i]!;
          have[to]! += e[i]!;
        }
        if (miss(j) + miss(j + 1) < before - 1e-9) {
          for (const [i, to] of moves) cls[i] = to;
          return true;
        }
        for (const [i, to] of moves) {
          have[to]! -= e[i]!;
          have[cls[i]!]! += e[i]!;
        }
        return false;
      };
      for (const i of near) if (tryMove([[i, cls[i] === j ? j + 1 : j]])) better = true;
      for (const a of near) {
        for (const b of near) {
          if (cls[a] === j && cls[b] === j + 1 && tryMove([[a, j + 1], [b, j]])) better = true;
        }
      }
    }
  }
  posts.forEach((p, i) => {
    p.cls = classes[cls[i]!]!;
    const half = MARAUDER[p.cls].leashPx / 2;
    p.patrol = p.patrol.filter((q) => d2(q.x, q.y, p.x, p.y) <= half * half);
  });
}

/** Posts a zone needs so its POI minimum (POI_GARRISON.POI_MIN, the top of the range) fits in squads of SQUAD_MAX. */
export function zonePostsWanted(tier: number): number {
  return Math.ceil(garrisonRange(tier)[1] / POI_GARRISON.SQUAD_MAX);
}

/**
 * Bring the tile's posts to its garrison (HW §6.5, NPC_TILE.TIERS[tier].garrison; WP-7 spends it):
 * 1. every zone, highest tier first, gets "poi" posts (its tier, CAMP_BY_TIER squads) on free outdoor
 *    ground inside it until it has zonePostsWanted(tier) posts — room for its POI minimum — or no
 *    ground is left (posts keep GATE.CLEAR.POSTS from gates and arrival points: a corner zone by two
 *    gates may have little);
 * 2. while tileGarrison is under garrison × (1 − NPC_TILE.GARRISON_TOL / 3): outposts — "poi" posts without a zone,
 *    the tile's tier (its NPC class), CAMP_BY_TIER squads that always spawn (the garrison, chance 1) —
 *    beside the gate, home and link roads
 *    (seeded order), NPC_TILE.OUTPOST_ZONE_CLEAR_PX outside zone rects and outside the yard field, then on any
 *    free ground of the tile; added in batches of the missing NPCs over one outpost's expectation.
 * 3. still short (no ground left for outposts): the outposts' squads grow by one NPC each, round robin,
 *    up to POI_GARRISON.SQUAD_MAX.
 * Every post: reached ground, `clear` (the gate / arrival clearance), NPC clearances from spawns,
 * extracts and boss points, POI_GARRISON.POST_SEP_PX from zone posts and NPC.POST_MIN_SEP_PX between
 * outposts and from any post.
 */
function placeGarrison(
  ctx: GenCtx,
  tier: TileTier,
  roads: RoadPlan,
  clear: (x: number, y: number) => boolean,
  field: Rect | null,
  rng: () => number,
): void {
  const posts = ctx.npcPosts;
  const groundOk = (x: number, y: number): boolean => {
    const r: Rect = { x: x - 40, y: y - 40, w: 80, h: 80 };
    if (!ctx.inBounds(r, 200)) return false;
    const byte = ctx.terrain.byteAt(x, y);
    if ((byte & TERRAIN_INDOOR) !== 0) return false;
    const kind = byte & TERRAIN_KIND_MASK;
    if (kind === TERRAIN.WATER || kind === TERRAIN.SHALLOW || kind === TERRAIN.BRIDGE || kind === TERRAIN.FOREST || kind === TERRAIN.RIM) return false;
    if (!ctx.blocks.free(r, 8)) return false;
    if (ctx.buildings.some((b) => x > b.floor.x - 64 && x < b.floor.x + b.floor.w + 64 && y > b.floor.y - 64 && y < b.floor.y + b.floor.h + 64)) return false;
    if (ctx.spawns.some((p) => d2(p.x, p.y, x, y) < NPC.SPAWN_CLEAR_PX * NPC.SPAWN_CLEAR_PX)) return false;
    if (ctx.extracts.some((e) => d2(e.x, e.y, x, y) < NPC.EXTRACT_CLEAR_PX * NPC.EXTRACT_CLEAR_PX)) return false;
    if (ctx.bosses.some((b) => d2(b.x, b.y, x, y) < NPC.BOSS_CLEAR_PX * NPC.BOSS_CLEAR_PX)) return false;
    if (field && x > field.x && x < field.x + field.w && y > field.y && y < field.y + field.h) return false;
    return clear(x, y);
  };
  const apart = (x: number, y: number, d: number) => posts.every((p) => d2(p.x, p.y, x, y) >= d * d);
  const add = (zone: Zone | null, x: number, y: number) => {
    const camp = CAMP_BY_TIER[zone ? zone.tier : tier];
    posts.push({
      id: posts.length, zone: zone ? zone.id : null, tier: zone ? zone.tier : tier, kind: "poi", x, y, patrol: [],
      size: [camp.size[0], camp.size[1]], chance: zone ? camp.chance : 1,
    });
  };
  const shuffled = <T,>(a: T[]): T[] => {
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const t = a[i]!;
      a[i] = a[j]!;
      a[j] = t;
    }
    return a;
  };
  // 1. Zones: room for their POI minimum.
  const zones = [...ctx.zones].sort((a, b) => b.tier - a.tier || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const z of zones) {
    let have = posts.filter((p) => p.zone === z.id).length;
    const want = zonePostsWanted(z.tier);
    if (have >= want) continue;
    const cands: Array<[number, number]> = [];
    for (let y = z.rect.y + 128; y < z.rect.y + z.rect.h - 96; y += 128) for (let x = z.rect.x + 128; x < z.rect.x + z.rect.w - 96; x += 128) cands.push([x, y]);
    for (const [x, y] of shuffled(cands)) {
      if (have >= want) break;
      if (!groundOk(x, y) || !apart(x, y, POI_GARRISON.POST_SEP_PX)) continue;
      add(z, x, y);
      have++;
    }
  }
  // 2. Outposts until the garrison is reached.
  const goal = NPC_TILE.TIERS[tier].garrison;
  const camp = CAMP_BY_TIER[tier];
  const each = (camp.size[0] + camp.size[1]) / 2;
  const zoneClear2 = NPC_TILE.OUTPOST_ZONE_CLEAR_PX * NPC_TILE.OUTPOST_ZONE_CLEAR_PX;
  const offZones = (x: number, y: number) => !ctx.zones.some((z) => rectDist2(z.rect, x, y) < zoneClear2);
  const besideRoads: Array<[number, number]> = [];
  for (const id of roads.campRoads) {
    const road = ctx.roads[ctx.roadIds.indexOf(id)];
    if (!road) continue;
    const off = Math.round(road.width / 2 + 160);
    const p = road.pts;
    for (let i = 0; i + 3 < p.length; i += 2) {
      const ax = p[i]!, ay = p[i + 1]!, dx = p[i + 2]! - ax, dy = p[i + 3]! - ay;
      const span = Math.max(Math.abs(dx), Math.abs(dy));
      for (let k = 128; k < span; k += 256) {
        const x = ax + (dx * k) / span, y = ay + (dy * k) / span;
        // Beside the road: (−dy, dx) / span is between 1 and √2 long — off to off·√2 px out.
        for (const side of [1, -1]) besideRoads.push([Math.round(x - (dy / span) * off * side), Math.round(y + (dx / span) * off * side)]);
      }
    }
  }
  const wild: Array<[number, number]> = [];
  for (let y = 256; y < TILE.SIZE; y += 512) for (let x = 256; x < TILE.SIZE; x += 512) wild.push([x, y]);
  const queue = [...shuffled(besideRoads), ...shuffled(wild)];
  let at = 0;
  for (let est = tileGarrison(posts), round = 0; est < goal * (1 - NPC_TILE.GARRISON_TOL / 3) && at < queue.length && round < GARRISON_ROUNDS; round++) {
    let need = Math.ceil((goal - est) / each);
    for (; need > 0 && at < queue.length; at++) {
      const [x, y] = queue[at]!;
      if (!offZones(x, y) || !groundOk(x, y) || !apart(x, y, NPC.POST_MIN_SEP_PX)) continue;
      add(null, x, y);
      need--;
    }
    est = tileGarrison(posts);
  }
  // 3. No ground left for outposts (a forest tile with a river): their squads grow by one NPC, round
  //    robin, up to POI_GARRISON.SQUAD_MAX.
  const outposts = posts.filter((p) => p.kind === "poi" && p.zone === null);
  for (let est = tileGarrison(posts), grew = true; est < goal * (1 - NPC_TILE.GARRISON_TOL / 3) && grew; ) {
    grew = false;
    for (const p of outposts) {
      if (est >= goal * (1 - NPC_TILE.GARRISON_TOL / 3)) break;
      if (p.size[0] < p.size[1]) p.size[0]++;
      else if (p.size[1] < POI_GARRISON.SQUAD_MAX) p.size[1]++;
      else continue;
      grew = true;
      est = tileGarrison(posts);
    }
  }
}

/** Posts onto reached ground (nudged ≤ 192 px) or dropped; ids renumbered = index (validateMap's rule). */
function settlePosts(ctx: GenCtx, g: WalkGrid, reached: Uint8Array): void {
  const ok = (p: { x: number; y: number }) => reached[walkCellOf(g, p.x, p.y)] === 1 && hexDepth(p.x, p.y) >= GEN.VALIDATE_EDGE_DEPTH_PX * 2;
  const posts = ctx.npcPosts.filter(ok);
  posts.forEach((p, i) => {
    p.id = i;
    p.patrol = p.patrol.filter(ok);
  });
  ctx.npcPosts.splice(0, ctx.npcPosts.length, ...posts);
}

// ---------------------------------------------------------------- validateTile (HW §6.8)

export interface ValidateTileOpts {
  /** Zones the recipe asked for (generateTile passes it; a short placement is an error). */
  expectZones?: number;
  /** Skip the per-set floods (faster; the property test keeps them on). */
  skipSets?: boolean;
}

/**
 * Strict checks of a hex tile (HW §6.8), every failure a line in `errors`:
 * - the shape is TILE.HEX; the flood from gate 0 (T1: E0) reaches every gate, arrival point, extract,
 *   the yard anchors of every building set (each set switched on) and the convoy path, and never a
 *   cell outside the hexagon;
 * - containers, loot, NPC posts, boss and guard points, yard anchors deeper than
 *   GEN.VALIDATE_EDGE_DEPTH_PX; spawns in the EVAC.T1_SPAWN band, MIN_SEP_PX apart; no MOVE solid (sets included)
 *   crosses the hex edge or stands in a gate corridor;
 * - TILE_SPOTS counts within TILE_SPOTS.TOLERANCE; ≥ EVAC.T1_SPAWNS_MIN spawns on T1, none deeper;
 *   extracts by tier (EVAC.BY_TIER), E1 / E2 / the paid exit closing EVAC.EARLY_CLOSE_MS before the
 *   wipe; GEN.LOCKED_ROOMS locked rooms; the recipe's zones, apart; the boss point on T2–T4;
 * - GATE.CLEAR from gate centres (loot, zones, posts — also from arrival points —, spawns, extracts,
 *   the yard); GATE.ARRIVALS count, separation and visibility;
 * - each building set: its required anchors, islands ≤ GEN.SITE_ISLAND_MAX_PX, and with the set on,
 *   every cell of the tile that the base flood reached and the set does not cover is still reached
 *   (no region splits — the whole tile: the convoy's wrecks stand along its path, outside the yard);
 * - what the generator keeps by construction: arrival points in the GATE.ARRIVALS band; T1 spawns
 *   E0_CLEAR_PX from E0 and PORTER_ROAD_CLEAR_PX from the porter roads, GEN.SITE_SPAWN_CLEAR_PX from a
 *   yard field; zone margins (GEN.ZONE_EDGE_MARGIN_BLOCKS from the edge, ZONE_SITE_MARGIN_BLOCKS from
 *   the field); roads (validateRoads), the river (validateRiver); the yard base — SITE_BASE.COVERS
 *   MOVE|SHOT covers, FENCE_PASSES passes, SITE_IDLE_COVERS, SITE_POSTS yard posts, set islands
 *   GEN.SITE_CORRIDOR_MIN_PX apart and from the base; the garrison within NPC_TILE.GARRISON_TOL of NPC_TILE.
 */
export function validateTile(map: MapData, opts: ValidateTileOpts = {}): { errors: string[] } {
  const errors: string[] = [];
  const tile = map.tile;
  const shape = map.shape;
  if (!tile || !shape || !map.edges || !map.gates) return { errors: ["not a hex tile (no shape / tile / edges / gates)"] };
  if (shape.cx !== TILE.HEX.CX || shape.cy !== TILE.HEX.CY || shape.r !== TILE.HEX.R || shape.a !== TILE.HEX.A) errors.push("shape is not TILE.HEX");
  const tier = tile.tier as TileTier;
  const depthMin = GEN.VALIDATE_EDGE_DEPTH_PX;
  const idx = getCollisionIndex(map);
  const g = getWalkGrid(map);
  const start = floodStart(map);
  if (!start) return { errors: [...errors, "no flood start"] };
  const reached = floodWalk(g, start.x, start.y);
  // The flood never leaves the hexagon (cells outside are blocked by the hex edge).
  const rim = rimFloodError(g, reached);
  if (rim) errors.push(rim);
  const gateSlots = map.edges.filter((e) => e.kind === "gate").map((e) => e.slot as EdgeSlot);
  if (map.gates.length !== gateSlots.length) errors.push(`gates ${map.gates.length} ≠ gate edges ${gateSlots.length}`);
  for (const gt of map.gates) {
    const p = gateProbe(gt.slot as EdgeSlot);
    if (!reachedNear(g, reached, p.x, p.y, 96)) errors.push(`gate ${gt.slot} unreachable`);
    const A = GATE.ARRIVALS;
    if (gt.arrivals.length !== A.COUNT) errors.push(`gate ${gt.slot}: ${gt.arrivals.length} arrival points (want ${A.COUNT})`);
    gt.arrivals.forEach((a, i) => {
      if (!reachedNear(g, reached, a.x, a.y, 48)) errors.push(`gate ${gt.slot} arrival ${i} unreachable`);
      for (let j = i + 1; j < gt.arrivals.length; j++) {
        const b = gt.arrivals[j]!;
        if (d2(a.x, a.y, b.x, b.y) < A.MIN_SEP * A.MIN_SEP) errors.push(`gate ${gt.slot} arrivals ${i},${j} closer than ${A.MIN_SEP}`);
      }
    });
    for (const a of gt.arrivals) {
      // The band of GATE.ARRIVALS in edge coordinates (±1 px: points are whole pixels).
      const { u, v } = xyToEdge(gt.slot as EdgeSlot, a.x, a.y);
      if (v < A.V_MIN - 1 || v > A.V_MAX + 1 || Math.abs(u) > A.U_MAX + 1) errors.push(`gate ${gt.slot} arrival ${a.x},${a.y} outside the band (u ${Math.round(u)}, v ${Math.round(v)})`);
    }
    // No building set covers an arrival point when it is switched on (PLAYER.RADIUS + 8: the arrival's own clearance).
    const ac = PLAYER.RADIUS + 8;
    for (const set of map.site?.sets ?? []) {
      gt.arrivals.forEach((a, i) => {
        const under =
          set.rects.some((q) => (q.f & SOLID.MOVE) !== 0 && rectDist2(q, a.x, a.y) < ac * ac) ||
          set.circles.some((c) => (c.f & SOLID.MOVE) !== 0 && d2(c.x, c.y, a.x, a.y) < (c.r + ac) * (c.r + ac));
        if (under) errors.push(`gate ${gt.slot} arrival ${i} under the ${set.kind} set`);
      });
    }
    const vis = arrivalVisibility(idx, gt.arrivals);
    const worst = Math.max(0, ...vis);
    if (worst > A.MAX_VISIBLE) errors.push(`gate ${gt.slot}: an arrival point sees ${worst} others`);
  }
  // Extracts by tier.
  const want = EVAC.BY_TIER[tier];
  const kinds = map.extracts.map((e) => e.kind).join(",");
  if (want === "free" && kinds !== "always,early,early") errors.push(`T1 extracts ${kinds}`);
  if (want === "paid" && kinds !== "paid") errors.push(`T2 extracts ${kinds}`);
  if (want === "none" && map.extracts.length > 0) errors.push(`T${tier} has extracts`);
  if (map.extracts.length > EVAC.MAX_PER_TILE) errors.push(`${map.extracts.length} extracts`);
  for (const e of map.extracts) {
    if (!reachedNear(g, reached, e.x, e.y, 48)) errors.push(`extract ${e.id} unreachable`);
    if (e.id !== "E0") {
      const clear = e.kind === "paid" ? EVAC.PAID.GATE_CLEAR_PX : GATE.CLEAR.EVACS;
      for (const gt of map.gates) if (d2(gt.x, gt.y, e.x, e.y) < clear * clear) errors.push(`extract ${e.id} within ${clear} of gate ${gt.slot}`);
    }
    // E1 / E2 and the paid exit close EVAC.EARLY_CLOSE_MS before the wipe; E0 never closes.
    const closes = e.kind === "always" ? undefined : TILE.CYCLE_MS - EVAC.EARLY_CLOSE_MS;
    if (e.closesAtMs !== closes) errors.push(`extract ${e.id} closes at ${e.closesAtMs ?? "never"} (want ${closes ?? "never"})`);
    if (e.kind === "paid" && map.site && rectDist2(map.site.rect, e.x, e.y) < EVAC.PAID.SITE_CLEAR_PX * EVAC.PAID.SITE_CLEAR_PX) errors.push("paid exit too near the yard");
    if (e.kind === "paid" && hexDepth(e.x, e.y) < EVAC.PAID.EDGE_DEPTH_PX) errors.push("paid exit too near the edge");
  }
  // Inside the hexagon, deep enough.
  const deep = (what: string, x: number, y: number) => {
    if (!(hexDepth(x, y) >= depthMin)) errors.push(`${what} at ${x},${y} within ${depthMin} px of the hex edge`);
  };
  map.containers.forEach((c, i) => {
    deep(`container ${i}`, c.x, c.y);
    if (!reachedNear(g, reached, c.x, c.y, 80)) errors.push(`container ${i} unreachable`);
  });
  map.lootSpots.forEach((l, i) => {
    deep(`loot ${i}`, l.x, l.y);
    if (reached[walkCellOf(g, l.x, l.y)] !== 1) errors.push(`loot ${i} unreachable`);
  });
  for (const p of map.npcPosts ?? []) {
    deep(`post ${p.id}`, p.x, p.y);
    for (const q of p.patrol) deep(`post ${p.id} patrol`, q.x, q.y);
    if (reached[walkCellOf(g, p.x, p.y)] !== 1) errors.push(`post ${p.id} unreachable`);
  }
  for (const b of map.bosses) {
    deep(`boss ${b.kind}`, b.x, b.y);
    for (const q of b.guards) deep(`boss ${b.kind} guard`, q.x, q.y);
    if (!reachedNear(g, reached, b.x, b.y, 96)) errors.push(`boss ${b.kind} unreachable`);
  }
  // Spawns.
  const e0 = map.extracts.find((e) => e.id === "E0");
  const porter = tier === 1 ? mapPorterRoads(map) : [];
  if (map.site) {
    const f = map.site.field;
    for (const sp of map.spawns) if (rectDist2(f, sp.x, sp.y) < GEN.SITE_SPAWN_CLEAR_PX * GEN.SITE_SPAWN_CLEAR_PX) errors.push(`spawn ${sp.x},${sp.y} within ${GEN.SITE_SPAWN_CLEAR_PX} of the yard field`);
  }
  if (tier === 1) {
    if (map.spawns.length < EVAC.T1_SPAWNS_MIN) errors.push(`${map.spawns.length} spawns (min ${EVAC.T1_SPAWNS_MIN})`);
    for (const s of map.spawns) {
      const d = hexDepth(s.x, s.y);
      if (d < EVAC.T1_SPAWN.BAND_MIN_PX || d > EVAC.T1_SPAWN.BAND_MAX_PX) errors.push(`spawn ${s.x},${s.y} outside the band (${d.toFixed(0)} px)`);
      if (reached[walkCellOf(g, s.x, s.y)] !== 1) errors.push(`spawn ${s.x},${s.y} unreachable`);
      for (const gt of map.gates) if (d2(gt.x, gt.y, s.x, s.y) < GATE.CLEAR.SPAWNS * GATE.CLEAR.SPAWNS) errors.push(`spawn ${s.x},${s.y} near gate ${gt.slot}`);
      const S = EVAC.T1_SPAWN;
      if (e0 && d2(e0.x, e0.y, s.x, s.y) < S.E0_CLEAR_PX * S.E0_CLEAR_PX) errors.push(`spawn ${s.x},${s.y} within ${S.E0_CLEAR_PX} of E0`);
      if (porter.some((p) => distSqPointPolyline(s.x, s.y, p) < S.PORTER_ROAD_CLEAR_PX * S.PORTER_ROAD_CLEAR_PX)) errors.push(`spawn ${s.x},${s.y} within ${S.PORTER_ROAD_CLEAR_PX} of a porter road`);
    }
    const sep2 = EVAC.T1_SPAWN.MIN_SEP_PX * EVAC.T1_SPAWN.MIN_SEP_PX;
    map.spawns.forEach((a, i) => {
      for (let j = i + 1; j < map.spawns.length; j++) {
        const b = map.spawns[j]!;
        if (d2(a.x, a.y, b.x, b.y) < sep2) errors.push(`spawns ${a.x},${a.y} and ${b.x},${b.y} closer than ${EVAC.T1_SPAWN.MIN_SEP_PX}`);
      }
    });
  } else if (map.spawns.length > 0) errors.push(`T${tier} has ${map.spawns.length} spawns`);
  // MOVE solids: wholly inside, off corridors (the border frame is outside by design) — but the corridor's
  // own covers, MOVE|VAULT|SHOT (GATE_COVER_FLAGS), each in the map exactly as its gate lists it.
  const gateCover = (x: number, y: number, size: { w: number; h: number } | { r: number }, f: number): boolean =>
    f === GATE_COVER_FLAGS &&
    map.gates!.some((gt) => gt.covers.some((cv) => cv.x === x && cv.y === y && ("r" in cv ? "r" in size && cv.r === size.r : "w" in size && cv.w === size.w && cv.h === size.h)));
  for (const gt of map.gates) {
    gt.covers.forEach((cv, i) => {
      const there = "r" in cv
        ? map.circles.some((c) => c.x === cv.x && c.y === cv.y && c.r === cv.r && c.f === GATE_COVER_FLAGS)
        : map.rects.some((r) => r.x === cv.x && r.y === cv.y && r.w === cv.w && r.h === cv.h && r.f === GATE_COVER_FLAGS);
      if (!there) errors.push(`gate ${gt.slot} cover ${i} is not in the map with MOVE|VAULT|SHOT`);
    });
  }
  const solids = (rects: MapData["rects"], circles: MapData["circles"], what: string) => {
    rects.forEach((r, i) => {
      if (r.k === "border" || (r.f & SOLID.MOVE) === 0) return;
      const x1 = r.x + r.w, y1 = r.y + r.h;
      if (Math.min(hexDepth(r.x, r.y), hexDepth(x1, r.y), hexDepth(r.x, y1), hexDepth(x1, y1)) < 0) errors.push(`${what} rect ${i} (${r.k}) crosses the hex edge`);
      if (what === "map" && gateCover(r.x, r.y, r, r.f)) return;
      for (const s of gateSlots) if (rectHitsCorridor(s, r)) errors.push(`${what} rect ${i} (${r.k}) in the corridor of gate ${s}`);
    });
    circles.forEach((c, i) => {
      if ((c.f & SOLID.MOVE) === 0) return;
      if (hexDepth(c.x, c.y) < c.r) errors.push(`${what} circle ${i} (${c.k}) crosses the hex edge`);
      if (what === "map" && gateCover(c.x, c.y, c, c.f)) return;
      for (const s of gateSlots) if (circleHitsCorridor(s, c.x, c.y, c.r)) errors.push(`${what} circle ${i} (${c.k}) in the corridor of gate ${s}`);
    });
  };
  solids(map.rects, map.circles, "map");
  for (const set of map.site?.sets ?? []) solids(set.rects, set.circles, `set ${set.kind}`);
  // Counts (TILE_SPOTS).
  const spec = TILE_SPOTS.TIERS[tier];
  const tol = TILE_SPOTS.TOLERANCE;
  const within = (have: number, target: number) => have >= Math.ceil(target * (1 - tol) - 1e-9) && have <= Math.floor(target * (1 + tol) + 1e-9);
  for (let t = 0; t <= 4; t++) {
    const have = map.containers.filter((c) => c.tier === t).length;
    if (!within(have, spec.containers[t]!)) errors.push(`containers t${t}: ${have} (want ${spec.containers[t]})`);
  }
  if (!within(map.containers.length, spec.total)) errors.push(`containers: ${map.containers.length} (want ${spec.total})`);
  if (!within(map.lootSpots.length, spec.lootSpots)) errors.push(`loot spots: ${map.lootSpots.length} (want ${spec.lootSpots})`);
  const safes = map.containers.filter((c) => c.kind === "safe").length;
  if (!within(safes, spec.safes)) errors.push(`safes: ${safes} (want ${spec.safes})`);
  // No containers and no loose loot in the yard (its field: the generator keeps them out of it).
  if (map.site) {
    const f = map.site.field;
    const inField = (x: number, y: number) => x > f.x && x < f.x + f.w && y > f.y && y < f.y + f.h;
    const nc = map.containers.filter((c) => inField(c.x, c.y)).length, nl = map.lootSpots.filter((l) => inField(l.x, l.y)).length;
    if (nc > 0) errors.push(`${nc} containers in the yard field`);
    if (nl > 0) errors.push(`${nl} loot spots in the yard field`);
  }
  // GATE.CLEAR.
  const C = GATE.CLEAR;
  const arrivals = map.gates.flatMap((x) => x.arrivals);
  for (const gt of map.gates) {
    const near = (x: number, y: number, r: number) => d2(gt.x, gt.y, x, y) < r * r;
    if (map.containers.some((c) => near(c.x, c.y, C.LOOT))) errors.push(`a container within ${C.LOOT} of gate ${gt.slot}`);
    if (map.lootSpots.some((c) => near(c.x, c.y, C.LOOT))) errors.push(`a loot spot within ${C.LOOT} of gate ${gt.slot}`);
    if (map.zones.some((z) => rectDist2(z.rect, gt.x, gt.y) < C.ZONES * C.ZONES)) errors.push(`a zone within ${C.ZONES} of gate ${gt.slot}`);
    if ((map.npcPosts ?? []).some((p) => near(p.x, p.y, C.POSTS))) errors.push(`an NPC post within ${C.POSTS} of gate ${gt.slot}`);
    if (map.site && rectDist2(map.site.rect, gt.x, gt.y) < C.SITE * C.SITE) errors.push(`the yard within ${C.SITE} of gate ${gt.slot}`);
  }
  for (const p of map.npcPosts ?? []) if (arrivals.some((a) => d2(a.x, a.y, p.x, p.y) < C.POSTS * C.POSTS)) errors.push(`NPC post ${p.id} within ${C.POSTS} of an arrival point`);
  // Zones.
  if (opts.expectZones !== undefined && map.zones.length !== opts.expectZones) errors.push(`${map.zones.length} zones (recipe ${opts.expectZones})`);
  const gap = Math.round(GEN.ZONE_GAP_BLOCKS * TILE.BLOCK);
  map.zones.forEach((a, i) => {
    for (let j = i + 1; j < map.zones.length; j++) if (overlaps(a.rect, map.zones[j]!.rect, gap)) errors.push(`zones ${a.id} and ${map.zones[j]!.id} closer than ${gap}`);
  });
  const edgeMargin = GEN.ZONE_EDGE_MARGIN_BLOCKS * TILE.BLOCK, siteMargin = Math.round(GEN.ZONE_SITE_MARGIN_BLOCKS * TILE.BLOCK);
  for (const z of map.zones) {
    const { x, y, w, h } = z.rect;
    if (Math.min(hexDepth(x, y), hexDepth(x + w, y), hexDepth(x, y + h), hexDepth(x + w, y + h)) < edgeMargin) errors.push(`zone ${z.id} within ${edgeMargin} of the hex edge`);
    if (map.site && overlaps(z.rect, map.site.field, siteMargin)) errors.push(`zone ${z.id} within ${siteMargin} of the yard field`);
    for (const s of gateSlots) if (rectHitsCorridor(s, z.rect)) errors.push(`zone ${z.id} in the corridor of gate ${s}`);
    for (const e of map.extracts) {
      const c = e.r + GEN.ZONE_EXTRACT_CLEAR_PX;
      if (rectDist2(z.rect, e.x, e.y) < c * c) errors.push(`zone ${z.id} within ${GEN.ZONE_EXTRACT_CLEAR_PX} px of extract ${e.id}`);
    }
  }
  if (tier >= 2) {
    const boss = GEN.RECIPES[tier].boss as BossKind;
    if (!map.bosses.some((b) => b.kind === boss)) errors.push(`no ${boss} point`);
    if (!map.site) errors.push("no yard");
  }
  // Locked rooms.
  const locks = lockedRooms(map).length;
  if (locks !== GEN.LOCKED_ROOMS[tier]) errors.push(`${locks} locked rooms (want ${GEN.LOCKED_ROOMS[tier]})`);
  // Roads, the river, the garrison.
  validateRoads(map, errors);
  validateRiver(map, errors);
  const garrison = tileGarrison(map.npcPosts ?? []);
  const wantGarrison = NPC_TILE.TIERS[tier].garrison;
  if (Math.abs(garrison - wantGarrison) > wantGarrison * NPC_TILE.GARRISON_TOL) errors.push(`garrison ${garrison.toFixed(1)} (NPC_TILE ${wantGarrison} ± ${NPC_TILE.GARRISON_TOL * 100} %)`);
  const sitePosts = (map.npcPosts ?? []).filter((p) => p.kind === "site").length;
  const wantSite = tier >= 2 ? GEN.SITE_POSTS[tier as 2 | 3 | 4] : 0;
  if (sitePosts !== wantSite) errors.push(`${sitePosts} yard posts (GEN.SITE_POSTS ${wantSite})`);
  validatePosts(map, tier, garrison, errors);
  // The yard.
  if (map.site) validateSite(map, g, reached, errors, opts.skipSets === true);
  return { errors };
}

/**
 * The first reached cell of a walk flood whose centre lies outside the hexagon, as validateTile's error,
 * else null. HEX_BOUND blocks those cells, so on a real tile it is always null; the test feeds it a
 * flood that leaks.
 */
export function rimFloodError(g: WalkGrid, reached: Uint8Array): string | null {
  for (let i = 0; i < reached.length; i++) {
    if (!reached[i]) continue;
    const x = (i % g.cols) * g.cell + g.cell / 2, y = Math.floor(i / g.cols) * g.cell + g.cell / 2;
    if (hexDepth(x, y) < 0) return `flood reaches the rim at ${x},${y}`;
  }
  return null;
}

/** The porter roads of a T1 map (EVAC.T1_SPAWN.PORTER_ROAD_CLEAR_PX): the home road and the roads from gates toward ring-2 tiles. */
function mapPorterRoads(map: MapData): number[][] {
  const layout = hexLayout(map.tile!.layoutId);
  const out: number[][] = [];
  for (const e of map.edges ?? []) {
    const porter = e.kind === "home" || (e.kind === "gate" && e.to !== null && (layoutTile(layout, e.to)?.ring ?? 0) === 2);
    if (!porter) continue;
    const g = hexGateCentre(e.slot as EdgeSlot);
    for (const r of map.roads) if (r.pts[0] === g.x && r.pts[1] === g.y) out.push(r.pts);
  }
  return out;
}

/**
 * Roads (HW §6.2 step 5): a road from every gate and home edge (its first point the gate centre) to
 * the hub — the yard's centre on T2–T4, the hex centre on T1; asphalt GEN.ROAD_ASPHALT_PX / dirt
 * GEN.ROAD_DIRT_PX wide; of those roads only the home road and the convoy pair (the ends of the
 * convoy path) asphalt; on T2–T4 at least GEN.SITE_MIN_ROADS roads from different gates enter the yard.
 */
function validateRoads(map: MapData, errors: string[]): void {
  const site = map.site;
  const hub = site ? { x: site.rect.x + site.rect.w / 2, y: site.rect.y + site.rect.h / 2 } : { x: TILE.HEX.CX, y: TILE.HEX.CY };
  for (const r of map.roads) {
    const want = r.kind === "asphalt" ? GEN.ROAD_ASPHALT_PX : r.kind === "dirt" ? GEN.ROAD_DIRT_PX : r.width;
    if (r.width !== want) errors.push(`a ${r.kind} road ${r.width} px wide (want ${want})`);
  }
  const cp = site?.convoyPath ?? [];
  const convoyEnds = cp.length >= 4 ? [[cp[0]!, cp[1]!], [cp[cp.length - 2]!, cp[cp.length - 1]!]] : [];
  let intoYard = 0;
  for (const e of map.edges ?? []) {
    if (e.kind === "rim") continue;
    const g = hexGateCentre(e.slot as EdgeSlot);
    const road = map.roads.find((r) => r.pts[0] === g.x && r.pts[1] === g.y);
    if (!road) {
      errors.push(`no road from the ${e.kind} edge ${e.slot}`);
      continue;
    }
    const n = road.pts.length;
    if (road.pts[n - 2] !== hub.x || road.pts[n - 1] !== hub.y) errors.push(`the road from edge ${e.slot} does not reach the hub`);
    const asphalt = e.kind === "home" || convoyEnds.some(([x, y]) => x === g.x && y === g.y);
    if ((road.kind === "asphalt") !== asphalt) errors.push(`the road from edge ${e.slot} is ${road.kind} (want ${asphalt ? "asphalt" : "dirt"})`);
    if (site && e.kind === "gate" && polylineEntersRect(road.pts, site.rect)) intoYard++;
  }
  if (site && intoYard < GEN.SITE_MIN_ROADS) errors.push(`${intoYard} gate roads into the yard (GEN.SITE_MIN_ROADS ${GEN.SITE_MIN_ROADS})`);
}

/**
 * How far from a road's centre line a road camp may stand: placeRoadCamps puts it road width / 2 + 160 px
 * out (map/spots.ts); 8 px slack for whole-pixel camp points and the road samples between vertices.
 */
const ROAD_CAMP_BESIDE_PX = 160 + 8;

/**
 * NPC posts beyond the garrison count (HW §6.5): exactly GEN.ROAD_CAMPS road camps beside a road
 * (≤ road width / 2 + ROAD_CAMP_BESIDE_PX), ≥ GEN.ROAD_CAMP_RELAXED.ZONE_CLEAR_PX from zones and NPC.POST_MIN_SEP_PX apart; every
 * post ≥ NPC.SPAWN_CLEAR_PX from spawns (building posts: POI_GARRISON.SPAWN_CLEAR_PX) and
 * NPC.EXTRACT_CLEAR_PX from extracts; every post with its class (`cls`) and the classes' expected
 * NPCs within NPC_TILE.MIX_TOL of the garrison of their NPC_TILE mix share, none outside the mix.
 */
function validatePosts(map: MapData, tier: TileTier, garrison: number, errors: string[]): void {
  const posts = map.npcPosts ?? [];
  const camps = posts.filter((p) => p.kind === "road");
  if (camps.length !== GEN.ROAD_CAMPS) errors.push(`${camps.length} road camps (GEN.ROAD_CAMPS ${GEN.ROAD_CAMPS})`);
  const RC = GEN.ROAD_CAMP_RELAXED;
  camps.forEach((p, i) => {
    const beside = map.roads.some((r) => r.kind !== "rail" && distSqPointPolyline(p.x, p.y, r.pts) <= (r.width / 2 + ROAD_CAMP_BESIDE_PX) * (r.width / 2 + ROAD_CAMP_BESIDE_PX));
    if (!beside) errors.push(`road camp ${p.id} is not beside a road`);
    for (const z of map.zones) if (rectDist2(z.rect, p.x, p.y) < RC.ZONE_CLEAR_PX * RC.ZONE_CLEAR_PX) errors.push(`road camp ${p.id} within ${RC.ZONE_CLEAR_PX} of zone ${z.id}`);
    const sep = NPC.POST_MIN_SEP_PX;
    for (let j = i + 1; j < camps.length; j++) if (d2(p.x, p.y, camps[j]!.x, camps[j]!.y) < sep * sep) errors.push(`road camps ${p.id} and ${camps[j]!.id} closer than ${sep}`);
  });
  for (const p of posts) {
    const sc = p.kind === "bld" ? POI_GARRISON.SPAWN_CLEAR_PX : NPC.SPAWN_CLEAR_PX;
    if (map.spawns.some((s) => d2(s.x, s.y, p.x, p.y) < sc * sc)) errors.push(`NPC post ${p.id} (${p.kind}) within ${sc} of a spawn`);
    if (map.extracts.some((e) => d2(e.x, e.y, p.x, p.y) < NPC.EXTRACT_CLEAR_PX * NPC.EXTRACT_CLEAR_PX)) errors.push(`NPC post ${p.id} (${p.kind}) within ${NPC.EXTRACT_CLEAR_PX} of an extract`);
  }
  // The class mix.
  if (posts.some((p) => p.cls === undefined)) errors.push("an NPC post without its class");
  const mix = NPC_TILE.TIERS[tier].mix as Readonly<Partial<Record<NpcClass, number>>>;
  const have = tileNpcMix(posts);
  const tol = NPC_TILE.MIX_TOL * garrison;
  for (const c of NPC_CLASSES) {
    const want = ((mix[c] ?? 0) * garrison) / 100;
    if (Math.abs(have[c] - want) > tol + 1e-9) errors.push(`${have[c].toFixed(1)} ${c} NPCs (NPC_TILE mix ${mix[c] ?? 0} % of ${garrison.toFixed(1)} ± ${NPC_TILE.MIX_TOL * 100} %)`);
  }
}

/**
 * Ground of the yard rect (GEN.SITE_BASE.GROUND): every terrain cell in it GRAVEL or CONCRETE, except
 * the roads to the yard's hub — ROAD_GROUND (DIRT / ASPHALT) within the road's half width (+ one cell)
 * of its centre line.
 */
function validateYardGround(map: MapData, errors: string[]): void {
  const r = map.site!.rect;
  const B = GEN.SITE_BASE;
  const ground = new Set<number>(B.GROUND.map((k) => TERRAIN[k]));
  const road = new Set<number>(B.ROAD_GROUND.map((k) => TERRAIN[k]));
  const cell = map.terrainCell;
  const roads = map.roads.filter((q) => q.kind !== "rail");
  let bad = 0, offRoad = 0;
  for (let row = Math.floor(r.y / cell); row * cell < r.y + r.h; row++) {
    for (let col = Math.floor(r.x / cell); col * cell < r.x + r.w; col++) {
      const x = col * cell + cell / 2, y = row * cell + cell / 2;
      if (x < r.x || x > r.x + r.w || y < r.y || y > r.y + r.h) continue;
      const byte = map.terrain[row * map.terrainCols + col]!;
      const kind = byte & TERRAIN_KIND_MASK;
      if ((byte & TERRAIN_INDOOR) !== 0 || (!ground.has(kind) && !road.has(kind))) bad++;
      else if (road.has(kind) && !roads.some((q) => distSqPointPolyline(x, y, q.pts) <= (q.width / 2 + cell) * (q.width / 2 + cell))) offRoad++;
    }
  }
  if (bad > 0) errors.push(`${bad} yard cells not ${B.GROUND.join(" / ")} or a road`);
  if (offRoad > 0) errors.push(`${offRoad} yard cells of road ground off the roads`);
}

/** Does a flat polyline have a vertex inside the rect (the gate roads end at the hub)? */
function polylineEntersRect(pts: readonly number[], r: Rect): boolean {
  for (let i = 0; i + 1 < pts.length; i += 2) if (pts[i]! > r.x && pts[i]! < r.x + r.w && pts[i + 1]! > r.y && pts[i + 1]! < r.y + r.h) return true;
  return false;
}

/**
 * The river (HW §6.2 step 6): its two mouths on the hex edge — on a `rim` edge, or on a gate / home
 * edge farther than GEN.RIVER_CLEAR_PX from its middle, never through a gate —, its course deeper than
 * GEN.RIVER_INNER_DEPTH_PX / 2 between them; every 64 px of it ≥ GEN.RIVER_CLEAR_PX from gate centres and the
 * yard, its banks off the corridors, GEN.RIVER_ZONE_CLEAR_PX from zones, GEN.RIVER_EXTRACT_CLEAR_PX from extracts;
 * at least GEN.RIVER_MIN_CROSSINGS crossings (bridges — roads over it — and fords, SHALLOW patches).
 */
function validateRiver(map: MapData, errors: string[]): void {
  const p = map.river;
  if (p.length === 0) return;
  if (p.length < 6) {
    errors.push("river with fewer than three points");
    return;
  }
  for (const [x, y] of [[p[0]!, p[1]!], [p[p.length - 2]!, p[p.length - 1]!]] as const) {
    if (Math.abs(hexDepth(x, y)) > 2) {
      errors.push(`river mouth ${x},${y} not on the hex edge`);
      continue;
    }
    const slot = hexNearestEdge(x, y);
    const kind = map.edges!.find((e) => e.slot === slot)?.kind;
    if (kind !== "rim" && Math.abs(xyToEdge(slot, x, y).u) < GEN.RIVER_CLEAR_PX) errors.push(`river mouth ${x},${y} through the middle of ${kind} edge ${slot}`);
  }
  const gc2 = GEN.RIVER_CLEAR_PX * GEN.RIVER_CLEAR_PX;
  let bad = "";
  for (let i = 0; i + 3 < p.length && !bad; i += 2) {
    const ax = p[i]!, ay = p[i + 1]!, bx = p[i + 2]!, by = p[i + 3]!;
    const n = Math.max(1, Math.ceil(Math.max(Math.abs(bx - ax), Math.abs(by - ay)) / 64));
    for (let s = 0; s <= n && !bad; s++) {
      const x = ax + ((bx - ax) * s) / n, y = ay + ((by - ay) * s) / n;
      const inner = i > 0 && i + 4 < p.length;
      if (inner && hexDepth(x, y) < GEN.RIVER_INNER_DEPTH_PX / 2) bad = `runs along the hex edge at ${Math.round(x)},${Math.round(y)}`;
      for (const gt of map.gates ?? []) {
        if (d2(gt.x, gt.y, x, y) < gc2) bad = `within ${GEN.RIVER_CLEAR_PX} of gate ${gt.slot}`;
        else if (circleHitsCorridor(gt.slot as EdgeSlot, x, y, RIVER_HALF_WIDTH + RIVER_BANK)) bad = `banks in the corridor of gate ${gt.slot}`;
      }
      if (map.site && rectDist2(map.site.rect, x, y) < gc2) bad = `within ${GEN.RIVER_CLEAR_PX} of the yard`;
      for (const z of map.zones) if (rectDist2(z.rect, x, y) < GEN.RIVER_ZONE_CLEAR_PX * GEN.RIVER_ZONE_CLEAR_PX) bad = `within ${GEN.RIVER_ZONE_CLEAR_PX} of zone ${z.id}`;
      for (const e of map.extracts) if (d2(e.x, e.y, x, y) < GEN.RIVER_EXTRACT_CLEAR_PX * GEN.RIVER_EXTRACT_CLEAR_PX) bad = `within ${GEN.RIVER_EXTRACT_CLEAR_PX} of extract ${e.id}`;
    }
  }
  if (bad) errors.push(`river ${bad}`);
  const crossings = riverCrossings(map);
  if (crossings.bridges + crossings.fords < GEN.RIVER_MIN_CROSSINGS) errors.push(`river crossed ${crossings.bridges} + ${crossings.fords} times (GEN.RIVER_MIN_CROSSINGS ${GEN.RIVER_MIN_CROSSINGS})`);
}

/** Crossings of a map's river: roads over it (not the rail) and fords (4-connected SHALLOW patches of the ground). */
export function riverCrossings(map: MapData): { bridges: number; fords: number } {
  if (map.river.length === 0) return { bridges: 0, fords: 0 };
  let bridges = 0;
  for (const r of map.roads) if (r.kind !== "rail") bridges += polylineCrossings(r.pts, map.river).length;
  const cols = map.terrainCols, rows = map.terrainRows;
  const seen = new Uint8Array(cols * rows);
  const stack: number[] = [];
  let fords = 0;
  const shallow = (i: number) => (map.terrain[i]! & TERRAIN_KIND_MASK) === TERRAIN.SHALLOW;
  for (let i0 = 0; i0 < seen.length; i0++) {
    if (seen[i0] || !shallow(i0)) continue;
    fords++;
    seen[i0] = 1;
    stack.push(i0);
    while (stack.length > 0) {
      const i = stack.pop()!;
      const c = i % cols, r = (i - c) / cols;
      for (const j of [c > 0 ? i - 1 : -1, c < cols - 1 ? i + 1 : -1, r > 0 ? i - cols : -1, r < rows - 1 ? i + cols : -1]) {
        if (j < 0 || seen[j] || !shallow(j)) continue;
        seen[j] = 1;
        stack.push(j);
      }
    }
  }
  return { bridges, fords };
}

/** Gaps ≥ GEN.SITE_BASE.PASS_MIN_PX in the yard fence (panels on the four lines 32 px inside the rect). */
function fencePasses(r: Rect, fence: readonly Rect[]): number {
  const x0 = r.x + 32, y0 = r.y + 32, x1 = r.x + r.w - 32, y1 = r.y + r.h - 32;
  const lines: Array<{ horiz: boolean; at: number; from: number; to: number }> = [
    { horiz: true, at: y0, from: x0, to: x1 },
    { horiz: true, at: y1, from: x0, to: x1 },
    { horiz: false, at: x0, from: y0 + 40, to: y1 - 40 },
    { horiz: false, at: x1, from: y0 + 40, to: y1 - 40 },
  ];
  let passes = 0;
  for (const l of lines) {
    const spans = fence
      .filter((q) => (l.horiz ? q.h === 16 && q.y + 8 === l.at : q.w === 16 && q.x + 8 === l.at))
      .map((q) => (l.horiz ? [q.x, q.x + q.w] : [q.y, q.y + q.h]) as [number, number])
      .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let cur = l.from;
    for (const [a, b] of spans) {
      if (a - cur >= GEN.SITE_BASE.PASS_MIN_PX) passes++;
      cur = Math.max(cur, b);
    }
    if (l.to - cur >= GEN.SITE_BASE.PASS_MIN_PX) passes++;
  }
  return passes;
}

/** The yard: field depth, the base (covers, fence passes), the idle covers, anchors, islands and their corridors, convoy path, and the per-set floods. */
function validateSite(map: MapData, g: WalkGrid, reached: Uint8Array, errors: string[], skipFloods: boolean): void {
  const site = map.site!;
  const f = site.field;
  for (const [x, y] of [[f.x, f.y], [f.x + f.w, f.y], [f.x, f.y + f.h], [f.x + f.w, f.y + f.h]] as const) {
    if (hexDepth(x, y) < GEN.SITE_EDGE_DEPTH_PX) errors.push("yard field too near the hex edge");
  }
  validateYardGround(map, errors);
  if (site.sets.length !== SITE_KINDS.length || site.sets.some((s, i) => s.kind !== SITE_KINDS[i])) errors.push("yard sets out of SITE_KINDS order");
  // The base (GEN.SITE_BASE): covers, fence passes; the solids the sets keep their corridors from.
  const B = GEN.SITE_BASE;
  const r = site.rect;
  const inYard = (q: Rect) => q.x >= r.x && q.y >= r.y && q.x + q.w <= r.x + r.w && q.y + q.h <= r.y + r.h;
  const coverFlags = B.COVER_FLAGS.reduce((f, k) => f | SOLID[k], 0);
  const covers = map.rects.filter((q) => q.k === "sandbags" && inYard(q));
  if (covers.length !== B.COVERS) errors.push(`${covers.length} yard base covers (GEN.SITE_BASE.COVERS ${B.COVERS})`);
  if (covers.some((q) => (q.f & coverFlags) !== coverFlags)) errors.push("a yard base cover does not block MOVE|SHOT");
  const fence = map.rects.filter((q) => q.k === "fence" && inYard(q));
  const passes = fencePasses(r, fence);
  if (passes < B.FENCE_PASSES) errors.push(`${passes} fence passes ≥ ${B.PASS_MIN_PX} px (GEN.SITE_BASE.FENCE_PASSES ${B.FENCE_PASSES})`);
  const base: Rect[] = [...fence, ...covers];
  const idle = site.sets[0];
  if (idle) {
    const n = idle.rects.length + idle.circles.length;
    if (n < GEN.SITE_IDLE_COVERS[0] || n > GEN.SITE_IDLE_COVERS[1]) errors.push(`idle set: ${n} covers (GEN.SITE_IDLE_COVERS ${GEN.SITE_IDLE_COVERS.join("–")})`);
  }
  for (const set of site.sets) {
    const boxes: Rect[] = [...set.rects, ...set.circles.map((c) => ({ x: c.x - c.r, y: c.y - c.r, w: 2 * c.r, h: 2 * c.r }))];
    const C = GEN.SITE_CORRIDOR_MIN_PX;
    let close = 0;
    boxes.forEach((a, i) => {
      for (let j = i + 1; j < boxes.length; j++) if (overlaps(a, boxes[j]!, C)) close++;
      for (const b of base) if (overlaps(a, b, C)) close++;
    });
    if (close > 0) errors.push(`set ${set.kind}: ${close} islands closer than ${C} px`);
  }
  const start = floodStart(map)!;
  site.sets.forEach((set) => {
    for (const [ak, n] of SITE_REQUIRED_ANCHORS[set.kind]) {
      const have = set.anchors.filter((a) => a.k === ak).length;
      if (have < n) errors.push(`set ${set.kind}: ${have} ${ak} anchors (want ${n})`);
    }
    for (const a of set.anchors) if (!(hexDepth(a.x, a.y) >= GEN.VALIDATE_EDGE_DEPTH_PX)) errors.push(`set ${set.kind} anchor ${a.k} near the hex edge`);
    for (const r of set.rects) if (Math.min(r.w, r.h) > GEN.SITE_ISLAND_MAX_PX) errors.push(`set ${set.kind}: an island ${r.w}×${r.h}`);
    for (const c of set.circles) if (2 * c.r > GEN.SITE_ISLAND_MAX_PX) errors.push(`set ${set.kind}: an island r ${c.r}`);
    if (skipFloods) {
      for (const a of set.anchors) if (!reachedNear(g, reached, a.x, a.y, 80)) errors.push(`set ${set.kind}: anchor ${a.k} unreachable`);
      return;
    }
    const blocked = g.blocked.slice();
    stampSolids(blocked, { c0: 0, r0: 0, cols: g.cols, rows: g.rows }, g.cell, PLAYER.RADIUS + 4, set.rects, (i) => set.rects[i]!.f, set.circles, (i) => set.circles[i]!.f);
    const gk: WalkGrid = { cell: g.cell, cols: g.cols, rows: g.rows, blocked };
    const rk = floodWalk(gk, start.x, start.y);
    for (const a of set.anchors) if (!reachedNear(gk, rk, a.x, a.y, 80)) errors.push(`set ${set.kind}: anchor ${a.k} at ${a.x},${a.y} unreachable`);
    // Regions keep their connectivity: a cell the base flood reached is reached with the set on (unless
    // the set covers it) — over the whole tile, not only the field: the convoy's wrecks stand along its
    // path from gate to gate.
    let cut = 0;
    for (let i = 0; i < reached.length; i++) if (reached[i] && !blocked[i] && !rk[i]) cut++;
    if (cut > 0) errors.push(`set ${set.kind} cuts off ${cut} reached cells`);
  });
  // The convoy path: every ~256 px of it reached (its ends sit on the gate centres, at the edge).
  const p = site.convoyPath;
  for (let i = 0; i + 3 < p.length; i += 2) {
    const ax = p[i]!, ay = p[i + 1]!, bx = p[i + 2]!, by = p[i + 3]!;
    const n = Math.max(1, Math.ceil(Math.max(Math.abs(bx - ax), Math.abs(by - ay)) / 256));
    for (let s = 0; s <= n; s++) {
      const x = ax + ((bx - ax) * s) / n, y = ay + ((by - ay) * s) / n;
      if (hexDepth(x, y) < GATE.R) continue;
      if (!reachedNear(g, reached, x, y, 128)) {
        errors.push(`convoy path unreachable at ${Math.round(x)},${Math.round(y)}`);
        return;
      }
    }
  }
}

// ---------------------------------------------------------------- world meta (HW §5.4, §6.9)

/** One tile of world-s1a.ts (WORLD_META_S1A): what the web knows without generating maps. */
export interface WorldTileMeta {
  key: string;
  mapId: string;
  name: string;
  tier: TileTier;
  biome: string;
  hash: string;
  zones: Array<{ id: string; name: string; kind: string; tier: number; rect: [number, number, number, number] }>;
  gates: Array<{ slot: number; to: string; x: number; y: number }>;
  site: [number, number, number, number] | null;
  bosses: Array<{ kind: string; x: number; y: number }>;
  evacs: Array<{ id: string; name: string; kind: string; x: number; y: number; r: number }>;
}

export interface WorldMeta {
  layoutId: string;
  genVersion: number;
  /** FNV-1a over every "key:hash" in layout order: the host sends it at boot, W compares (layout_mismatch). */
  worldDigest: string;
  tiles: WorldTileMeta[];
}

/** Meta of one generated tile map. */
export function tileMeta(map: MapData): WorldTileMeta {
  const t = map.tile!;
  return {
    key: t.key, mapId: map.id, name: t.name, tier: t.tier, biome: t.biome, hash: mapHash(map),
    zones: map.zones.map((z) => ({ id: z.id, name: z.name, kind: z.kind, tier: z.tier, rect: [z.rect.x, z.rect.y, z.rect.w, z.rect.h] })),
    gates: (map.gates ?? []).map((gt) => ({ slot: gt.slot, to: gt.to, x: gt.x, y: gt.y })),
    site: map.site ? [map.site.rect.x, map.site.rect.y, map.site.rect.w, map.site.rect.h] : null,
    bosses: map.bosses.map((b) => ({ kind: b.kind, x: b.x, y: b.y })),
    evacs: map.extracts.map((e) => ({ id: e.id, name: e.name, kind: e.kind, x: e.x, y: e.y, r: e.r })),
  };
}

/** The world meta of a layout (scripts/gen-world-meta.mjs writes it to world-<layout>.ts): every tile generated, its hash and statics, the digest. */
export function worldMeta(layoutId: string = TILE.LAYOUT_ID, gen: (def: TileDef) => MapData = (d) => generateTile(d).map): WorldMeta {
  const layout = hexLayout(layoutId);
  const tiles = layout.tiles.map((t) => tileMeta(gen(tileDef(layout, t.key))));
  let h = 0x811c9dc5;
  for (const t of tiles) h = fnv(`${t.key}:${t.hash};`, h);
  return { layoutId, genVersion: TILE_GEN_VERSION, worldDigest: h.toString(16).padStart(8, "0"), tiles };
}
