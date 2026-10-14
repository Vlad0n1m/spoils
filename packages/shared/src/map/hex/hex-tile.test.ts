/**
 * Hex tile generator (docs/HEX_WORLD.md §6, map/hex/tile.ts): the layout's 27 tiles, world-s1a.json,
 * the map data of a tile (hexagon, rim, edges, gates, extracts, spawns, yard, zones, locks), the hash
 * coverage (HW §6.7), the yard's building sets in the collision index, zones under every yard shift,
 * validateTile catching broken tiles. The 300-seed property set is hex-tile-t1..t4.test.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { WORLD } from "../../constants.js";
import { SOLID } from "../../geometry.js";
import { ITEM_DEFS, tierKeyDef } from "../../item-defs.js";
import { mulberry32 } from "../../rng.js";
import { EDGE_SLOTS, EVAC, GATE, GEN, SITE_KINDS, TILE, type EdgeSlot } from "../../world-rules.js";
import { GenCtx } from "../context.js";
import { generateMap } from "../generate.js";
import { lockedRooms, matchCollisionIndex } from "../locks.js";
import { getCollisionIndex, hasSiteOverlay, mapHash, setSiteKind, siteKindOn, siteOverlay, terrainAt } from "../query.js";
import { TERRAIN, type MapData } from "../types.js";
import { distSqPointPolyline } from "../util.js";
import { hexLayout } from "./layout.js";
import { placeZones, planEdges, polylineCrossings } from "./plan.js";
import { tileRecipe } from "./recipe.js";
import { siteField, siteWalkPatch, SITE_REQUIRED_ANCHORS } from "./site.js";
import { HEX_VERTICES, edgeToXY, hexCellInside, hexDepth, hexGateCentre } from "./shape.js";
import { generateTile, isHexTileId, tileDef, tileDefOfMapId, tileSeed, validateTile, worldMeta, TILE_GEN_VERSION } from "./tile.js";

const layout = hexLayout();
const meta = worldMeta();
const maps = new Map(layout.tiles.map((t) => [t.key, generateMap(t.mapId as MapData["id"])]));
const T2 = maps.get("2,0")!;
const T1 = maps.get("1,0")!;

test("hex tile: world-s1a.json matches a fresh generation of every tile (node scripts/gen-world-meta.mjs)", () => {
  const file = JSON.parse(readFileSync(fileURLToPath(new URL("./world-s1a.json", import.meta.url)), "utf8"));
  assert.deepEqual(file, JSON.parse(JSON.stringify(meta)), "world-s1a.json is stale: pnpm shared:build && node scripts/gen-world-meta.mjs");
  assert.equal(meta.tiles.length, 27);
  assert.match(meta.worldDigest, /^[0-9a-f]{8}$/);
  assert.equal(meta.genVersion, TILE.GEN_VERSION);
  // The runtime generateMap (validation without the set floods) builds the same maps.
  for (const t of meta.tiles) assert.equal(mapHash(maps.get(t.key)!), t.hash, t.key);
  assert.equal(new Set(meta.tiles.map((t) => t.hash)).size, 27);
});

test("hex tile: generateMap dispatches hex ids, memoizes, and a rebuild is identical; seeds come from the layout", () => {
  const t = layout.tiles[0]!;
  assert.equal(generateMap(t.mapId as MapData["id"]), maps.get(t.key));
  const again = generateTile(tileDef(layout, t.key)).map;
  assert.notEqual(again, maps.get(t.key));
  assert.equal(mapHash(again), mapHash(maps.get(t.key)!));
  assert.equal(TILE_GEN_VERSION, TILE.GEN_VERSION);
  assert.equal(maps.get(t.key)!.genVersion, TILE.GEN_VERSION);
  assert.equal(tileSeed("s1a", 1, 0), tileDef(layout, "1,0").seed);
  assert.notEqual(tileSeed("s1a", 1, 0), tileSeed("s1a", 0, 1));
  assert.equal(tileDefOfMapId("hex/s1a/1/0")!.key, "1,0");
  for (const bad of ["steppe", "hex/s1a/9/9", "hex/zz9/1/0", "hex/s1a/0/0", "hex/s1a/-0/1"]) {
    assert.equal(tileDefOfMapId(bad), null, bad);
    assert.equal(isHexTileId(bad), false, bad);
  }
  assert.throws(() => generateMap("hex/s1a/9/9"), /unknown hex map/);
  assert.equal(isHexTileId("hex/s1a/3/-2"), true);
});

test("hex tile: the map is the square grid with the hexagon playable — RIM outside, shape TILE.HEX, edges by the layout", () => {
  for (const t of layout.tiles) {
    const m = maps.get(t.key)!;
    assert.deepEqual(m.shape, { kind: "hex", cx: TILE.HEX.CX, cy: TILE.HEX.CY, r: TILE.HEX.R, a: TILE.HEX.A });
    assert.equal(m.width, TILE.SIZE);
    assert.equal(m.height, TILE.SIZE);
    assert.equal(m.terrainCell, TILE.TERRAIN_CELL);
    assert.deepEqual(m.tile, { layoutId: "s1a", key: t.key, q: t.q, r: t.r, tier: t.tier, biome: t.biome, name: t.name });
    assert.deepEqual(m.edges, t.edges.map((e) => ({ slot: e.slot, kind: e.kind, to: e.to })));
    for (let r = 0; r < m.terrainRows; r += 3) {
      for (let c = 0; c < m.terrainCols; c += 3) {
        const rim = (m.terrain[r * m.terrainCols + c]! & 0x7f) === TERRAIN.RIM;
        if (!hexCellInside(c, r, m.terrainCell)) assert.ok(rim, `${t.key}: cell ${c},${r} outside is not RIM`);
      }
    }
    assert.equal(terrainAt(m, 10, 10), TERRAIN.RIM);
    assert.notEqual(terrainAt(m, TILE.HEX.CX, TILE.HEX.CY), TERRAIN.RIM);
  }
});

test("hex tile: gates on the middles of the gate edges, covers VAULT|SHOT (never MOVE), 16 arrival points", () => {
  for (const t of layout.tiles) {
    const m = maps.get(t.key)!;
    assert.deepEqual(m.gates!.map((g) => g.slot), [...t.gateSlots]);
    for (const g of m.gates!) {
      const c = hexGateCentre(g.slot as EdgeSlot);
      assert.deepEqual([g.x, g.y, g.r], [c.x, c.y, GATE.R]);
      assert.equal(g.to, t.edges[g.slot]!.to);
      assert.equal(g.arrivals.length, GATE.ARRIVALS.COUNT);
      assert.equal(g.covers.length, GATE.CORRIDOR.COVERS);
      for (const cv of g.covers) {
        const solid = "r" in cv ? m.circles.find((q) => q.x === cv.x && q.y === cv.y && q.r === cv.r) : m.rects.find((q) => q.x === cv.x && q.y === cv.y && q.w === cv.w);
        assert.ok(solid, `${t.key} gate ${g.slot}: cover in the map`);
        assert.equal(solid!.f, SOLID.VAULT | SOLID.SHOT);
        // N / S edges get rects, the slanted ones circles (the index knows axis rects and circles only).
        assert.equal("r" in cv, g.slot !== 0 && g.slot !== 3);
      }
    }
  }
});

test("hex tile: extracts by tier — E0 / E1 / E2 on T1, the paid Smuggler's Exit on T2, none deeper", () => {
  for (const t of layout.tiles) {
    const m = maps.get(t.key)!;
    if (t.tier === 1) {
      const [e0, e1, e2] = m.extracts;
      assert.deepEqual(m.extracts.map((e) => [e.id, e.kind]), [["E0", "always"], ["E1", "early"], ["E2", "early"]]);
      const p0 = edgeToXY(t.homeSlot!, 0, EVAC.E0.V);
      assert.deepEqual([e0!.x, e0!.y, e0!.r, e0!.name], [p0.x, p0.y, EVAC.E0.R, EVAC.E0.NAME]);
      assert.equal(e0!.closesAtMs, undefined);
      for (const [e, k] of [[e1!, (t.homeSlot! + 5) % 6], [e2!, t.homeSlot!]] as const) {
        const v = HEX_VERTICES[k]!;
        const d = Math.hypot(e.x - v.x, e.y - v.y);
        assert.ok(Math.abs(d - EVAC.E12.VERTEX_INSET_PX) <= 1, `${t.key} ${e.id}: ${d} px from vertex ${k}`);
        assert.equal(e.closesAtMs, TILE.CYCLE_MS - EVAC.EARLY_CLOSE_MS);
        for (const g of m.gates!) assert.ok(Math.hypot(g.x - e.x, g.y - e.y) >= EVAC.E12_CLEAR_PX);
      }
    } else if (t.tier === 2) {
      assert.equal(m.extracts.length, 1);
      const p = m.extracts[0]!;
      assert.deepEqual([p.id, p.kind, p.name], ["P1", "paid", EVAC.PAID.NAME]);
      for (const g of m.gates!) assert.ok(Math.hypot(g.x - p.x, g.y - p.y) >= EVAC.PAID.GATE_CLEAR_PX);
      assert.ok(hexDepth(p.x, p.y) >= EVAC.PAID.EDGE_DEPTH_PX);
    } else {
      assert.equal(m.extracts.length, 0, t.key);
    }
  }
});

test("hex tile: T1 spawns in the band along the edge, at least EVAC.T1_SPAWNS_MIN; none deeper", () => {
  for (const t of layout.tiles) {
    const m = maps.get(t.key)!;
    if (t.tier !== 1) {
      assert.equal(m.spawns.length, 0);
      continue;
    }
    assert.ok(m.spawns.length >= EVAC.T1_SPAWNS_MIN, `${t.key}: ${m.spawns.length}`);
    for (const s of m.spawns) {
      const d = hexDepth(s.x, s.y);
      assert.ok(d >= EVAC.T1_SPAWN.BAND_MIN_PX && d <= EVAC.T1_SPAWN.BAND_MAX_PX);
      assert.ok(EDGE_SLOTS.includes(s.edge as EdgeSlot));
      for (const q of m.spawns) if (q !== s) assert.ok(Math.hypot(q.x - s.x, q.y - s.y) >= EVAC.T1_SPAWN.MIN_SEP_PX);
    }
  }
});

test("hex tile: zones by the recipe — one per hex corner (and the T1 centre), deep kinds on tier ≥ 3, the boss point", () => {
  for (const t of layout.tiles) {
    const m = maps.get(t.key)!;
    const recipe = GEN.RECIPES[t.tier];
    assert.equal(m.zones.length, recipe.zones.length, t.key);
    assert.deepEqual(m.zones.map((z) => z.tier), recipe.zones.map((z) => z.tier));
    const corners = new Set<number>();
    m.zones.forEach((z, i) => {
      const cx = z.rect.x + z.rect.w / 2, cy = z.rect.y + z.rect.h / 2;
      if (recipe.zones[i]!.at === "centre") {
        assert.deepEqual([Math.round(cx), Math.round(cy)], [TILE.HEX.CX, TILE.HEX.CY]);
      } else {
        let k = 0;
        HEX_VERTICES.forEach((v, j) => {
          if (Math.hypot(v.x - cx, v.y - cy) < Math.hypot(HEX_VERTICES[k]!.x - cx, HEX_VERTICES[k]!.y - cy)) k = j;
        });
        assert.ok(!corners.has(k), `${t.key}: two zones in corner ${k}`);
        corners.add(k);
      }
      if (z.tier >= 3) assert.ok((GEN.DEEP_ZONE_KINDS as readonly string[]).includes(z.kind), `${t.key} ${z.id} ${z.kind}`);
      const side = Math.min(z.rect.w, z.rect.h) / TILE.BLOCK, max = Math.max(z.rect.w, z.rect.h) / TILE.BLOCK;
      assert.ok(max <= recipe.zones[i]!.size + 1e-9 && side >= GEN.ZONE_SIZES.S[0] - 1e-9, `${t.key} ${z.id}: ${side}–${max} blocks`);
    });
    if (recipe.boss) {
      const bz = m.zones.find((z) => z.boss === recipe.boss);
      assert.ok(bz, `${t.key}: the boss zone`);
      assert.equal(m.bosses.length, 1);
      assert.equal(m.bosses[0]!.kind, recipe.boss);
    } else assert.equal(m.bosses.length, 0);
  }
});

test("hex tile: locked rooms — GEN.LOCKED_ROOMS per tile tier, opened by key_t<tier>; the tier keys are junk defs", () => {
  for (const t of layout.tiles) {
    const locks = lockedRooms(maps.get(t.key)!);
    assert.equal(locks.length, GEN.LOCKED_ROOMS[t.tier], t.key);
    for (const l of locks) assert.equal(l.key, tierKeyDef(t.tier as 2 | 3 | 4));
  }
  for (const tier of [2, 3, 4] as const) {
    const d = ITEM_DEFS[tierKeyDef(tier)]!;
    assert.equal(d.cat, "junk");
    assert.equal(d.opens, `tier:${tier}`);
    assert.equal(d.stack, 1);
    assert.doesNotMatch(d.name, /\d/);
  }
});

test("hex tile: the yard on T2–T4 — every SITE_KINDS set with its anchors, islands, inert until switched on per match", () => {
  for (const t of layout.tiles) {
    const m = maps.get(t.key)!;
    if (t.tier === 1) {
      assert.equal(m.site, undefined);
      continue;
    }
    const site = m.site!;
    assert.equal(site.rect.w, GEN.SITE_BLOCKS * TILE.BLOCK);
    const sx = site.rect.x + site.rect.w / 2 - TILE.HEX.CX, sy = site.rect.y + site.rect.h / 2 - TILE.HEX.CY;
    assert.ok(Math.hypot(sx, sy) <= GEN.SITE_CENTER_MAX_SHIFT_PX, `${t.key}: shift ${sx},${sy}`);
    assert.deepEqual(site.field, siteField(site.rect));
    assert.deepEqual(site.sets.map((s) => s.kind), [...SITE_KINDS]);
    for (const set of site.sets) {
      for (const [k, n] of SITE_REQUIRED_ANCHORS[set.kind]) assert.ok(set.anchors.filter((a) => a.k === k).length >= n, `${t.key} ${set.kind} ${k}`);
      // Inert in MapData: none of a set's solids is in rects / circles.
      for (const r of set.rects) assert.ok(!m.rects.includes(r));
    }
    // The convoy runs gate → yard → the farthest gate.
    const p = site.convoyPath;
    assert.ok(p.length >= 8);
    const ends = [[p[0], p[1]], [p[p.length - 2], p[p.length - 1]]];
    for (const [x, y] of ends) assert.ok(m.gates!.some((g) => g.x === x && g.y === y), `${t.key}: convoy end on a gate`);
  }
  // Collision: the index carries every set with flags 0; a match switches one on in its own copy.
  const idx = getCollisionIndex(T2);
  assert.ok(hasSiteOverlay(idx, T2));
  const o = siteOverlay(T2);
  assert.equal(idx.rects.length, o.rectBase + o.rects.length);
  assert.equal(siteKindOn(idx, T2), -1);
  const mine = matchCollisionIndex(idx);
  for (let k = 0; k < SITE_KINDS.length; k++) {
    setSiteKind(mine, T2, k);
    const set = T2.site!.sets[k]!;
    if (set.rects.length + set.circles.length > 0) assert.equal(siteKindOn(mine, T2), k);
    const [r0, r1] = o.rectRanges[k]!;
    for (let i = r0; i < r1; i++) assert.equal(mine.rectFlags[o.rectBase + i], set.rects[i - r0]!.f);
  }
  // The shared index never changed (circle flags are copied too).
  assert.equal(siteKindOn(idx, T2), -1);
  assert.ok(idx.circleFlags.every((f, i) => i < o.circleBase || f === 0));
  // Walk patch of a set: the base window with that set's solids stamped.
  const patch = siteWalkPatch(T2, SITE_KINDS.indexOf("oilfield"))!;
  assert.ok(patch.window.cols * patch.window.rows > 10_000);
  const idle = siteWalkPatch(T2, 0)!;
  assert.deepEqual(idle.window, patch.window);
  assert.ok(patch.blocked.some((b, i) => b !== idle.blocked[i]));
});

test("hex tile: the recipe's zones fit with the yard shifted 512 px in any direction (HW §6.6)", () => {
  const shifts: Array<[number, number]> = [[512, 0], [-512, 0], [0, 512], [0, -512], [362, 362], [-362, 362], [362, -362], [-362, -362]];
  for (const t of layout.tiles) {
    if (t.tier === 1) continue;
    for (const [sx, sy] of shifts) {
      for (let seed = 1; seed <= 3; seed++) {
        const def = tileDef(layout, t.key, seed);
        const ctx = new GenCtx(seed, TILE.SIZE, TILE.SIZE, TILE.BLOCK, WORLD.BORDER, TILE.TERRAIN_CELL, true);
        planEdges(ctx, def);
        const rect = { x: TILE.HEX.CX - 2_048 + sx, y: TILE.HEX.CY - 2_048 + sy, w: 4_096, h: 4_096 };
        for (const g of t.gateSlots) {
          const c = hexGateCentre(g);
          const dx = Math.max(rect.x - c.x, 0, c.x - rect.x - rect.w), dy = Math.max(rect.y - c.y, 0, c.y - rect.y - rect.h);
          assert.ok(Math.hypot(dx, dy) >= GATE.CLEAR.SITE, `${t.key}: yard ${sx},${sy} near gate ${g}`);
        }
        const rng = mulberry32(seed);
        const plans = tileRecipe(def.tier, def.biome, TILE.BLOCK, rng);
        const zones = placeZones(ctx, def, plans, rng, siteField(rect));
        assert.equal(zones.length, plans.length, `${t.key} shift ${sx},${sy} seed ${seed}`);
      }
    }
  }
});

/** A shallow copy of a map whose arrays and nested tile data can be broken without touching the original. */
function copyMap(m: MapData): MapData {
  return {
    ...m,
    rects: [...m.rects], circles: [...m.circles], containers: m.containers.map((c) => ({ ...c })), lootSpots: [...m.lootSpots],
    spawns: [...m.spawns], extracts: m.extracts.map((e) => ({ ...e })), zones: [...m.zones], npcPosts: [...(m.npcPosts ?? [])],
    gates: m.gates!.map((g) => ({ ...g, arrivals: [...g.arrivals], covers: [...g.covers] })),
    ...(m.site ? { site: { ...m.site, sets: m.site.sets.map((s) => ({ ...s, anchors: [...s.anchors], rects: [...s.rects] })), convoyPath: [...m.site.convoyPath] } } : {}),
  };
}

