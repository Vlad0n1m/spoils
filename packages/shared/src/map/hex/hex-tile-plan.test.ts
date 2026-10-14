/**
 * The plan of a hex tile (docs/HEX_WORLD.md §6.2 steps 4–6, §6.3, §6.5, §6.6): roads (a road from every
 * gate and home edge to the hub, the spanning tree plus GEN.ROAD_EXTRA_EDGES, asphalt only on the home
 * road and the convoy pair, widths, roads into the yard), the river (its chance by biome, its mouths,
 * clearances and crossings), biomes (forest share, POI weights), the yard base (covers, fence passes,
 * idle covers, yard posts) and the garrison against NPC_TILE — on the 27 tiles of s1a and on seeds.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { WORLD } from "../../constants.js";
import { SOLID } from "../../geometry.js";
import { MARAUDER, NPC_CLASSES, npcClassOfPost, rollNpcSpawns, type NpcClass } from "../../npc.js";
import { mulberry32 } from "../../rng.js";
import { EVAC, GEN, NPC_TILE, TILE, type Biome, type EdgeSlot, type TileTier } from "../../world-rules.js";
import { GenCtx } from "../context.js";
import { RIVER_BANK, RIVER_HALF_WIDTH } from "../steppe.js";
import { generateMap } from "../generate.js";
import { TERRAIN, type MapData, type ZoneKind } from "../types.js";
import { distSqPointPolyline, rngFor } from "../util.js";
import { paintTileForest } from "./biomes.js";
import { hexLayout } from "./layout.js";
import { d2, polylineCrossings, rectDist2 } from "./plan.js";
import { tileRecipe } from "./recipe.js";
import { hexCellInside, hexDepth, hexGateCentre, hexNearestEdge, xyToEdge } from "./shape.js";
import { generateTile, planTile, riverCrossings, tileDef, tileGarrison, tileNpcMix, zonePostsWanted, type TilePlan } from "./tile.js";

const layout = hexLayout();
const maps = new Map(layout.tiles.map((t) => [t.key, generateMap(t.mapId as MapData["id"])]));
/** Plans of every layout tile on SEEDS seeds each (the plan alone: ~2 ms a tile). */
const SEEDS = Number(process.env.HEX_PLAN_SEEDS ?? 40);
const plans: Array<{ key: string; seed: number; p: TilePlan }> = [];
for (const t of layout.tiles) for (let i = 0; i < SEEDS; i++) plans.push({ key: t.key, seed: 500_000 + i, p: planTile(tileDef(layout, t.key, 500_000 + i)) });

const hubOf = (p: TilePlan) => (p.yard ? { x: p.yard.x + p.yard.w / 2, y: p.yard.y + p.yard.h / 2 } : { x: TILE.HEX.CX, y: TILE.HEX.CY });

test("hex plan: a road from every gate and home edge, straight down its corridor, to the hub (the yard on T2–T4, the hex centre on T1)", () => {
  for (const { key, p } of plans) {
    const t = layout.tiles.find((q) => q.key === key)!;
    const hub = hubOf(p);
    for (const e of t.edges) {
      const id = e.kind === "home" ? "home" : `gate:${e.slot}`;
      const i = p.ctx.roadIds.indexOf(id);
      if (e.kind === "rim") {
        assert.equal(i, -1, `${key}: a road from rim edge ${e.slot}`);
        continue;
      }
      assert.ok(i >= 0, `${key}: no road from ${e.kind} edge ${e.slot}`);
      const pts = p.ctx.roads[i]!.pts;
      const g = hexGateCentre(e.slot);
      assert.deepEqual([pts[0], pts[1]], [g.x, g.y], `${key}: road ${id} starts at the gate centre`);
      assert.deepEqual([pts[pts.length - 2], pts[pts.length - 1]], [hub.x, hub.y], `${key}: road ${id} ends at the hub`);
      assert.deepEqual(p.roads.bySlot.get(e.slot), pts);
      // Straight down the corridor first: the second point is on the centre line (u = 0).
      assert.ok(Math.abs(xyToEdge(e.slot, pts[2]!, pts[3]!).u) <= 1, `${key}: road ${id} leaves along its corridor`);
    }
  }
});

