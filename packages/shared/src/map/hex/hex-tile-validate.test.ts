/**
 * validateTile catches what it must (docs/HEX_WORLD.md §6.8): one broken copy of a real s1a tile per
 * check — every error line validateTile can write, the per-set floods of the yard included (those run
 * with skipSets off) — and a guard that every error template in the validation part of map/hex/tile.ts
 * was produced by at least one case here, so a new check cannot land without its negative test.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SOLID } from "../../geometry.js";
import { EVAC, GATE, GEN, SITE_KINDS, TILE, type EdgeSlot } from "../../world-rules.js";
import { copyTileMap } from "../../testing/hex-map.js";
import { generateMap } from "../generate.js";
import { floodWalk, getWalkGrid } from "../query.js";
import { TERRAIN, type MapData, type MapRect } from "../types.js";
import { distSqPointPolyline } from "../util.js";
import { polylineCrossings, rectDist2 } from "./plan.js";
import { edgeToXY, hexDepth, hexGateCentre } from "./shape.js";
import { rimFloodError, validateTile } from "./tile.js";

const tile = (key: string) => {
  const [q, r] = key.split(",");
  return generateMap(`hex/s1a/${q}/${r}` as MapData["id"]);
};
/** T1 without a river (gates 0–4, home 5); T1 with a river; T2 (gates 0, 1, 4, 5; rim 2, 3); T3 (no extracts; rim 2, 3). */
const T1 = tile("1,0");
const T1R = tile("0,1");
const T2 = tile("2,0");
const T3 = tile("1,1");

type Pt = { x: number; y: number };
/** A MOVE|SHOT|SIGHT wall `half` px around a point (walls it off from the walk flood). */
const wall = (p: Pt, half: number): MapRect => ({ x: p.x - half, y: p.y - half, w: 2 * half, h: 2 * half, f: SOLID.ALL, k: "wall" });
/** Four thin walls: a closed square ring `half` px around a point (`k` of a set rect, flags SOLID.ALL). */
const ring = (p: Pt, half: number, k: MapRect["k"]): MapRect[] => [
  { x: p.x - half, y: p.y - half, w: 2 * half, h: 32, f: SOLID.ALL, k },
  { x: p.x - half, y: p.y + half - 32, w: 2 * half, h: 32, f: SOLID.ALL, k },
  { x: p.x - half, y: p.y - half, w: 32, h: 2 * half, f: SOLID.ALL, k },
  { x: p.x + half - 32, y: p.y - half, w: 32, h: 2 * half, f: SOLID.ALL, k },
];
const along = (slot: number, u: number, v: number) => edgeToXY(slot as EdgeSlot, u, v);
/** A three-point river around a point (no inner stretch: only the per-point clearances apply). */
const riverAt = (p: Pt) => [p.x - 40, p.y, p.x, p.y, p.x + 40, p.y];

interface Case {
  name: string;
  map: MapData;
  f: (m: MapData) => void;
  want: RegExp;
  /** The per-set floods of the yard too (skipSets off). */
  full?: boolean;
  expectZones?: number;
}

const G1 = T2.gates![1]!;
const P1 = T2.extracts.find((e) => e.kind === "paid")!;
const E1 = T1.extracts.find((e) => e.id === "E1")!;
const yard = T2.site!.rect;
const field = T2.site!.field;
const yardMid = { x: yard.x + yard.w / 2, y: yard.y + yard.h / 2 };
const oil = T2.site!.sets[1]!;
const pump = oil.anchors.find((a) => a.k === "pump")!;
const inYard = (q: Pt) => q.x >= yard.x && q.y >= yard.y && q.x < yard.x + yard.w && q.y < yard.y + yard.h;
const posts = (m: MapData) => m.npcPosts!;
const camps = T2.npcPosts!.filter((p) => p.kind === "road");
const homeRoad = T1.roads.find((r) => r.kind === "asphalt" && r.pts[0] === hexGateCentre(T1.edges!.find((e) => e.kind === "home")!.slot as EdgeSlot).x)!;
const g1Road = T2.roads.find((r) => r.pts[0] === G1.x && r.pts[1] === G1.y)!;
const e0 = T1.extracts.find((e) => e.id === "E0")!;
const nearE0 = T1.spawns.find((sp) => Math.hypot(sp.x - e0.x, sp.y - e0.y) < EVAC.T1_SPAWN.E0_CLEAR_PX + 1_500)!;
const RV = T1R;