test("hex tile: mapHash covers the hexagon, gates, arrivals, covers, the yard, sets, anchors, convoy path, extract kinds — not zones, roads, posts (HW §6.7)", () => {
  const h = mapHash(T2);
  const changed = (f: (m: MapData) => void) => {
    const c = copyMap(T2);
    f(c);
    return mapHash(c) !== h;
  };
  assert.ok(changed((m) => (m.shape = { ...m.shape!, a: m.shape!.a - 1 })), "shape");
  assert.ok(changed((m) => (m.id = "hex/s1a/2/1" as MapData["id"])), "map id");
  assert.ok(changed((m) => (m.gates![0]!.arrivals[3] = { x: m.gates![0]!.arrivals[3]!.x + 1, y: m.gates![0]!.arrivals[3]!.y })), "arrival point");
  assert.ok(changed((m) => (m.gates![0]!.covers[0] = { ...m.gates![0]!.covers[0]!, x: m.gates![0]!.covers[0]!.x + 1 })), "cover");
  assert.ok(changed((m) => (m.site!.rect = { ...m.site!.rect, x: m.site!.rect.x + 64 })), "yard rect");
  assert.ok(changed((m) => (m.site!.sets[1]!.anchors[0] = { ...m.site!.sets[1]!.anchors[0]!, y: m.site!.sets[1]!.anchors[0]!.y + 1 })), "anchor");
  assert.ok(changed((m) => (m.site!.sets[3]!.rects[0] = { ...m.site!.sets[3]!.rects[0]!, w: m.site!.sets[3]!.rects[0]!.w - 8 })), "set rect");
  assert.ok(changed((m) => (m.site!.convoyPath[2] = m.site!.convoyPath[2]! + 1)), "convoy path");
  assert.ok(changed((m) => (m.extracts[0]!.kind = "always")), "extract kind");
  assert.ok(!changed((m) => (m.zones = m.zones.slice(1))), "zones are not hashed");
  assert.ok(!changed((m) => (m.roads = [])), "roads are not hashed");
  assert.ok(!changed((m) => (m.npcPosts = [])), "NPC posts are not hashed");
  // The Steppe keeps its golden hash (generate.test.ts) — it has no shape, so none of this is mixed in.
  assert.equal(generateMap("steppe").shape, undefined);
});