test("hex plan: widths — asphalt GEN.ROAD_ASPHALT_PX, dirt GEN.ROAD_DIRT_PX; of the edge roads only the home road and the convoy pair are asphalt", () => {
  for (const { key, p } of plans) {
    const t = layout.tiles.find((q) => q.key === key)!;
    for (const r of p.ctx.roads) {
      if (r.kind === "asphalt") assert.equal(r.width, GEN.ROAD_ASPHALT_PX);
      if (r.kind === "dirt") assert.equal(r.width, GEN.ROAD_DIRT_PX);
    }
    // The convoy pair: on T2–T4 with two gates or more, the two gate centres farthest apart.
    const gates = t.edges.filter((e) => e.kind === "gate").map((e) => e.slot);
    let pair: EdgeSlot[] = [];
    if (t.tier >= 2 && gates.length >= 2) {
      let best = -1;
      for (const a of gates) for (const b of gates) {
        if (b <= a) continue;
        const ga = hexGateCentre(a), gb = hexGateCentre(b);
        if (d2(ga.x, ga.y, gb.x, gb.y) > best) [best, pair] = [d2(ga.x, ga.y, gb.x, gb.y), [a, b]];
      }
    }
    assert.deepEqual(p.roads.convoy ?? [], pair, `${key}: convoy pair`);
    for (const e of t.edges) {
      if (e.kind === "rim") continue;
      const id = e.kind === "home" ? "home" : `gate:${e.slot}`;
      const road = p.ctx.roads[p.ctx.roadIds.indexOf(id)]!;
      assert.equal(road.kind, e.kind === "home" || pair.includes(e.slot) ? "asphalt" : "dirt", `${key}: ${id}`);
    }
    // Links between the zones are dirt.
    p.ctx.roadIds.forEach((id, i) => {
      if (id.startsWith("link:")) assert.equal(p.ctx.roads[i]!.kind, "dirt");
    });
  }
});

test("hex plan: zones join the hub by a minimum spanning tree plus GEN.ROAD_EXTRA_EDGES shortest extra links", () => {
  for (const { key, p } of plans) {
    const hub = hubOf(p);
    // A zone centred on the hub (the T1 centre zone) is the hub.
    const centres = p.zones.map((z) => ({ x: z.rect.x + Math.round(z.rect.w / 2), y: z.rect.y + Math.round(z.rect.h / 2) }));
    const nodes = [hub, ...centres.filter((c) => c.x !== hub.x || c.y !== hub.y)];
    const nodeAt = (x: number, y: number) => nodes.findIndex((n) => n.x === x && n.y === y);
    const links = p.ctx.roadIds.flatMap((id, i) => (id.startsWith("link:") ? [p.ctx.roads[i]!.pts] : []));
    const ends = links.map((pts) => [nodeAt(pts[0]!, pts[1]!), nodeAt(pts[pts.length - 2]!, pts[pts.length - 1]!)] as const);
    for (const [a, b] of ends) assert.ok(a >= 0 && b >= 0 && a !== b, `${key}: a link between two nodes`);
    const all = (nodes.length * (nodes.length - 1)) / 2;
    assert.equal(links.length, nodes.length - 1 + Math.min(GEN.ROAD_EXTRA_EDGES, all - (nodes.length - 1)), `${key}: tree + extra`);
    // Prim's tree on the same squared lengths (an independent build): the first nodes − 1 links are it.
    const inTree = new Set([0]);
    const tree = new Set<string>();
    while (inTree.size < nodes.length) {
      let best: [number, number, number] | null = null;
      for (const a of inTree) for (let b = 0; b < nodes.length; b++) {
        if (inTree.has(b)) continue;
        const d = d2(nodes[a]!.x, nodes[a]!.y, nodes[b]!.x, nodes[b]!.y);
        if (!best || d < best[0]) best = [d, a, b];
      }
      inTree.add(best![2]);
      tree.add([best![1], best![2]].sort((x, y) => x - y).join("-"));
    }
    const got = ends.slice(0, nodes.length - 1).map(([a, b]) => [a, b].sort((x, y) => x - y).join("-"));
    assert.deepEqual(new Set(got), tree, `${key}: spanning tree`);
    // The extra link is the shortest pair not in the tree.
    if (links.length > nodes.length - 1) {
      const [a, b] = ends[nodes.length - 1]!;
      const dx = d2(nodes[a]!.x, nodes[a]!.y, nodes[b]!.x, nodes[b]!.y);
      for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
        if (tree.has(`${i}-${j}`)) continue;
        assert.ok(d2(nodes[i]!.x, nodes[i]!.y, nodes[j]!.x, nodes[j]!.y) >= dx, `${key}: extra link not the shortest`);
      }
    }
  }
});