/** Open ground of T2 far from roads and zones, outside the yard field: a road camp there is not "beside a road". */
const offRoad = ((): Pt => {
  for (let y = 1_024; y < TILE.SIZE; y += 256) {
    for (let x = 1_024; x < TILE.SIZE; x += 256) {
      if (hexDepth(x, y) < 1_500) continue;
      if (T2.roads.some((r) => distSqPointPolyline(x, y, r.pts) < 1_000 * 1_000)) continue;
      if (T2.zones.some((z) => rectDist2(z.rect, x, y) < 600 * 600)) continue;
      if (rectDist2(field, x, y) < 600 * 600) continue;
      return { x, y };
    }
  }
  throw new Error("no open ground off the roads on T2");
})();

/** A point of the yard field with open ground (unblocked walk cells) 400 px around and nothing of the idle set near. */
const openInField = ((): Pt => {
  const g = getWalkGrid(T2);
  const idle = T2.site!.sets[0]!;
  for (let y = field.y + 600; y < field.y + field.h - 600; y += 64) {
    for (let x = field.x + 600; x < field.x + field.w - 600; x += 64) {
      let open = true;
      for (let dy = -400; dy <= 400 && open; dy += g.cell) {
        for (let dx = -400; dx <= 400 && open; dx += g.cell) {
          if (g.blocked[Math.floor((y + dy) / g.cell) * g.cols + Math.floor((x + dx) / g.cell)]) open = false;
        }
      }
      if (!open) continue;
      if (idle.rects.some((r) => rectDist2(r, x, y) < 600 * 600)) continue;
      if (idle.circles.some((c) => Math.hypot(c.x - x, c.y - y) < c.r + 600)) continue;
      if (idle.anchors.some((a) => Math.hypot(a.x - x, a.y - y) < 600)) continue;
      return { x, y };
    }
  }
  throw new Error("no open ground in the T2 yard field");
})();

/** A T3 gate whose corridor end (v 1 600 px) is clear of zones, for the river's corridor case. */
const T3Gate = T3.gates!.find((g) => {
  const p = along(g.slot, 0, 1_600);
  return T3.zones.every((z) => rectDist2(z.rect, p.x, p.y) > 800 * 800);
})!;

