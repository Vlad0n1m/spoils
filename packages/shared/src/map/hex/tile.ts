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
 *   6. the river by biome (planRiver);
 *   7. paintTile, reserveTerrain;
 *   8. the T2 paid exit, the yard base and every building set, POI layouts by kind, hunter cabins
 *      (T1 / T2), T1 spawns, gate covers, props (road cars, arrival screens, the wild), spots, bosses;
 *   9. the walk flood: arrival points, unreachable spots out, density to TILE_SPOTS, ambient, NPC
 *      posts (zone camps, building posts, yard posts, road camps), validateTile, the lock layer.
 */
import { PLAYER, WORLD } from "../../constants.js";
import { SOLID, buildCollisionIndex, type Rect } from "../../geometry.js";
import { POI_GARRISON } from "../../npc.js";
import { RES_PLAN } from "../../resource-events.js";
import { TILE_SPOTS } from "../../tile-loot.js";
import { EVAC, GATE, GEN, SITE_KINDS, TILE, type EdgeSlot, type TileTier } from "../../world-rules.js";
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
  placeTileWildSpots,
  settleTileSpots,
} from "../spots.js";
import { BOSS_CHANCE } from "../steppe.js";
import {
  type BossKind,
  type MapCircle,
  type MapData,
  type MapId,
  type NpcPost,
  type TileGate,
  type WalkGrid,
} from "../types.js";
import { overlaps } from "../util.js";
import { BIOME_OPEN } from "./biomes.js";
import { arrivalVisibility, chooseArrivals, circleHitsCorridor, placeCovers, placeScreens, rectHitsCorridor } from "./gates.js";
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
  rectDist2,
  paintTile,
  type TileDef,
} from "./plan.js";
import { tileRecipe } from "./recipe.js";
import { SITE_REQUIRED_ANCHORS, buildSiteSets, buildYardBase, convoyPathOf, placeYard, reserveYard, siteField } from "./site.js";
import { edgeToXY, hexDepth, hexGateCentre } from "./shape.js";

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

/** NPC road camps per tile (squads of NPC_CAMPS.road size and chance). */
const ROAD_CAMPS = 2;
/** Arrival screens tried per gate band (rocks, log piles, crates). */
const SCREENS_PER_GATE = 26;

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

/**
 * Build a tile. `strict` (default) throws when validateTile reports errors; `strict: false` returns
 * the map with its report for inspection.
 */