test("hex tile: validateTile catches what it must (HW §6.8)", () => {
  assert.deepEqual(validateTile(T2).errors, []);
  assert.deepEqual(validateTile(T1).errors, []);
  const errs = (m: MapData, f: (m: MapData) => void) => {
    const c = copyMap(m);
    f(c);
    return validateTile(c, { skipSets: true }).errors.join(" | ");
  };
  assert.match(errs(T2, (m) => (m.containers[0] = { ...m.containers[0]!, x: 60, y: 8_192 })), /within 64 px of the hex edge/);
  assert.match(errs(T2, (m) => m.rects.push({ x: 8_000, y: 1_000, w: 400, h: 300, f: SOLID.ALL, k: "wall" })), /crosses the hex edge/);
  const g = T2.gates![0]!;
  const inCorridor = edgeToXY(g.slot as EdgeSlot, 0, 900);
  assert.match(errs(T2, (m) => m.circles.push({ x: inCorridor.x, y: inCorridor.y, r: 30, f: SOLID.ALL, k: "rock" })), /in the corridor of gate/);
  assert.match(errs(T2, (m) => m.gates![0]!.arrivals.pop()), /arrival points \(want 16\)/);
  assert.match(errs(T2, (m) => (m.containers = m.containers.slice(20))), /containers/);
  assert.match(errs(T2, (m) => m.extracts.pop()), /T2 extracts/);
  assert.match(errs(T2, (m) => (m.site!.sets[1]!.anchors = m.site!.sets[1]!.anchors.filter((a) => a.k !== "pump"))), /oilfield: 0 pump anchors/);
  assert.match(errs(T1, (m) => (m.spawns = m.spawns.slice(0, 10))), /spawns \(min 24\)/);
  assert.match(errs(T1, (m) => m.spawns.push({ x: TILE.HEX.CX, y: TILE.HEX.CY, side: 0 })), /outside the band/);
  assert.match(errs(T2, (m) => m.npcPosts!.push({ ...m.npcPosts![0]!, x: g.x + 300, y: g.y + 300 })), /NPC post/);
  // Spec clearances checked rather than trusted to construction.
  const deep = edgeToXY(g.slot as EdgeSlot, 0, GATE.ARRIVALS.V_MAX + 400);
  assert.match(errs(T2, (m) => (m.gates![0]!.arrivals[0] = deep)), /outside the band/);
  const e0 = T1.extracts.find((e) => e.id === "E0")!;
  const nearE0 = T1.spawns.find((sp) => Math.hypot(sp.x - e0.x, sp.y - e0.y) < EVAC.T1_SPAWN.E0_CLEAR_PX + 1_500)!;
  assert.match(errs(T1, (m) => m.spawns.push({ ...nearE0, x: Math.round((nearE0.x + e0.x) / 2), y: Math.round((nearE0.y + e0.y) / 2) })), /of E0/);
  const homeRoad = T1.roads.find((r) => r.kind === "asphalt" && r.pts[0] === hexGateCentre(T1.edges!.find((e) => e.kind === "home")!.slot as EdgeSlot).x)!;
  assert.match(errs(T1, (m) => m.spawns.push({ x: homeRoad.pts[2]!, y: homeRoad.pts[3]!, side: 0 })), /porter road/);
  assert.match(errs(T2, (m) => (m.zones[0] = { ...m.zones[0]!, rect: { ...m.zones[0]!.rect, x: 400 } })), /of the hex edge/);
  assert.match(errs(T2, (m) => (m.zones[0] = { ...m.zones[0]!, rect: { x: m.site!.field.x - 300, y: m.site!.field.y - 300, w: 400, h: 400 } })), /of the yard field/);
  // Roads.
  assert.match(errs(T1, (m) => (m.roads = m.roads.filter((r) => r !== homeRoad))), /no road from the home edge/);
  assert.match(errs(T1, (m) => (m.roads = m.roads.map((r) => (r === homeRoad ? { ...r, kind: "dirt", width: GEN.ROAD_DIRT_PX } : r)))), /is dirt \(want asphalt\)/);
  assert.match(errs(T2, (m) => (m.roads = m.roads.map((r) => ({ ...r, width: r.width + 2 })))), /wide/);
  assert.match(errs(T2, (m) => (m.roads = m.roads.filter((r) => !m.gates!.some((q) => q.x === r.pts[0] && q.y === r.pts[1])))), /gate roads into the yard/);
  // The yard base, the idle set, yard posts, island corridors, the garrison.
  const yr = T2.site!.rect;
  const inYard = (q: { x: number; y: number }) => q.x >= yr.x && q.y >= yr.y && q.x < yr.x + yr.w && q.y < yr.y + yr.h;
  assert.match(errs(T2, (m) => (m.rects = m.rects.filter((q) => !(q.k === "sandbags" && inYard(q))).concat(m.rects.filter((q) => q.k === "sandbags" && inYard(q)).slice(1)))), /yard base covers/);
  const sides = [[yr.x + 32, yr.y + 24, yr.w - 64, 16], [yr.x + 32, yr.y + yr.h - 40, yr.w - 64, 16], [yr.x + 24, yr.y + 72, 16, yr.h - 144], [yr.x + yr.w - 40, yr.y + 72, 16, yr.h - 144]] as const;
  assert.match(errs(T2, (m) => m.rects.push(...sides.map(([x, y, w, h]) => ({ x, y, w, h, f: SOLID.ALL, k: "fence" as const })))), /fence passes/);
  assert.match(errs(T2, (m) => (m.site!.sets[0] = { ...m.site!.sets[0]!, rects: [], circles: [] })), /idle set: 0 covers/);
  assert.match(errs(T2, (m) => (m.npcPosts = m.npcPosts!.filter((p) => p.kind !== "site"))), /yard posts/);
  const oil = T2.site!.sets[1]!;
  assert.match(errs(T2, (m) => m.site!.sets[1]!.rects.push({ ...oil.rects[0]!, x: oil.rects[0]!.x + oil.rects[0]!.w + 40 })), /islands closer than/);
  assert.match(errs(T2, (m) => (m.npcPosts = m.npcPosts!.filter((p) => p.kind === "site"))), /garrison/);
  // The river: a mouth through a gate, no crossings.
  const RV = [...maps.values()].find((m) => m.river.length > 0)!;
  assert.deepEqual(validateTile(RV).errors, []);
  const gm = edgeToXY(RV.gates![0]!.slot as EdgeSlot, 600, 0);
  assert.match(errs(RV, (m) => (m.river = [gm.x, gm.y, ...m.river.slice(2)])), /through the middle of gate edge|within 1500 of gate/);
  assert.match(errs(RV, (m) => {
    m.roads = m.roads.filter((r) => r.kind === "rail" || polylineCrossings(r.pts, m.river).length === 0);
    m.terrain = m.terrain.map((k) => ((k & 0x7f) === TERRAIN.SHALLOW ? TERRAIN.WATER : k));
  }), /river crossed 0 \+ 0 times/);
});