test("hex plan: at least GEN.SITE_MIN_ROADS roads from different gates enter the yard (T2–T4)", () => {
  for (const { key, p } of plans) {
    if (!p.yard) continue;
    const y = p.yard;
    const into = new Set<EdgeSlot>();
    for (const [slot, pts] of p.roads.bySlot) {
      if (!p.gateSlots.includes(slot)) continue;
      const ex = pts[pts.length - 2]!, ey = pts[pts.length - 1]!;
      if (ex > y.x && ex < y.x + y.w && ey > y.y && ey < y.y + y.h) into.add(slot);
    }
    assert.ok(into.size >= GEN.SITE_MIN_ROADS, `${key}: ${into.size} gate roads into the yard`);
  }
});

test("hex plan: the river comes with its biome's chance (GEN.BIOMES[b].river): a rolled river finds its course", () => {
  const by = new Map<Biome, { n: number; rolled: number; got: number }>();
  for (const { key, seed, p } of plans) {
    const t = layout.tiles.find((q) => q.key === key)!;
    const rolled = rngFor(seed, "river")() < GEN.BIOMES[t.biome].river;
    const s = by.get(t.biome) ?? { n: 0, rolled: 0, got: 0 };
    s.n++;
    if (rolled) s.rolled++;
    if (p.river.pts.length > 0) {
      s.got++;
      assert.ok(rolled, `${key} seed ${seed}: a river that was not rolled`);
    }
    by.set(t.biome, s);
  }
  for (const [biome, s] of by) {
    const chance = GEN.BIOMES[biome].river;
    if (chance === 0) {
      assert.equal(s.got, 0, biome);
      continue;
    }
    // A roll gets its river (the zone layout is redrawn for it when needed, RIVER_ZONE_REDRAWS layouts).
    assert.ok(s.got >= s.rolled * 0.98, `${biome}: ${s.got} rivers of ${s.rolled} rolled`);
    // The rate is the biome's chance within 4 σ of the sample.
    const sigma = Math.sqrt((chance * (1 - chance)) / s.n);
    assert.ok(Math.abs(s.got / s.n - chance) <= 4 * sigma + 1e-9, `${biome}: ${(s.got / s.n).toFixed(2)} vs ${chance}`);
  }
});