const cases: Case[] = [
  // The tile itself, the flood start.
  { name: "not a hex tile", map: T2, f: (m) => delete m.shape, want: /^not a hex tile/ },
  { name: "shape", map: T2, f: (m) => (m.shape = { ...m.shape!, a: m.shape!.a - 1 }), want: /^shape is not TILE\.HEX$/ },
  { name: "no flood start", map: T3, f: (m) => (m.gates = []), want: /^no flood start$/ },
  // Gates and arrival points.
  { name: "gate count", map: T2, f: (m) => m.gates!.pop(), want: /^gates 3 ≠ gate edges 4$/ },
  { name: "gate unreachable", map: T2, f: (m) => m.rects.push(wall(along(G1.slot, 0, GATE.R / 2), 400)), want: /^gate 1 unreachable$/ },
  { name: "arrival count", map: T2, f: (m) => m.gates![0]!.arrivals.pop(), want: /arrival points \(want 16\)/ },
  { name: "arrival unreachable", map: T2, f: (m) => m.rects.push(wall(G1.arrivals[0]!, 200)), want: /^gate 1 arrival 0 unreachable$/ },
  { name: "arrivals apart", map: T2, f: (m) => (m.gates![1]!.arrivals[1] = { x: G1.arrivals[0]!.x + 10, y: G1.arrivals[0]!.y }), want: /^gate 1 arrivals 0,1 closer than 300$/ },
  { name: "arrival band", map: T2, f: (m) => (m.gates![0]!.arrivals[0] = along(T2.gates![0]!.slot, 0, GATE.ARRIVALS.V_MAX + 400)), want: /arrival [\d,]+ outside the band/ },
  {
    name: "arrival visibility",
    map: T2,
    f: (m) => {
      const a = G1.arrivals[0]!;
      m.gates![1]!.arrivals = Array.from({ length: 16 }, (_, i) => ({ x: a.x + (i % 4) * 24, y: a.y + Math.floor(i / 4) * 24 }));
    },
    want: /^gate 1: an arrival point sees 15 others$/,
  },
  // Extracts.
  { name: "T1 extract kinds", map: T1, f: (m) => (m.extracts[1]!.kind = "always"), want: /^T1 extracts always,always,early$/ },
  { name: "T2 extract kinds", map: T2, f: (m) => m.extracts.pop(), want: /^T2 extracts $/ },
  { name: "T3 extracts", map: T3, f: (m) => m.extracts.push({ ...E1 }), want: /^T3 has extracts$/ },
  { name: "extract count", map: T1, f: (m) => m.extracts.push({ ...E1, id: "E3" }), want: /^4 extracts$/ },
  { name: "extract unreachable", map: T1, f: (m) => m.rects.push(wall(E1, 400)), want: /^extract E1 unreachable$/ },
  { name: "E1 by a gate", map: T1, f: (m) => Object.assign(m.extracts[1]!, along(T1.gates![0]!.slot, 0, 1_500)), want: /^extract E1 within 2500 of gate 0$/ },
  { name: "paid exit by a gate", map: T2, f: (m) => Object.assign(m.extracts[0]!, along(G1.slot, 0, 2_500)), want: /^extract P1 within 3500 of gate 1$/ },
  { name: "E1 never closes", map: T1, f: (m) => delete m.extracts[1]!.closesAtMs, want: /^extract E1 closes at never \(want \d+\)$/ },
  { name: "E0 closes", map: T1, f: (m) => (m.extracts[0]!.closesAtMs = 1), want: /^extract E0 closes at 1 \(want never\)$/ },
  { name: "paid exit closes late", map: T2, f: (m) => (m.extracts[0]!.closesAtMs = TILE.CYCLE_MS), want: /^extract P1 closes at \d+ \(want \d+\)$/ },
  { name: "paid exit by the yard", map: T2, f: (m) => Object.assign(m.extracts[0]!, yardMid), want: /^paid exit too near the yard$/ },
  { name: "paid exit by the edge", map: T2, f: (m) => Object.assign(m.extracts[0]!, along(2, 0, 300)), want: /^paid exit too near the edge$/ },
  // Inside the hexagon, deep enough; reached.
  { name: "container depth", map: T2, f: (m) => (m.containers[0] = { ...m.containers[0]!, x: 60, y: 8_192 }), want: /^container 0 at 60,8192 within 64 px of the hex edge$/ },
  { name: "loot depth", map: T2, f: (m) => Object.assign(m.lootSpots[0]!, along(2, 0, 10)), want: /^loot 0 at [\d,]+ within 64 px of the hex edge$/ },
  { name: "patrol depth", map: T2, f: (m) => (posts(m)[0]!.patrol = [along(2, 0, 10)]), want: /^post 0 patrol at [\d,]+ within 64 px/ },
  { name: "boss guard depth", map: T2, f: (m) => (m.bosses[0]!.guards = [along(2, 0, 10)]), want: /^boss \w+ guard at [\d,]+ within 64 px/ },
  { name: "container unreachable", map: T2, f: (m) => m.rects.push(wall(T2.containers[0]!, 300)), want: /^container 0 unreachable$/ },
  { name: "loot unreachable", map: T2, f: (m) => m.rects.push(wall(T2.lootSpots[0]!, 200)), want: /^loot 0 unreachable$/ },
  { name: "post unreachable", map: T2, f: (m) => m.rects.push(wall(T2.npcPosts![0]!, 200)), want: /^post 0 unreachable$/ },
  { name: "boss unreachable", map: T2, f: (m) => m.rects.push(wall(T2.bosses[0]!, 400)), want: /^boss \w+ unreachable$/ },
  // Spawns.
  { name: "spawn by the yard", map: T2, f: (m) => m.spawns.push({ x: field.x + field.w / 2, y: field.y - 500, side: 0 }), want: /^spawn [\d,]+ within 3000 of the yard field$/ },
  { name: "T1 spawn count", map: T1, f: (m) => (m.spawns = m.spawns.slice(0, 10)), want: /^10 spawns \(min 24\)$/ },
  { name: "spawn band", map: T1, f: (m) => m.spawns.push({ x: TILE.HEX.CX, y: TILE.HEX.CY, side: 0 }), want: /^spawn [\d,]+ outside the band/ },
  { name: "spawns apart", map: T1, f: (m) => m.spawns.push({ ...T1.spawns[0]!, x: T1.spawns[0]!.x + 1 }), want: /^spawns [\d,]+ and [\d,]+ closer than 800$/ },
  { name: "spawn unreachable", map: T1, f: (m) => m.rects.push(wall(T1.spawns[0]!, 200)), want: /^spawn [\d,]+ unreachable$/ },
  { name: "spawn by a gate", map: T1, f: (m) => m.spawns.push({ ...along(T1.gates![0]!.slot, 600, 450), side: 0 }), want: /^spawn [\d,]+ near gate 0$/ },
  {
    name: "spawn by E0",
    map: T1,
    f: (m) => m.spawns.push({ ...nearE0, x: Math.round((nearE0.x + e0.x) / 2), y: Math.round((nearE0.y + e0.y) / 2) }),
    want: /^spawn [\d,]+ within 3000 of E0$/,
  },
  { name: "spawn on a porter road", map: T1, f: (m) => m.spawns.push({ x: homeRoad.pts[2]!, y: homeRoad.pts[3]!, side: 0 }), want: /^spawn [\d,]+ within 1000 of a porter road$/ },
  { name: "spawns on T2", map: T2, f: (m) => m.spawns.push({ x: TILE.HEX.CX, y: TILE.HEX.CY, side: 0 }), want: /^T2 has 1 spawns$/ },
  // MOVE solids: inside the hexagon, off the gate corridors (map and building sets).
  { name: "rect over the edge", map: T2, f: (m) => m.rects.push({ x: 8_000, y: 1_000, w: 400, h: 300, f: SOLID.ALL, k: "wall" }), want: /^map rect \d+ \(wall\) crosses the hex edge$/ },
  { name: "circle over the edge", map: T2, f: (m) => m.circles.push({ ...along(2, 0, 20), r: 60, f: SOLID.ALL, k: "rock" }), want: /^map circle \d+ \(rock\) crosses the hex edge$/ },
  { name: "rect in a corridor", map: T2, f: (m) => m.rects.push(wall(along(G1.slot, 0, 900), 30)), want: /^map rect \d+ \(wall\) in the corridor of gate 1$/ },
  { name: "circle in a corridor", map: T2, f: (m) => m.circles.push({ ...along(T2.gates![0]!.slot, 0, 900), r: 30, f: SOLID.ALL, k: "rock" }), want: /^map circle \d+ \(rock\) in the corridor of gate 0$/ },
  { name: "set rect in a corridor", map: T2, f: (m) => m.site!.sets[1]!.rects.push({ ...oil.rects[0]!, ...along(G1.slot, 0, 900), w: 60, h: 60 }), want: /^set oilfield rect \d+ \(\w+\) in the corridor of gate 1$/ },
  {
    name: "set circle over the edge",
    map: T2,
    f: (m) => m.site!.sets[1]!.circles.push({ ...along(2, 0, 20), r: 60, f: SOLID.ALL, k: "rock" }),
    want: /^set oilfield circle \d+ \(rock\) crosses the hex edge$/,
  },
  // Counts (TILE_SPOTS).
  { name: "containers of a tier", map: T2, f: (m) => (m.containers = m.containers.map((c) => (c.tier === 2 ? { ...c, tier: 3 } : c))), want: /^containers t2: 0 \(want \d+\)$/ },
  { name: "containers", map: T2, f: (m) => (m.containers = m.containers.concat(m.containers.slice(0, 40))), want: /^containers: \d+ \(want \d+\)$/ },
  { name: "loot spots", map: T2, f: (m) => (m.lootSpots = m.lootSpots.slice(30)), want: /^loot spots: \d+ \(want \d+\)$/ },
  { name: "safes", map: T2, f: (m) => (m.containers = m.containers.map((c) => (c.kind === "crate" ? { ...c, kind: "safe" } : c))), want: /^safes: \d+ \(want \d+\)$/ },
  { name: "container in the yard", map: T2, f: (m) => Object.assign(m.containers[0]!, { x: yardMid.x + 900, y: yardMid.y + 900 }), want: /^1 containers in the yard field$/ },
  { name: "loot in the yard", map: T2, f: (m) => Object.assign(m.lootSpots[0]!, { x: yardMid.x + 900, y: yardMid.y + 900 }), want: /^1 loot spots in the yard field$/ },
  // GATE.CLEAR.
  { name: "container by a gate", map: T2, f: (m) => Object.assign(m.containers[0]!, along(G1.slot, 0, 400)), want: /^a container within 600 of gate 1$/ },
  { name: "loot by a gate", map: T2, f: (m) => Object.assign(m.lootSpots[0]!, along(G1.slot, 0, 400)), want: /^a loot spot within 600 of gate 1$/ },
  { name: "zone by a gate", map: T2, f: (m) => (m.zones[0]!.rect = { x: G1.x - 200, y: G1.y - 200, w: 400, h: 400 }), want: /^a zone within 1000 of gate 1$/ },
  { name: "post by a gate", map: T2, f: (m) => Object.assign(posts(m)[0]!, along(G1.slot, 0, 1_000)), want: /^an NPC post within 1800 of gate 1$/ },
  { name: "yard by a gate", map: T2, f: (m) => (m.site!.rect = { ...yard, x: T2.gates![0]!.x - yard.w / 2, y: T2.gates![0]!.y + 1_000 }), want: /^the yard within 3500 of gate 0$/ },
  { name: "post by an arrival point", map: T2, f: (m) => Object.assign(posts(m)[0]!, { x: G1.arrivals[5]!.x + 100, y: G1.arrivals[5]!.y }), want: /^NPC post 0 within 1800 of an arrival point$/ },
  // Zones.
  { name: "zone count", map: T2, f: () => {}, expectZones: T2.zones.length + 1, want: /^\d+ zones \(recipe \d+\)$/ },
  { name: "zones apart", map: T2, f: (m) => (m.zones[1]!.rect = { ...T2.zones[0]!.rect }), want: /^zones z\d and z\d closer than \d+$/ },
  { name: "zone by the edge", map: T2, f: (m) => (m.zones[0]!.rect = { ...m.zones[0]!.rect, x: 400 }), want: /^zone z0 within [\d.]+ of the hex edge$/ },
  { name: "zone by the yard", map: T2, f: (m) => (m.zones[0]!.rect = { x: field.x - 300, y: field.y - 300, w: 400, h: 400 }), want: /^zone z0 within [\d.]+ of the yard field$/ },
  { name: "zone in a corridor", map: T2, f: (m) => (m.zones[0]!.rect = wall(along(G1.slot, 0, 1_000), 100)), want: /^zone z0 in the corridor of gate 1$/ },
  { name: "zone by an extract", map: T2, f: (m) => (m.zones[0]!.rect = { x: P1.x + P1.r + 100, y: P1.y - 100, w: 400, h: 400 }), want: /^zone z0 within 400 px of extract P1$/ },
  { name: "no boss point", map: T2, f: (m) => (m.bosses = []), want: /^no \w+ point$/ },
  { name: "no yard", map: T2, f: (m) => delete m.site, want: /^no yard$/ },
  { name: "locked rooms", map: T2, f: (m) => (m.buildings = []), want: /^0 locked rooms \(want 1\)$/ },
  // Roads.
  { name: "road width", map: T2, f: (m) => (m.roads = m.roads.map((r) => ({ ...r, width: r.width + 2 }))), want: /^a \w+ road \d+ px wide \(want \d+\)$/ },
  { name: "no home road", map: T1, f: (m) => (m.roads = m.roads.filter((r) => r.pts[0] !== homeRoad.pts[0] || r.pts[1] !== homeRoad.pts[1])), want: /^no road from the home edge 5$/ },
  {
    name: "road short of the hub",
    map: T2,
    f: (m) => {
      const r = m.roads.find((q) => q.pts[0] === g1Road.pts[0] && q.pts[1] === g1Road.pts[1])!;
      r.pts[r.pts.length - 1] = r.pts[r.pts.length - 1]! + 1_000;
    },
    want: /^the road from edge 1 does not reach the hub$/,
  },
  {
    name: "home road of dirt",
    map: T1,
    f: (m) => (m.roads = m.roads.map((r) => (r.pts[0] === homeRoad.pts[0] && r.pts[1] === homeRoad.pts[1] ? { ...r, kind: "dirt", width: GEN.ROAD_DIRT_PX } : r))),
    want: /^the road from edge 5 is dirt \(want asphalt\)$/,
  },
  { name: "roads into the yard", map: T2, f: (m) => (m.roads = m.roads.filter((r) => !m.gates!.some((q) => q.x === r.pts[0] && q.y === r.pts[1]))), want: /^0 gate roads into the yard/ },
  // The garrison, yard posts, road camps, post clearances, the class mix.
  { name: "garrison", map: T2, f: (m) => (m.npcPosts = posts(m).filter((p) => p.kind === "site")), want: /^garrison [\d.]+ \(NPC_TILE/ },
  { name: "yard posts", map: T2, f: (m) => (m.npcPosts = posts(m).filter((p) => p.kind !== "site")), want: /^0 yard posts \(GEN\.SITE_POSTS \d+\)$/ },
  { name: "road camp count", map: T2, f: (m) => (m.npcPosts = posts(m).filter((p) => p.id !== camps[0]!.id)), want: /^1 road camps \(GEN\.ROAD_CAMPS 2\)$/ },
  { name: "road camp off the road", map: T2, f: (m) => Object.assign(posts(m)[camps[0]!.id]!, offRoad), want: /^road camp \d+ is not beside a road$/ },
  {
    name: "road camp in a zone",
    map: T2,
    f: (m) => Object.assign(posts(m)[camps[0]!.id]!, { x: T2.zones[0]!.rect.x + 200, y: T2.zones[0]!.rect.y + 200 }),
    want: /^road camp \d+ within 256 of zone z0$/,
  },
  { name: "road camps apart", map: T2, f: (m) => Object.assign(posts(m)[camps[1]!.id]!, { x: camps[0]!.x + 300, y: camps[0]!.y }), want: /^road camps \d+ and \d+ closer than 900$/ },
  {
    name: "post by a spawn",
    map: T1,
    f: (m) => Object.assign(posts(m).find((p) => p.kind !== "bld")!, { x: T1.spawns[0]!.x + 400, y: T1.spawns[0]!.y }),
    want: /^NPC post \d+ \(\w+\) within 2500 of a spawn$/,
  },
  { name: "post by an extract", map: T2, f: (m) => Object.assign(posts(m)[0]!, { x: P1.x + 300, y: P1.y }), want: /^NPC post 0 \(\w+\) within 2000 of an extract$/ },
  { name: "post without a class", map: T2, f: (m) => delete posts(m)[0]!.cls, want: /^an NPC post without its class$/ },
  { name: "class mix", map: T2, f: (m) => posts(m).forEach((p) => (p.cls = "top")), want: /^[\d.]+ top NPCs \(NPC_TILE mix 0 % of/ },
  // The river.
  { name: "river of two points", map: RV, f: (m) => (m.river = m.river.slice(0, 4)), want: /^river with fewer than three points$/ },
  { name: "river mouth inland", map: RV, f: (m) => (m.river = [TILE.HEX.CX, TILE.HEX.CY + 100, ...m.river.slice(2)]), want: /^river mouth [\d,]+ not on the hex edge$/ },
  {
    name: "river mouth through a gate",
    map: RV,
    f: (m) => {
      const gm = along(RV.gates![0]!.slot, 600, 0);
      m.river = [gm.x, gm.y, ...m.river.slice(2)];
    },
    want: /^river mouth [\d,]+ through the middle of gate edge \d$/,
  },
  {
    name: "river along the edge",
    map: T3,
    f: (m) => (m.river = [along(2, -1_000, 0), along(2, -500, 100), along(2, 500, 100), along(2, 1_000, 0)].flatMap((p) => [p.x, p.y])),
    want: /^river runs along the hex edge at [\d,]+$/,
  },
  { name: "river by a gate", map: T3, f: (m) => (m.river = riverAt(along(T3.gates![0]!.slot, 0, 600))), want: /^river within 1500 of gate \d$/ },
  { name: "river banks in a corridor", map: T3, f: (m) => (m.river = riverAt(along(T3Gate.slot, 0, 1_600))), want: /^river banks in the corridor of gate \d$/ },
  { name: "river by the yard", map: T3, f: (m) => (m.river = riverAt({ x: T3.site!.rect.x + 1_000, y: T3.site!.rect.y + 1_000 })), want: /^river within 1500 of the yard$/ },
  {
    name: "river by a zone",
    map: T3,
    f: (m) => (m.river = riverAt({ x: T3.zones[0]!.rect.x + T3.zones[0]!.rect.w / 2, y: T3.zones[0]!.rect.y + T3.zones[0]!.rect.h / 2 })),
    want: /^river within 370 of zone z0$/,
  },
  { name: "river by an extract", map: T1, f: (m) => (m.river = riverAt(E1)), want: /^river within 900 of extract E1$/ },
  {
    name: "river without crossings",
    map: RV,
    f: (m) => {
      m.roads = m.roads.filter((r) => r.kind === "rail" || polylineCrossings(r.pts, m.river).length === 0);
      m.terrain = m.terrain.map((k) => ((k & 0x7f) === TERRAIN.SHALLOW ? TERRAIN.WATER : k));
    },
    want: /^river crossed 0 \+ 0 times/,
  },
  // The yard: field, ground, base, sets.
  { name: "yard field by the edge", map: T2, f: (m) => (m.site!.field = { ...field, x: 50 }), want: /^yard field too near the hex edge$/ },
  { name: "yard set order", map: T2, f: (m) => m.site!.sets.reverse(), want: /^yard sets out of SITE_KINDS order$/ },
  {
    name: "yard base covers",
    map: T2,
    f: (m) => {
      const bags = m.rects.filter((q) => q.k === "sandbags" && inYard(q));
      m.rects = m.rects.filter((q) => !bags.includes(q)).concat(bags.slice(1));
    },
    want: /^5 yard base covers \(GEN\.SITE_BASE\.COVERS 6\)$/,
  },
  { name: "yard cover flags", map: T2, f: (m) => (m.rects = m.rects.map((q) => (q.k === "sandbags" && inYard(q) ? { ...q, f: SOLID.MOVE } : q))), want: /^a yard base cover does not block MOVE\|SHOT$/ },
  {
    name: "fence passes",
    map: T2,
    f: (m) => {
      const r = yard;
      const sides = [[r.x + 32, r.y + 24, r.w - 64, 16], [r.x + 32, r.y + r.h - 40, r.w - 64, 16], [r.x + 24, r.y + 72, 16, r.h - 144], [r.x + r.w - 40, r.y + 72, 16, r.h - 144]] as const;
      m.rects.push(...sides.map(([x, y, w, h]) => ({ x, y, w, h, f: SOLID.ALL, k: "fence" as const })));
    },
    want: /^\d+ fence passes ≥ \d+ px/,
  },
  { name: "idle set covers", map: T2, f: (m) => (m.site!.sets[0] = { ...m.site!.sets[0]!, rects: [], circles: [] }), want: /^idle set: 0 covers/ },
  { name: "set islands apart", map: T2, f: (m) => m.site!.sets[1]!.rects.push({ ...oil.rects[0]!, x: oil.rects[0]!.x + oil.rects[0]!.w + 40 }), want: /^set oilfield: \d+ islands closer than 256 px$/ },
  { name: "set anchors", map: T2, f: (m) => (m.site!.sets[1]!.anchors = oil.anchors.filter((a) => a.k !== "pump")), want: /^set oilfield: 0 pump anchors \(want 1\)$/ },
  { name: "set anchor depth", map: T2, f: (m) => (m.site!.sets[2]!.anchors[0] = { ...m.site!.sets[2]!.anchors[0]!, ...along(2, 0, 10) }), want: /^set waterworks anchor \w+ near the hex edge$/ },
  { name: "set island too large", map: T2, f: (m) => m.site!.sets[1]!.rects.push({ ...oil.rects[0]!, w: 300, h: 300 }), want: /^set oilfield: an island 300×300$/ },
  { name: "set round island too large", map: T2, f: (m) => m.site!.sets[1]!.circles.push({ ...yardMid, r: 200, f: SOLID.ALL, k: "rock" }), want: /^set oilfield: an island r 200$/ },
  { name: "set anchor unreachable (runtime check)", map: T2, f: (m) => m.rects.push(wall(pump, 300)), want: /^set oilfield: anchor pump unreachable$/ },
  { name: "set anchor walled off by its set", map: T2, full: true, f: (m) => m.site!.sets[1]!.rects.push(...ring(pump, 400, oil.rects[0]!.k)), want: /^set oilfield: anchor pump at [\d,]+ unreachable$/ },
  {
    name: "set cuts off the yard",
    map: T2,
    full: true,
    f: (m) => m.site!.sets[0]!.rects.push(...ring(openInField, 300, T2.site!.sets[0]!.rects[0]?.k ?? "crate")),
    want: /^set idle cuts off \d+ reached cells$/,
  },
  {
    // The pre-review flags: a cover a body could walk into and stand inside, out of reach of every bullet.
    name: "gate cover without MOVE",
    map: T2,
    f: (m) => {
      const cv = G1.covers[0]!;
      const i = m.circles.findIndex((c) => c.x === cv.x && c.y === cv.y);
      m.circles[i] = { ...m.circles[i]!, f: SOLID.VAULT | SOLID.SHOT };
    },
    want: /^gate 1 cover 0 is not in the map with MOVE\|VAULT\|SHOT$/,
  },
  {
    name: "arrival point under a set",
    map: T2,
    f: (m) => {
      const a = G1.arrivals[0]!;
      m.site!.sets[SITE_KINDS.indexOf("convoy")]!.rects.push({ x: a.x - 56, y: a.y - 112, w: 112, h: 224, f: SOLID.MOVE | SOLID.SHOT, k: "car" });
    },
    want: /^gate \d arrival 0 under the convoy set$/,
  },
  {
    // The convoy's wrecks stand along its path, gate to gate: the check covers the whole tile, not the field.
    name: "convoy wrecks cut off ground outside the yard",
    map: T2,
    full: true,
    f: (m) => m.site!.sets[SITE_KINDS.indexOf("convoy")]!.rects.push(...ring(offRoad, 300, "car")),
    want: /^set convoy cuts off \d+ reached cells$/,
  },
  {
    name: "convoy path walled off",
    map: T2,
    f: (m) => {
      const p = T2.site!.convoyPath;
      const i = 2 * Math.floor(p.length / 4);
      m.rects.push(wall({ x: p[i]!, y: p[i + 1]! }, 600));
    },
    want: /^convoy path unreachable at [\d,]+$/,
  },
];

/** Every error line the cases produced (the template guard below reads it). */
const produced: string[] = [];

test("validateTile: the s1a tiles under test are clean, the yard sets flooded too", () => {
  for (const m of [T1, T1R, T2, T3]) assert.deepEqual(validateTile(m).errors, [], m.id);
});

for (const c of cases) {
  test(`validateTile catches: ${c.name}`, () => {
    const m = copyTileMap(c.map);
    c.f(m);
    const errors = validateTile(m, { skipSets: c.full !== true, ...(c.expectZones !== undefined ? { expectZones: c.expectZones } : {}) }).errors;
    produced.push(...errors);
    assert.ok(errors.some((e) => c.want.test(e)), `${c.name}: want ${c.want} in ${errors.join(" | ") || "(no errors)"}`);
  });
}

test("validateTile catches: a flood that leaks out of the hexagon (HEX_BOUND keeps real floods in)", () => {
  const g = getWalkGrid(T2);
  const start = along(T2.gates![0]!.slot, 0, GATE.ARRIVALS.V_MIN);
  assert.equal(rimFloodError(g, floodWalk(g, start.x, start.y)), null);
  const leak = new Uint8Array(g.cols * g.rows);
  leak[g.cols + 1] = 1;
  const e = rimFloodError(g, leak);
  assert.equal(e, `flood reaches the rim at ${g.cell * 1.5},${g.cell * 1.5}`);
  produced.push(e!);
});

test("validateTile: every error template of map/hex/tile.ts has a negative case above (HW §6.8)", () => {
  const src = readFileSync(fileURLToPath(new URL("./tile.ts", import.meta.url)), "utf8");
  const from = src.indexOf("// ---------------------------------------------------------------- validateTile");
  const to = src.indexOf("// ---------------------------------------------------------------- world meta");
  assert.ok(from > 0 && to > from, "tile.ts: the validateTile section markers moved");
  const part = src.slice(from, to);
  // Errors pushed from a variable must be listed here with where their text comes from.
  const indirect = new Set(["rim"]);
  const pushes = [...part.matchAll(/errors\.push\(([^`"][^)]*)\)/g)].map((m) => m[1]!.trim());
  assert.deepEqual(pushes.filter((p) => !indirect.has(p)), [], "an error pushed from a variable: give its template a negative case and list it");
  const literal = /(errors\.push\(|bad = |errors: \[(?:\.\.\.errors, )?|return )(`[^`]*`|"[^"]*")/g;
  const templates = [...part.matchAll(literal)].map((m) => ({ text: m[2]!.slice(1, -1), river: m[1] === "bad = " })).filter((t) => t.text !== "");
  assert.ok(templates.length >= 100, `${templates.length} templates found`);
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const missing: string[] = [];
  for (const t of templates) {
    const body = t.text.split(/\$\{[^}]*\}/).map(esc).join(".*?");
    const re = new RegExp(`^${t.river ? "river " : ""}${body}$`);
    if (!produced.some((e) => re.test(e))) missing.push(t.text);
  }
  assert.deepEqual(missing, [], "validateTile errors without a negative case");
});