test("hex tile: validateTile checks posts, the class mix, zones and the yard by the spec, not by construction (HW §6.2, §6.5, §6.6)", () => {
  const errs = (m: MapData, f: (m: MapData) => void) => {
    const c = copyMap(m);
    f(c);
    return validateTile(c, { skipSets: true }).errors.join(" | ");
  };
  const posts = (m: MapData) => m.npcPosts!;
  // Road camps: exactly GEN.ROAD_CAMPS, clear of zones, apart.
  assert.match(errs(T2, (m) => (m.npcPosts = posts(m).filter((p) => p !== posts(m).find((q) => q.kind === "road")))), /1 road camps \(GEN.ROAD_CAMPS 2\)/);
  const camps = posts(T2).filter((p) => p.kind === "road");
  const z0 = T2.zones[0]!.rect;
  assert.match(errs(T2, (m) => (m.npcPosts = posts(m).map((p) => (p === camps[0] ? { ...p, x: z0.x + 200, y: z0.y + 200 } : p)))), /road camp \d+ within 256 of zone/);
  assert.match(errs(T2, (m) => (m.npcPosts = posts(m).map((p) => (p === camps[1] ? { ...p, x: camps[0]!.x + 300, y: camps[0]!.y } : p)))), /road camps \d+ and \d+ closer than 2000/);
  // The class mix: every post classed, the shares of NPC_TILE.TIERS[t].mix.
  assert.match(errs(T2, (m) => (m.npcPosts = posts(m).map((p) => ({ ...p, cls: "top" as const })))), /top NPCs \(NPC_TILE mix 0 %/);
  assert.match(errs(T2, (m) => (m.npcPosts = posts(m).map((p, i) => (i === 0 ? { ...p, cls: undefined } : p)))), /without its class/);
  // Posts keep NPC.SPAWN_CLEAR_PX from spawns and NPC.EXTRACT_CLEAR_PX from extracts.
  const sp = T1.spawns[0]!;
  const zonePost = posts(T1).find((p) => p.kind !== "bld")!;
  assert.match(errs(T1, (m) => (m.npcPosts = posts(m).map((p) => (p === zonePost ? { ...p, x: sp.x + 400, y: sp.y } : p)))), /within 2500 of a spawn/);
  const p1 = T2.extracts.find((e) => e.kind === "paid")!;
  assert.match(errs(T2, (m) => (m.npcPosts = posts(m).map((p, i) => (i === 0 ? { ...p, x: p1.x + 300, y: p1.y } : p)))), /within 2000 of an extract/);
  // Zones: outside the gate corridors, GEN.ZONE_EXTRACT_CLEAR_PX beyond an extract.
  const g = T2.gates![0]!;
  const c = edgeToXY(g.slot as EdgeSlot, 0, 1_000);
  assert.match(errs(T2, (m) => (m.zones[0] = { ...m.zones[0]!, rect: { x: c.x - 100, y: c.y - 100, w: 200, h: 200 } })), /in the corridor of gate/);
  assert.match(errs(T2, (m) => (m.zones[0] = { ...m.zones[0]!, rect: { x: p1.x + p1.r + 100, y: p1.y - 100, w: 400, h: 400 } })), /within 400 px of extract P1/);
  // The yard: no containers or loose loot in its field; its ground GRAVEL / CONCRETE beside the roads.
  const yr = T2.site!.rect;
  const cx = yr.x + yr.w / 2, cy = yr.y + yr.h / 2;
  assert.match(errs(T2, (m) => (m.containers[0] = { ...m.containers[0]!, x: cx + 900, y: cy + 900 })), /containers in the yard field/);
  assert.match(errs(T2, (m) => (m.lootSpots[0] = { ...m.lootSpots[0]!, x: cx + 900, y: cy + 900 })), /loot spots in the yard field/);
  // A ground cell of the yard far from every road.
  const cell = T2.terrainCell;
  let at = -1;
  for (let y = yr.y + cell; y < yr.y + yr.h - cell && at < 0; y += cell) {
    for (let x = yr.x + cell; x < yr.x + yr.w - cell && at < 0; x += cell) {
      if (T2.roads.every((r) => distSqPointPolyline(x, y, r.pts) > (r.width + 2 * cell) ** 2)) at = Math.floor(y / cell) * T2.terrainCols + Math.floor(x / cell);
    }
  }
  assert.ok(at >= 0);
  const paint = (k: number) => (m: MapData) => {
    m.terrain = m.terrain.slice();
    m.terrain[at] = k;
  };
  assert.match(errs(T2, paint(TERRAIN.FOREST)), /1 yard cells not GRAVEL \/ CONCRETE or a road/);
  assert.match(errs(T2, paint(TERRAIN.DIRT)), /1 yard cells of road ground off the roads/);
});

test("hex docs: the HW §0 row of the tile generator names every value map/hex/{recipe,biomes,plan,gates,site,tile}.ts export, and every name in it exists", async () => {
  // No skip: a missing spec or a reworded row fails here instead of turning the guard off.
  const p = fileURLToPath(new URL("../../../../../docs/HEX_WORLD.md", import.meta.url));
  const row = readFileSync(p, "utf8").split("\n").find((l) => l.startsWith("| `map/hex/{recipe,biomes,plan,gates,site,tile}.ts`"));
  assert.ok(row !== undefined, "the HW §0 table has no row of map/hex/{recipe,biomes,plan,gates,site,tile}.ts");
  const cols = row.split(" | ");
  const ticks = (text: string) => [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
  const named = new Set(ticks(row));
  const mods: Record<string, Record<string, unknown>> = {
    recipe: await import("./recipe.js"),
    biomes: await import("./biomes.js"),
    plan: await import("./plan.js"),
    gates: await import("./gates.js"),
    site: await import("./site.js"),
    tile: await import("./tile.js"),
  };
  const query = (await import("../query.js")) as Record<string, unknown>;
  const missing: string[] = [];
  for (const [m, mod] of Object.entries(mods)) for (const name of Object.keys(mod)) if (!named.has(name)) missing.push(`${m}.${name}`);
  assert.deepEqual(missing, [], "add the export to the tile generator row of the HW §0 table");
  // Objects and functions the row lists (its 2nd and 3rd columns) are exports of these modules or of map/query.ts.
  const listed = [...ticks(cols[1]!), ...ticks(cols[2]!)].filter((n) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n));
  const unknown = listed.filter((n) => !Object.values(mods).some((mod) => n in mod) && !(n in query));
  assert.deepEqual(unknown, [], "the HW §0 row names something the generator modules / map/query.ts do not export");
});