test("hex plan: the river enters and leaves at the vertices' stretches or through rim edges, never a gate; keeps its clearances; ≥ GEN.RIVER_MIN_CROSSINGS crossings", () => {
  let rivers = 0;
  for (const { key, p } of plans) {
    const r = p.river.pts;
    if (r.length === 0) continue;
    rivers++;
    const t = layout.tiles.find((q) => q.key === key)!;
    const mouths = [[r[0]!, r[1]!], [r[r.length - 2]!, r[r.length - 1]!]] as const;
    const slots: EdgeSlot[] = [];
    for (const [x, y] of mouths) {
      assert.ok(Math.abs(hexDepth(x, y)) <= 2, `${key}: mouth ${x},${y} on the edge`);
      const slot = hexNearestEdge(x, y);
      slots.push(slot);
      const kind = t.edges[slot]!.kind;
      if (kind !== "rim") assert.ok(Math.abs(xyToEdge(slot, x, y).u) >= GEN.RIVER_CLEAR_PX, `${key}: mouth through the middle of ${kind} edge ${slot}`);
    }
    assert.notEqual(slots[0], slots[1], `${key}: both mouths on one edge`);
    assert.ok(d2(mouths[0][0], mouths[0][1], mouths[1][0], mouths[1][1]) >= GEN.RIVER_MIN_SPAN_PX * GEN.RIVER_MIN_SPAN_PX, `${key}: span`);
    for (const g of p.gates) assert.ok(distSqPointPolyline(g.x, g.y, r) >= GEN.RIVER_CLEAR_PX * GEN.RIVER_CLEAR_PX, `${key}: river near gate ${g.slot}`);
    for (let i = 0; i + 3 < r.length; i += 2) {
      const n = Math.ceil(Math.max(Math.abs(r[i + 2]! - r[i]!), Math.abs(r[i + 3]! - r[i + 1]!)) / 64);
      for (let s = 0; s <= n; s++) {
        const x = r[i]! + ((r[i + 2]! - r[i]!) * s) / n, y = r[i + 1]! + ((r[i + 3]! - r[i + 1]!) * s) / n;
        if (p.yard) assert.ok(rectDist2(p.yard, x, y) >= GEN.RIVER_CLEAR_PX * GEN.RIVER_CLEAR_PX, `${key}: river near the yard`);
        for (const z of p.zones) assert.ok(rectDist2(z.rect, x, y) >= GEN.RIVER_ZONE_CLEAR_PX * GEN.RIVER_ZONE_CLEAR_PX, `${key}: river in zone ${z.id}`);
        if (i > 0 && i + 4 < r.length) assert.ok(hexDepth(x, y) >= GEN.RIVER_INNER_DEPTH_PX / 2, `${key}: river along the edge`);
      }
    }
    let bridges = 0;
    for (const road of p.ctx.roads) if (road.kind !== "rail") bridges += polylineCrossings(road.pts, r).length;
    assert.ok(bridges + p.river.fords.length >= GEN.RIVER_MIN_CROSSINGS, `${key}: ${bridges} bridges + ${p.river.fords.length} fords`);
  }
  assert.ok(rivers >= plans.length / 5, `only ${rivers} rivers in ${plans.length} plans`);
  // The built maps: every bridge is a BRIDGE deck, every ford a SHALLOW patch, and validateTile's
  // floods (gates, arrivals, loot) cross the water by them.
  for (const m of maps.values()) {
    if (m.river.length === 0) continue;
    const c = riverCrossings(m);
    assert.ok(c.bridges + c.fords >= GEN.RIVER_MIN_CROSSINGS, m.id);
    for (const road of m.roads) {
      if (road.kind === "rail") continue;
      for (const q of polylineCrossings(road.pts, m.river)) {
        const k = m.terrain[Math.floor(q.y / m.terrainCell) * m.terrainCols + Math.floor(q.x / m.terrainCell)]! & 0x7f;
        assert.equal(k, TERRAIN.BRIDGE, `${m.id}: a bridge at ${q.x},${q.y}`);
      }
    }
  }
});

test("hex plan: forest covers GEN.BIOMES[b].forest of the hexagon before zones, roads and the yard carve it", () => {
  for (const biome of Object.keys(GEN.BIOMES) as Biome[]) {
    for (const seed of [1, 2, 3]) {
      const ctx = new GenCtx(seed, TILE.SIZE, TILE.SIZE, TILE.BLOCK, WORLD.BORDER, TILE.TERRAIN_CELL, true);
      paintTileForest(ctx, biome, mulberry32(seed));
      const t = ctx.terrain;
      let inside = 0, forest = 0;
      for (let r = 0; r < t.rows; r++) for (let c = 0; c < t.cols; c++) {
        if (!hexCellInside(c, r, t.cell)) continue;
        inside++;
        const k = t.data[r * t.cols + c]! & 0x7f;
        if (k === TERRAIN.FOREST) forest++;
        else assert.equal(k, TERRAIN.GRASS, `${biome}: open ground is grass`);
      }
      assert.ok(Math.abs(forest / inside - GEN.BIOMES[biome].forest) <= 0.01, `${biome} seed ${seed}: ${(forest / inside).toFixed(3)}`);
    }
  }
});