export function generateTile(def: TileDef, opts: GenerateTileOpts = {}): { map: MapData; report: TileReport } {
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
  // 3. the yard (T2–T4).
  const yard = def.tier >= 2 ? placeYard(ctx.rng("site"), gates, GATE.CLEAR.SITE) : null;
  const field = yard ? siteField(yard) : null;
  // 4. zones.
  const plans = tileRecipe(def.tier, def.biome, TILE.BLOCK, ctx.rng("recipe"));
  const zones = placeZones(ctx, def, plans, ctx.rng("zones"), field);
  ctx.zones.push(...zones);
  // 5. roads, 6. river, 7. ground.
  const hub = yard ? { x: yard.x + yard.w / 2, y: yard.y + yard.h / 2 } : { x: TILE.HEX.CX, y: TILE.HEX.CY };
  const roads = planRoads(ctx, def, zones, hub, ctx.rng("roads"));
  const river = planRiver(ctx, def, zones, field, ctx.rng("river"));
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
  for (const s of gateSlots) placeScreens(ctx, screenRng, s, SCREENS_PER_GATE);
  wildProps(ctx, BIOME_OPEN[def.biome]);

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
  const avoid: Rect[] = field ? [field] : [];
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
      tg.arrivals = chooseArrivals(ctx, arrRng, tg.slot as EdgeSlot, idx, (x, y) => reached[walkCellOf(g, x, y)] === 1, avoid, screens, restart ? [] : tg.arrivals, restart ? 0 : undefined);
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
  placeNpcPosts(ctx, { ids: roads.campRoads, squads: ROAD_CAMPS });
  placeBuildingPosts(ctx);
  if (site) placeSitePosts(ctx, def.tier, site, postClear);
  settlePosts(ctx, g, reached);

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
 *   GEN.VALIDATE_EDGE_DEPTH_PX; spawns in the EVAC.T1_SPAWN band; no MOVE solid (sets included)
 *   crosses the hex edge or stands in a gate corridor;
 * - TILE_SPOTS counts within TILE_SPOTS.TOLERANCE; ≥ EVAC.T1_SPAWNS_MIN spawns on T1, none deeper;
 *   extracts by tier (EVAC.BY_TIER); GEN.LOCKED_ROOMS locked rooms; the recipe's zones, apart; the
 *   boss point on T2–T4;
 * - GATE.CLEAR from gate centres (loot, zones, posts — also from arrival points —, spawns, extracts,
 *   the yard); GATE.ARRIVALS count, separation and visibility;
 * - each building set: its required anchors, islands ≤ GEN.SITE_ISLAND_MAX_PX, and with the set on,
 *   every cell of the yard's field that the base flood reached and the set does not cover is still
 *   reached (the yard's regions do not split).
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
  for (let i = 0; i < reached.length; i++) {
    if (!reached[i]) continue;
    const x = (i % g.cols) * g.cell + g.cell / 2, y = Math.floor(i / g.cols) * g.cell + g.cell / 2;
    if (hexDepth(x, y) < 0) {
      errors.push(`flood reaches the rim at ${x},${y}`);
      break;
    }
  }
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
  if (tier === 1) {
    if (map.spawns.length < EVAC.T1_SPAWNS_MIN) errors.push(`${map.spawns.length} spawns (min ${EVAC.T1_SPAWNS_MIN})`);
    for (const s of map.spawns) {
      const d = hexDepth(s.x, s.y);
      if (d < EVAC.T1_SPAWN.BAND_MIN_PX || d > EVAC.T1_SPAWN.BAND_MAX_PX) errors.push(`spawn ${s.x},${s.y} outside the band (${d.toFixed(0)} px)`);
      if (reached[walkCellOf(g, s.x, s.y)] !== 1) errors.push(`spawn ${s.x},${s.y} unreachable`);
      for (const gt of map.gates) if (d2(gt.x, gt.y, s.x, s.y) < GATE.CLEAR.SPAWNS * GATE.CLEAR.SPAWNS) errors.push(`spawn ${s.x},${s.y} near gate ${gt.slot}`);
    }
  } else if (map.spawns.length > 0) errors.push(`T${tier} has ${map.spawns.length} spawns`);
  // MOVE solids: wholly inside, off corridors (the border frame is outside by design).
  const solids = (rects: MapData["rects"], circles: MapData["circles"], what: string) => {
    rects.forEach((r, i) => {
      if (r.k === "border" || (r.f & SOLID.MOVE) === 0) return;
      const x1 = r.x + r.w, y1 = r.y + r.h;
      if (Math.min(hexDepth(r.x, r.y), hexDepth(x1, r.y), hexDepth(r.x, y1), hexDepth(x1, y1)) < 0) errors.push(`${what} rect ${i} (${r.k}) crosses the hex edge`);
      for (const s of gateSlots) if (rectHitsCorridor(s, r)) errors.push(`${what} rect ${i} (${r.k}) in the corridor of gate ${s}`);
    });
    circles.forEach((c, i) => {
      if ((c.f & SOLID.MOVE) === 0) return;
      if (hexDepth(c.x, c.y) < c.r) errors.push(`${what} circle ${i} (${c.k}) crosses the hex edge`);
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
  if (tier >= 2) {
    const boss = GEN.RECIPES[tier].boss as BossKind;
    if (!map.bosses.some((b) => b.kind === boss)) errors.push(`no ${boss} point`);
    if (!map.site) errors.push("no yard");
  }
  // Locked rooms.
  const locks = lockedRooms(map).length;
  if (locks !== GEN.LOCKED_ROOMS[tier]) errors.push(`${locks} locked rooms (want ${GEN.LOCKED_ROOMS[tier]})`);
  // The yard.
  if (map.site) validateSite(map, g, reached, errors, opts.skipSets === true);
  return { errors };
}

/** The yard: field depth, anchors, islands, convoy path, and the per-set floods. */
function validateSite(map: MapData, g: WalkGrid, reached: Uint8Array, errors: string[], skipFloods: boolean): void {
  const site = map.site!;
  const f = site.field;
  for (const [x, y] of [[f.x, f.y], [f.x + f.w, f.y], [f.x, f.y + f.h], [f.x + f.w, f.y + f.h]] as const) {
    if (hexDepth(x, y) < GEN.SITE_EDGE_DEPTH_PX) errors.push("yard field too near the hex edge");
  }
  if (site.sets.length !== SITE_KINDS.length || site.sets.some((s, i) => s.kind !== SITE_KINDS[i])) errors.push("yard sets out of SITE_KINDS order");
  const start = floodStart(map)!;
  const cols = g.cols;
  site.sets.forEach((set, k) => {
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
    // Regions of the field keep their connectivity: a cell the base flood reached is reached with the set on (unless the set covers it).
    const c0 = Math.max(0, Math.floor(f.x / g.cell)), c1 = Math.min(cols - 1, Math.floor((f.x + f.w) / g.cell));
    const r0 = Math.max(0, Math.floor(f.y / g.cell)), r1 = Math.min(g.rows - 1, Math.floor((f.y + f.h) / g.cell));
    let cut = 0;
    for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) {
      const i = r * cols + c;
      if (reached[i] && !blocked[i] && !rk[i]) cut++;
    }
    if (cut > 0) errors.push(`set ${set.kind} cuts off ${cut} cells of the yard`);
    void k;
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

/** One tile of world-s1a.json: what the web knows without generating maps. */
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

/** The world meta of a layout (world-s1a.json): every tile generated, its hash and statics, the digest. */
export function worldMeta(layoutId: string = TILE.LAYOUT_ID, gen: (def: TileDef) => MapData = (d) => generateTile(d).map): WorldMeta {
  const layout = hexLayout(layoutId);
  const tiles = layout.tiles.map((t) => tileMeta(gen(tileDef(layout, t.key))));
  let h = 0x811c9dc5;
  for (const t of tiles) h = fnv(`${t.key}:${t.hash};`, h);
  return { layoutId, genVersion: TILE_GEN_VERSION, worldDigest: h.toString(16).padStart(8, "0"), tiles };
}