test("hex plan: zone kinds of tier ≤ 2 come from the biome's POI weights; tier ≥ 3 from GEN.DEEP_ZONE_KINDS", () => {
  const N = 3_000;
  for (const biome of Object.keys(GEN.BIOMES) as Biome[]) {
    const weights = GEN.BIOMES[biome].poi as Readonly<Partial<Record<ZoneKind, number>>>;
    const total = Object.values(weights).reduce((a, b) => a + b, 0);
    const first = new Map<ZoneKind, number>();
    for (let s = 0; s < N; s++) {
      for (const tier of [1, 2, 3, 4] as TileTier[]) {
        const zones = tileRecipe(tier, biome, TILE.BLOCK, mulberry32(s + 1));
        zones.forEach((z, i) => {
          const rz = GEN.RECIPES[tier].zones[i]!;
          if (rz.boss || z.tier >= 3) assert.ok((GEN.DEEP_ZONE_KINDS as readonly string[]).includes(z.kind), `${biome} T${tier}: deep zone ${z.kind}`);
          else assert.ok(z.kind in weights, `${biome} T${tier}: ${z.kind} is not a POI of the biome`);
        });
        // The first draw of a T1 (its centre zone, tier 2, nothing used yet) follows the weights exactly.
        if (tier === 1) first.set(zones[0]!.kind, (first.get(zones[0]!.kind) ?? 0) + 1);
      }
    }
    for (const [k, w] of Object.entries(weights) as Array<[ZoneKind, number]>) {
      const share = (first.get(k) ?? 0) / N;
      assert.ok(Math.abs(share - w / total) <= 0.03, `${biome}: ${k} ${share.toFixed(3)} vs ${(w / total).toFixed(3)}`);
    }
  }
});

test("hex tile: the yard base — SITE_BASE.COVERS MOVE|SHOT covers, ≥ FENCE_PASSES passes ≥ PASS_MIN_PX, idle set 6–8 covers, SITE_POSTS yard posts", () => {
  for (const m of maps.values()) {
    const tier = m.tile!.tier as TileTier;
    const posts = (m.npcPosts ?? []).filter((p) => p.kind === "site");
    if (!m.site) {
      assert.equal(posts.length, 0);
      continue;
    }
    const r = m.site.rect;
    const inYard = (q: { x: number; y: number; w: number; h: number }) => q.x >= r.x && q.y >= r.y && q.x + q.w <= r.x + r.w && q.y + q.h <= r.y + r.h;
    const covers = m.rects.filter((q) => q.k === "sandbags" && inYard(q));
    assert.equal(covers.length, GEN.SITE_BASE.COVERS, m.id);
    for (const c of covers) assert.equal(c.f & (SOLID.MOVE | SOLID.SHOT), SOLID.MOVE | SOLID.SHOT);
    const idle = m.site.sets[0]!;
    const n = idle.rects.length + idle.circles.length;
    assert.ok(n >= GEN.SITE_IDLE_COVERS[0] && n <= GEN.SITE_IDLE_COVERS[1], `${m.id}: idle ${n}`);
    assert.equal(posts.length, GEN.SITE_POSTS[tier as 2 | 3 | 4], m.id);
    for (const p of posts) assert.ok(p.x > r.x && p.x < r.x + r.w && p.y > r.y && p.y < r.y + r.h);
  }
  // The covers are kept on seeds where roads take ring slots (the old ring gave up after 5 shifts).
  for (const { key, seed } of plans.filter((q) => q.p.yard).slice(0, 60)) {
    const m = generateTile(tileDef(layout, key, seed), { strict: false, validate: "none" }).map;
    const r = m.site!.rect;
    const covers = m.rects.filter((q) => q.k === "sandbags" && q.x >= r.x && q.y >= r.y && q.x + q.w <= r.x + r.w && q.y + q.h <= r.y + r.h);
    assert.equal(covers.length, GEN.SITE_BASE.COVERS, `${key} seed ${seed}`);
  }
});

test("hex tile: the yard fence keeps FENCE_PASSES passes when two roads share an opening or a road runs along the fence", () => {
  // 3,-3 with seed 500 013: two roads cross the south side 330 px apart (one opening), and the panel
  // between the two west crossings is dropped (a road runs along it) — five crossings, three passes,
  // before the generator counted the openings instead of the crossings (adversarial review 14.10).
  const { map, report } = generateTile(tileDef(layout, "3,-3", 500_013), { strict: false, validate: "basic" });
  assert.deepEqual(report.errors, []);
  const r = map.site!.rect;
  const fence = map.rects.filter((q) => q.k === "fence" && q.x >= r.x && q.y >= r.y && q.x + q.w <= r.x + r.w && q.y + q.h <= r.y + r.h);
  // The north side had no road: it gets the fourth pass.
  const north = fence.filter((q) => q.h === 16 && q.y + 8 === r.y + 32).sort((a, b) => a.x - b.x || a.w - b.w);
  assert.ok(north.length >= 2, "a pass in the north fence");
});

/** Share of zones that get zonePostsWanted posts on the layout's tiles (measured 14.10: see the test). */
const ZONES_WITH_ROOM = 0.5;

test("hex tile: the garrison — expected NPCs on the posts within NPC_TILE.GARRISON_TOL of NPC_TILE, zones with room for their POI minimum", () => {
  let zones = 0, roomy = 0;
  for (const m of maps.values()) {
    const tier = m.tile!.tier as TileTier;
    const want = NPC_TILE.TIERS[tier].garrison;
    const posts = m.npcPosts ?? [];
    const g = tileGarrison(posts);
    assert.ok(Math.abs(g - want) <= want * NPC_TILE.GARRISON_TOL, `${m.id}: garrison ${g.toFixed(1)} vs ${want}`);
    // Other match seeds than the estimate's: the mean of 40 rolls stays in the band too.
    let sum = 0;
    for (let s = 0; s < 40; s++) for (const q of rollNpcSpawns(7_000 + s * 7_919, posts)) sum += q.members;
    assert.ok(Math.abs(sum / 40 - want) <= want * (NPC_TILE.GARRISON_TOL + 0.05), `${m.id}: 40 rolls ${(sum / 40).toFixed(1)} vs ${want}`);
    // Outposts (no zone) carry the tile's tier and always spawn (their class comes from the mix).
    for (const p of posts) if (p.kind === "poi" && p.zone === null) assert.deepEqual([p.tier, p.chance], [tier, 1], m.id);
    for (const z of m.zones) {
      zones++;
      if (posts.filter((p) => p.zone === z.id).length >= zonePostsWanted(z.tier)) roomy++;
    }
  }
  // Most zones get room for their POI minimum; the rest are corner zones whose ground is mostly within
  // GATE.CLEAR.POSTS of two gates' arrival points (plan §5 item 86) — the outposts make up for them.
  assert.ok(roomy / zones >= ZONES_WITH_ROOM, `${roomy} of ${zones} zones with room for their minimum`);
});

test("hex tile: GEN.ROAD_CAMPS road camps on every tile — beside a road, ROAD_CAMP_RELAXED clear of zones and apart", () => {
  const RC = GEN.ROAD_CAMP_RELAXED;
  let strict = 0;
  for (const m of maps.values()) {
    const camps = (m.npcPosts ?? []).filter((p) => p.kind === "road");
    assert.equal(camps.length, GEN.ROAD_CAMPS, `${m.id}: ${camps.length} road camps`);
    for (const c of camps) {
      assert.ok(m.roads.some((r) => r.kind !== "rail" && distSqPointPolyline(c.x, c.y, r.pts) <= (r.width / 2 + 168) ** 2), `${m.id}: camp ${c.id} off the roads`);
      assert.ok(m.zones.every((z) => rectDist2(z.rect, c.x, c.y) >= RC.ZONE_CLEAR_PX ** 2), `${m.id}: camp ${c.id} by a zone`);
      // A camp the Steppe's clearance (1 000 px from zones) also allows.
      if (m.zones.every((z) => rectDist2(z.rect, c.x, c.y) >= 1_000 ** 2)) strict++;
    }
    // On the layout's tiles the first relaxed spacing is enough (the last one is the fallback of a crowded seed).
    assert.ok(d2(camps[0]!.x, camps[0]!.y, camps[1]!.x, camps[1]!.y) >= RC.SEP_PX ** 2, `${m.id}: camps closer than ${RC.SEP_PX}`);
  }
  // The relaxed clearances are the fallback, not the rule: a good part keeps the Steppe's 1 000 px.
  assert.ok(strict >= maps.size / 2, `${strict} of ${2 * maps.size} camps keep 1 000 px from zones`);
});

test("hex tile: the NPC class mix of NPC_TILE.TIERS[t].mix within NPC_TILE.MIX_TOL, every post with its class, patrols within half the leash", () => {
  for (const m of maps.values()) {
    const tier = m.tile!.tier as TileTier;
    const posts = m.npcPosts ?? [];
    const mix = NPC_TILE.TIERS[tier].mix as Readonly<Partial<Record<NpcClass, number>>>;
    const have = tileNpcMix(posts);
    const total = tileGarrison(posts);
    assert.ok(Math.abs(NPC_CLASSES.reduce((a, c) => a + have[c], 0) - total) < 1e-6, m.id);
    for (const c of NPC_CLASSES) {
      const share = (100 * have[c]) / total;
      assert.ok(Math.abs(share - (mix[c] ?? 0)) <= NPC_TILE.MIX_TOL * 100, `${m.id}: ${c} ${share.toFixed(1)} % (want ${mix[c] ?? 0})`);
      if ((mix[c] ?? 0) === 0) assert.ok(posts.every((p) => p.cls !== c), `${m.id}: a ${c} post outside the mix`);
    }
    for (const p of posts) {
      assert.ok(p.cls !== undefined && npcClassOfPost(p) === p.cls, `${m.id}: post ${p.id} without its class`);
      const half = MARAUDER[p.cls].leashPx / 2;
      for (const q of p.patrol) assert.ok(d2(q.x, q.y, p.x, p.y) <= half * half, `${m.id}: post ${p.id} patrols past half its leash`);
    }
    // On T3 / T4 the mix has no low class: the road camps take the lowest class of the mix.
    if (tier >= 3) for (const p of posts) if (p.kind === "road") assert.notEqual(p.cls, "low", m.id);
  }
});

test("hex tile: GEN.RIVER_ZONE_CLEAR_PX is the Steppe river's bank and 64 px", () => {
  assert.equal(GEN.RIVER_ZONE_CLEAR_PX, RIVER_HALF_WIDTH + RIVER_BANK + 64);
});

test("hex tile: a crowded T1 still gets EVAC.T1_SPAWNS_MIN spawns — the packing pass after the 850 and 800 px walks (plan §5 p. 108)", () => {
  // Every seed where both walks stopped at 23 among 16 800 (each T1 tile × seeds 501 000–503 799): five gates and the
  // home edge leave short runs of band; the packing gives 24–26.
  const layout = hexLayout();
  const crowded = [["0,1", 501_138], ["1,0", 501_775], ["1,0", 502_023], ["0,-1", 502_747], ["1,0", 503_009], ["-1,1", 503_098]] as const;
  for (const [key, seed] of crowded) {
    const { map, report } = generateTile(tileDef(layout, key, seed), { strict: false, validate: "full" });
    assert.deepEqual(report.errors, [], `${key} seed ${seed}`);
    assert.ok(map.spawns.length >= EVAC.T1_SPAWNS_MIN, `${key} seed ${seed}: ${map.spawns.length} spawns`);
    for (let i = 0; i < map.spawns.length; i++) {
      for (let j = i + 1; j < map.spawns.length; j++) {
        const a = map.spawns[i]!, b = map.spawns[j]!;
        assert.ok(d2(a.x, a.y, b.x, b.y) >= EVAC.T1_SPAWN.MIN_SEP_PX * EVAC.T1_SPAWN.MIN_SEP_PX, `${key} seed ${seed}: spawns ${i}, ${j}`);
      }
    }
  }
});
