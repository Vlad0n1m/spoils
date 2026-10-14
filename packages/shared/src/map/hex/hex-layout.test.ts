import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { WORLD } from "../../constants.js";
import { canonicalJson, RULES_BOOK, rulesCanonicalJson } from "../../rules-book.js";
import { EDGE_SLOTS, GATE, OPEN_LEVEL, TILE, tileSeatCap, type EdgeSlot, type OpenLevel } from "../../world-rules.js";
import {
  HEX_ORIGIN, hexDistance, hexMapId, hexRing, isLobby, neighborOf, oppositeSlot, parseHexMapId, parseTileKey, rotate120, slotBetween, slotDir,
  tileCentrePx, tileCornersPx, tileKey,
} from "./coords.js";
import {
  gateHops, gateNeighbours, hexLayout, HEX_LAYOUT_IDS, HEX_LAYOUTS, layoutTile, SECTORS, tilesConnected, type HexTile,
} from "./layout.js";
import {
  lobbyEntryTiles, openLevelAt, openLevelChangedAt, openLevelOverrideAllowed, openSeatCap, openSeatFill, openTiles, recalcOpenLevel,
  rushRaise, rushRaiseDue, tileOpenState, tilesAtLevel, type FillSample, type OpenLevelSource,
} from "./open-level.js";
import {
  autoPickOk, gateArrivalsOpen, lobbyEntryOpen, msToWipe, phaseOffsetMs, tileClockMs, tileCycleAt, tileCycleNow, tileCycleOf, tilePhase,
  tileRoomsAt,
} from "./schedule.js";

const MIN = 60_000;
const L = hexLayout();
const tile = (k: string): HexTile => L.byKey.get(k)!;

/** HW §2.3 table, copied: orbit, ring, tier, biome; sector A, B, C — "q,r name · phase". */
const HW_TABLE: ReadonlyArray<[number, number, number, string, [string, string, number][]]> = [
  [1, 1, 1, "farmland", [["1,0", "Mill Creek", 2], ["-1,1", "Larkspur", 3], ["0,-1", "Northgate Fields", 4]]],
  [2, 1, 1, "steppe", [["1,-1", "Copper Hollow", 6], ["0,1", "Southwind", 5], ["-1,0", "Old Pike", 7]]],
  [3, 2, 2, "badlands", [["2,0", "Saltmarsh", 4], ["-2,2", "Cinder Flats", 6], ["0,-2", "Ridgeback", 8]]],
  [4, 2, 2, "forest", [["2,-2", "Ironwood", 3], ["0,2", "Fernwood", 1], ["-2,0", "Greywater", 5]]],
  [5, 2, 2, "steppe", [["2,-1", "Dustbowl", 8], ["-1,2", "Brimstone Gap", 8], ["-1,-1", "Kestrel Ridge", 2]]],
  [6, 2, 3, "badlands", [["1,-2", "Blackrock", 1], ["1,1", "Hollow Sands", 7], ["-2,1", "Stormbreak", 1]]],
  [7, 3, 3, "industrial", [["3,-3", "Rustmoor", 0], ["0,3", "Bonefield", 6], ["-3,0", "Frostline", 3]]],
  [8, 3, 4, "industrial", [["3,-2", "The Furnace", 5], ["-1,3", "Deadlight", 4], ["-2,-1", "Black Pylon", 0]]],
  [9, 3, 3, "forest", [["3,-1", "Ashfall", 1], ["-2,3", "Gallows Pass", 2], ["-1,-2", "Vanta Wood", 6]]],
];

// ---------------------------------------------------------------- coords

test("hex coords: directions, distance, rotation, keys and map ids (HW §2.2)", () => {
  assert.deepEqual(EDGE_SLOTS.map((s) => slotDir(s)), [
    { q: 0, r: -1 }, { q: 1, r: -1 }, { q: 1, r: 0 }, { q: 0, r: 1 }, { q: -1, r: 1 }, { q: -1, r: 0 },
  ]);
  for (const s of EDGE_SLOTS) {
    const o = oppositeSlot(s);
    assert.equal(o, (s + 3) % 6);
    assert.equal(slotDir(s).q + slotDir(o).q, 0);
    assert.equal(slotDir(s).r + slotDir(o).r, 0);
    const n = neighborOf({ q: 2, r: -1 }, s);
    assert.equal(hexDistance(n, { q: 2, r: -1 }), 1);
    assert.equal(slotBetween({ q: 2, r: -1 }, n), s);
    assert.equal(slotBetween(n, { q: 2, r: -1 }), o);
  }
  assert.equal(slotBetween({ q: 0, r: 0 }, { q: 2, r: 0 }), null);
  assert.equal(hexDistance({ q: 3, r: -3 }), 3);
  assert.equal(hexDistance({ q: -1, r: -2 }, { q: 1, r: 1 }), 5);
  // Three 120° turns are the identity; a turn keeps the ring.
  for (const t of L.tiles) {
    const r1 = rotate120(t);
    assert.equal(hexDistance(r1), t.ring);
    assert.deepEqual(rotate120(rotate120(r1)), { q: t.q, r: t.r });
  }
  assert.equal(tileKey(-2, 3), "-2,3");
  assert.deepEqual(parseTileKey("-2,3"), { q: -2, r: 3 });
  for (const bad of ["-0,1", "1, 0", "1,0,", "100,1", "a,b", ""]) assert.equal(parseTileKey(bad), null, bad);
  assert.equal(hexMapId("s1a", -2, 3), "hex/s1a/-2/3");
  assert.deepEqual(parseHexMapId("hex/s1a/-2/3"), { layoutId: "s1a", q: -2, r: 3 });
  for (const bad of ["steppe", "hex/s1a/2", "hex/s1a/-0/1", "hex/S1A/1/0", "hex/s1a/1/0/"]) assert.equal(parseHexMapId(bad), null, bad);
  for (const t of L.tiles) assert.match(t.mapId, new RegExp(TILE.MAP_ID_RE));
});

test("hex coords: in the world frame gate e of a tile is gate (e + 3) % 6 of its neighbour", () => {
  for (const t of [{ q: 0, r: 0 }, ...L.tiles]) {
    const c = tileCentrePx(t);
    for (const e of TILE.EDGES) {
      const n = neighborOf(t, e.slot as EdgeSlot);
      const nc = tileCentrePx(n);
      const o = TILE.EDGES[oppositeSlot(e.slot as EdgeSlot)];
      assert.equal(c.x + e.gateX - TILE.HEX.CX, nc.x + o.gateX - TILE.HEX.CX, `${t.q},${t.r} slot ${e.slot} x`);
      assert.equal(c.y + e.gateY - TILE.HEX.CY, nc.y + o.gateY - TILE.HEX.CY, `${t.q},${t.r} slot ${e.slot} y`);
    }
    // Corners are shared too: corner k of a tile (the clockwise end of edge k) is corner (k + 2) % 6 of
    // the neighbour behind edge k and corner (k + 4) % 6 of the one behind edge k + 1.
    const corners = tileCornersPx(t);
    for (let k = 0; k < 6; k++) {
      assert.deepEqual(corners[k], tileCornersPx(neighborOf(t, k as EdgeSlot))[(k + 2) % 6]);
      assert.deepEqual(corners[k], tileCornersPx(neighborOf(t, ((k + 1) % 6) as EdgeSlot))[(k + 4) % 6]);
    }
  }
});

// ---------------------------------------------------------------- layout s1a

test("hex layout s1a: the HW §2.3 table — 27 tiles, tiers, biomes, names, sectors, phases", () => {
  assert.deepEqual(HEX_LAYOUT_IDS, [TILE.LAYOUT_ID]);
  assert.equal(L.id, TILE.LAYOUT_ID);
  assert.equal(L.orbits, 9);
  assert.equal(L.tiles.length, 27);
  assert.throws(() => hexLayout("s9z"), /unknown hex layout/);
  assert.equal(hexLayout(), L);
  const byTier = [1, 2, 3, 4].map((tier) => L.tiles.filter((t) => t.tier === tier).length);
  assert.deepEqual(byTier, [6, 9, 9, 3]);
  for (const [orbit, ring, tier, biome, row] of HW_TABLE) {
    row.forEach(([key, name, phase], i) => {
      const t = tile(key);
      assert.ok(t, key);
      assert.deepEqual([t.orbit, t.ring, t.tier, t.biome, t.name, t.sector, t.phase], [orbit, ring, tier, biome, name, "ABC"[i], phase], key);
      assert.equal(t.phase, tilePhase(t.q, t.r));
      assert.equal(t.mapId, `hex/${TILE.LAYOUT_ID}/${t.q}/${t.r}`);
    });
  }
  assert.equal(new Set(L.tiles.map((t) => t.name)).size, 27);
});

test("hex layout s1a: the layout data is in the rules book — a tier, biome or name swap changes the Rules hash", () => {
  assert.equal(RULES_BOOK.world.HEX_LAYOUTS, HEX_LAYOUTS);
  assert.equal(RULES_BOOK.world.HEX_LAYOUT_IDS, HEX_LAYOUT_IDS);
  // hexLayout() is built from exactly these rows: every tile's tier, biome, name, orbit and sector.
  const rows = HEX_LAYOUTS[TILE.LAYOUT_ID]!;
  assert.equal(rows.length, L.orbits);
  let n = 0;
  for (const row of rows) {
    row.tiles.forEach(({ q, r, name }, i) => {
      const t = tile(`${q},${r}`);
      assert.deepEqual([t.orbit, t.tier, t.biome, t.name, t.sector], [row.orbit, row.tier, row.biome, name, "ABC"[i]], t.key);
      n++;
    });
  }
  assert.equal(n, L.tiles.length);
  // The canonical JSON of the world part (the Rules hash input) carries every tile and moves with a tier swap.
  const world = rulesCanonicalJson("world");
  for (const t of L.tiles) assert.ok(world.includes(`"name":${JSON.stringify(t.name)},"q":${t.q},"r":${t.r}`), t.name);
  const swapTier = (orbit: number, tier: number) => (orbit === 3 ? 3 : orbit === 6 ? 2 : tier);
  const swapped = rows.map((row) => ({ ...row, tier: swapTier(row.orbit, row.tier) }));
  assert.equal(canonicalJson({ ...RULES_BOOK.world, HEX_LAYOUTS: { [TILE.LAYOUT_ID]: rows } }), world);
  assert.notEqual(canonicalJson({ ...RULES_BOOK.world, HEX_LAYOUTS: { [TILE.LAYOUT_ID]: swapped } }), world);
});

test("hex layout s1a: lookups — HEX_ORIGIN and the lobby, hexRing, SECTORS, layoutTile, gateNeighbours", () => {
  // The lobby "Camp" at the origin: ring 0, not a tile; its six neighbours are the T1 tiles, each with its home edge back to it.
  assert.deepEqual(HEX_ORIGIN, { q: 0, r: 0 });
  assert.ok(Object.isFrozen(HEX_ORIGIN));
  assert.equal(isLobby(HEX_ORIGIN), true);
  assert.equal(isLobby({ q: 1, r: 0 }), false);
  assert.equal(isLobby({ q: 1, r: -1 }), false);
  assert.equal(hexRing(HEX_ORIGIN), 0);
  assert.equal(hexRing({ q: 3, r: -3 }), 3);
  assert.equal(hexRing({ q: -2, r: -1 }), 3);
  assert.equal(layoutTile(L, tileKey(HEX_ORIGIN.q, HEX_ORIGIN.r)), null, "the lobby is no tile");
  for (const t of L.tiles) {
    assert.equal(isLobby(t), false, t.key);
    assert.equal(hexRing(t), t.ring, t.key);
    assert.equal(hexRing(t), hexDistance(t, HEX_ORIGIN));
  }
  for (const s of EDGE_SLOTS) {
    const n = neighborOf(HEX_ORIGIN, s);
    const t = layoutTile(L, tileKey(n.q, n.r));
    assert.ok(t, `lobby neighbour ${s}`);
    assert.equal(t.tier, 1);
    assert.equal(t.homeSlot, oppositeSlot(s));
    assert.equal(isLobby(neighborOf(t, t.homeSlot!)), true);
  }
  // Sectors A, B, C: the column of a tile in its orbit row (HW §2.3 table order).
  assert.deepEqual(SECTORS, ["A", "B", "C"]);
  assert.deepEqual(Object.keys(L.sectors), [...SECTORS]);
  for (const [i, row] of HEX_LAYOUTS.s1a!.entries()) {
    row.tiles.forEach((rt, col) => assert.equal(tile(tileKey(rt.q, rt.r)).sector, SECTORS[col], `orbit ${i + 1} column ${col}`));
  }
  // layoutTile: the same object as byKey; null for the lobby, keys outside the world and malformed keys.
  assert.equal(layoutTile(L, "1,0"), L.byKey.get("1,0"));
  assert.equal(layoutTile(L, "1,0")?.name, "Mill Creek");
  assert.equal(layoutTile(L, "-2,-1")?.name, "Black Pylon");
  for (const k of ["4,0", "0,-4", " 1,0", "1, 0", "", "x"]) assert.equal(layoutTile(L, k), null, JSON.stringify(k));
  // gateNeighbours: the tiles behind the gates, by slot; mutual; nothing for unknown keys.
  assert.deepEqual(gateNeighbours(L, "1,0"), ["1,-1", "2,-1", "2,0", "1,1", "0,1"], "Mill Creek: NW is home");
  assert.deepEqual(gateNeighbours(L, "3,-3"), ["3,-2", "2,-2"], "Rustmoor, a ring-3 corner: S and SW only, four rims");
  for (const t of L.tiles) {
    const ns = gateNeighbours(L, t.key);
    assert.deepEqual(ns, t.gateSlots.map((s) => tileKey(neighborOf(t, s).q, neighborOf(t, s).r)), t.key);
    for (const n of ns) {
      assert.ok(L.byKey.has(n));
      assert.ok(gateNeighbours(L, n).includes(t.key), `${t.key} ↔ ${n}`);
    }
  }
  assert.deepEqual(gateNeighbours(L, "0,0"), []);
  assert.deepEqual(gateNeighbours(L, "nope"), []);
});

test("hex layout s1a: symmetric under the 120° rotation; orbits; three disjoint connected sectors", () => {
  for (const t of L.tiles) {
    const r = rotate120(t);
    const u = tile(tileKey(r.q, r.r));
    assert.ok(u, `rotation of ${t.key}`);
    assert.equal(u.orbit, t.orbit);
    assert.equal(u.tier, t.tier);
    assert.equal(u.biome, t.biome);
    assert.equal(u.sector, ({ A: "B", B: "C", C: "A" } as const)[t.sector]);
    // Edges rotate with the tile: slot s becomes slot s + 2 (two 60° steps).
    for (const e of t.edges) assert.equal(u.edges[(e.slot + 2) % 6]!.kind, e.kind, `${t.key} slot ${e.slot}`);
  }
  const all = new Set<string>();
  for (const s of ["A", "B", "C"] as const) {
    const keys = L.sectors[s];
    for (const k of keys) {
      assert.ok(!all.has(k), `${k} in two sectors`);
      all.add(k);
    }
    assert.equal(keys.length, 9);
    assert.equal(new Set(keys.map((k) => tile(k).orbit)).size, 9, `sector ${s}: one tile of every orbit`);
    assert.deepEqual([1, 2, 3, 4].map((tier) => keys.filter((k) => tile(k).tier === tier).length), [2, 3, 3, 1], `sector ${s}`);
    assert.ok(tilesConnected(L, keys), `sector ${s} connected`);
    // Inside its sector every tile reaches a T1 in ≤ 2 crossings and a T2 in ≤ 1.
    const set = new Set(keys);
    const toT1 = gateHops(L, (t) => t.tier === 1, set);
    const toT2 = gateHops(L, (t) => t.tier === 2, set);
    for (const k of keys) {
      assert.ok(toT1.get(k)! <= 2, `${k} → T1`);
      assert.ok(toT2.get(k)! <= 1, `${k} → T2`);
    }
  }
  assert.equal(all.size, 27);
});

test("hex layout s1a: edges — T1 home + 5 gates; gates per tier; rims; gates are mutual (HW §2.2–§2.3)", () => {
  for (const t of L.tiles) {
    assert.equal(t.edges.length, 6);
    for (const e of t.edges) {
      const n = neighborOf(t, e.slot);
      if (e.kind === "gate") {
        assert.equal(e.to, tileKey(n.q, n.r));
        const back = tile(e.to!).edges[oppositeSlot(e.slot)]!;
        assert.equal(back.kind, "gate");
        assert.equal(back.to, t.key);
      } else if (e.kind === "home") {
        assert.deepEqual([n.q, n.r], [0, 0]);
        assert.equal(t.tier, 1);
      } else {
        assert.equal(L.byKey.has(tileKey(n.q, n.r)), false);
        assert.ok(n.q !== 0 || n.r !== 0);
      }
    }
    assert.deepEqual(t.gateSlots, t.edges.filter((e) => e.kind === "gate").map((e) => e.slot));
  }
  for (const t of L.tiles.filter((x) => x.tier === 1)) {
    assert.notEqual(t.homeSlot, null);
    assert.equal(t.edges.filter((e) => e.kind === "home").length, 1);
    const to = t.gateSlots.map((s) => tile(t.edges[s]!.to!));
    assert.equal(to.length, 5);
    assert.equal(to.filter((n) => n.tier === 1).length, 2);
    assert.equal(to.filter((n) => n.tier === 2).length, 2);
    assert.equal(to.filter((n) => n.tier === 3 && n.ring === 2).length, 1);
  }
  const gates = (orbit: number) => [...new Set(L.tiles.filter((t) => t.orbit === orbit).map((t) => t.gateSlots.length))];
  assert.deepEqual(gates(3), [4]);
  assert.deepEqual(gates(4), [5]);
  assert.deepEqual(gates(5), [6]);
  for (const t of L.tiles) {
    if (t.tier !== 1) assert.equal(t.homeSlot, null);
    if (t.tier === 3) assert.ok(t.gateSlots.length >= 2 && t.gateSlots.length <= 4, t.key);
    if (t.tier === 4) {
      assert.equal(t.gateSlots.length, 4, t.key);
      // Each T4 borders two T2 and two T3.
      const to = t.gateSlots.map((s) => tile(t.edges[s]!.to!).tier).sort();
      assert.deepEqual(to, [2, 2, 3, 3], t.key);
    }
  }
});

test("hex layout s1a: rings — ring 2 is 9 T2 + 3 T3; ring 3 is three runs T3–T4–T3 (9 of 18)", () => {
  const ring = (n: number) => L.tiles.filter((t) => t.ring === n);
  assert.deepEqual([1, 2, 3].map((n) => ring(n).length), [6, 12, 9]);
  assert.equal(ring(2).filter((t) => t.tier === 2).length, 9);
  assert.equal(ring(2).filter((t) => t.tier === 3).length, 3);
  // Walk ring 3 (18 places) in order: tiers or "-" for an empty place.
  const walk: string[] = [];
  let p = { q: 3, r: -3 };
  for (const s of [3, 4, 5, 0, 1, 2] as EdgeSlot[]) {
    for (let i = 0; i < 3; i++) {
      walk.push(L.byKey.get(tileKey(p.q, p.r))?.tier.toString() ?? "-");
      p = neighborOf(p, s);
    }
  }
  assert.equal(walk.length, 18);
  // Rotate the walk so it starts at an empty place, then read the runs.
  const start = walk.indexOf("-");
  const runs = [...walk.slice(start), ...walk.slice(0, start)].join("").split("-").filter(Boolean);
  assert.deepEqual(runs, ["343", "343", "343"]);
});

test("hex layout s1a: the shared layout and its data are frozen — a write cannot reshape the world for every room", () => {
  // The review probe: hexLayout() is memoised per process, and `tile.edges[0].kind = "sealed"` stuck for every caller.
  const t = L.tiles[0]!;
  const e = t.edges[0]!;
  assert.throws(() => {
    (e as { kind: string }).kind = "sealed";
  }, TypeError);
  assert.throws(() => {
    (t as { phase: number }).phase = 0;
  }, TypeError);
  assert.throws(() => (L.tiles as HexTile[]).push(t), TypeError);
  assert.throws(() => (L.sectors.A as string[]).push("9,9"), TypeError);
  assert.throws(() => (t.gateSlots as EdgeSlot[]).pop(), TypeError);
  const row0 = HEX_LAYOUTS[TILE.LAYOUT_ID]![0]!;
  assert.throws(() => {
    (row0 as { tier: number }).tier = 4;
  }, TypeError);
  assert.throws(() => {
    (row0.tiles[0] as { name: string }).name = "X";
  }, TypeError);
  assert.equal(hexLayout().tiles[0]!.edges[0]!.kind, e.kind);
});

// ---------------------------------------------------------------- schedule

test("hex schedule: phases, cycles on the UTC grid of the engine, room life (HW §3.2)", () => {
  assert.equal(TILE.PHASES * TILE.PHASE_STEP_MS, TILE.CYCLE_MS);
  // ≤ 4 tiles in one phase (phases 1 and 6), so wipe reports are spread out.
  const perPhase = Array.from({ length: TILE.PHASES }, (_, ph) => L.tiles.filter((t) => t.phase === ph).length);
  assert.ok(Math.max(...perPhase) <= 4);
  assert.deepEqual(perPhase.flatMap((n, ph) => (n === 4 ? [ph] : [])), [1, 6]);
  // Phase 0 is the engine's grid: cycle k wipes at (k + 1) · WORLD.CYCLE_MS, the same epoch.
  const k = 640_000;
  assert.equal(tileCycleOf(0, k).wipeAt, (k + 1) * WORLD.CYCLE_MS);
  for (const ph of [0, 3, 8]) {
    const c = tileCycleOf(ph, k);
    assert.equal(c.startsAt, k * TILE.CYCLE_MS + ph * TILE.PHASE_STEP_MS);
    assert.equal(c.wipeAt - c.startsAt, TILE.CYCLE_MS);
    assert.equal(c.startsAt - c.prewarmAt, TILE.PREWARM_MS);
    assert.equal(c.wipeAt - c.lobbyCloseAt, TILE.LOBBY_ENTRY_CLOSE_MS);
    assert.equal(c.wipeAt - c.gateCloseAt, GATE.CLOSE_MS);
    assert.equal(c.hardStopAt - c.wipeAt, TILE.HARD_STOP_MS);
    // tileCycleAt: the cycle runs on [startsAt, wipeAt); at the wipe the next one runs.
    assert.equal(tileCycleAt(ph, c.startsAt), k);
    assert.equal(tileCycleAt(ph, c.wipeAt - 1), k);
    assert.equal(tileCycleAt(ph, c.wipeAt), k + 1);
    assert.equal(tileCycleAt(ph, c.startsAt - 1), k - 1);
    assert.equal(msToWipe(ph, c.startsAt), TILE.CYCLE_MS);
    assert.equal(msToWipe(ph, c.wipeAt - 1), 1);
    assert.equal(tileClockMs(ph, c.startsAt + 1_234), 1_234);
    assert.deepEqual(tileCycleNow(ph, c.startsAt + 1), c);
    // Lobby entry, gate arrivals and Auto by the time left.
    assert.equal(lobbyEntryOpen(ph, c.lobbyCloseAt - 1), true);
    assert.equal(lobbyEntryOpen(ph, c.lobbyCloseAt), false);
    assert.equal(gateArrivalsOpen(ph, c.gateCloseAt - 1), true);
    assert.equal(gateArrivalsOpen(ph, c.gateCloseAt), false);
    assert.equal(autoPickOk(ph, c.wipeAt - TILE.AUTO_PICK_MIN_LEFT_MS), true);
    assert.equal(autoPickOk(ph, c.wipeAt - TILE.AUTO_PICK_MIN_LEFT_MS + 1), false);
    // Rooms: one normally, two around a wipe (the old one stops, the next is up).
    assert.deepEqual(tileRoomsAt(ph, c.startsAt + 10 * MIN).map((x) => x.cycle), [k]);
    assert.deepEqual(tileRoomsAt(ph, c.wipeAt - TILE.PREWARM_MS).map((x) => x.cycle), [k, k + 1]);
    assert.deepEqual(tileRoomsAt(ph, c.wipeAt + TILE.HARD_STOP_MS - 1).map((x) => x.cycle), [k, k + 1]);
    assert.deepEqual(tileRoomsAt(ph, c.wipeAt + TILE.HARD_STOP_MS).map((x) => x.cycle), [k + 1]);
  }
  // A room times itself by its own cycle: msToWipe / tileClockMs follow the RUNNING cycle, which in the
  // next room's prewarm is still the old one and in the old room's hard stop is already the new one.
  const c = tileCycleOf(3, k);
  const next = tileCycleOf(3, k + 1);
  assert.equal(msToWipe(3, next.prewarmAt), TILE.PREWARM_MS, "the old cycle's wipe, not the new room's");
  assert.equal(next.wipeAt - next.prewarmAt, TILE.CYCLE_MS + TILE.PREWARM_MS);
  assert.equal(tileClockMs(3, c.wipeAt + 1_000), 1_000, "the new cycle's clock during the old room's hard stop");
  assert.equal(c.wipeAt + 1_000 - c.startsAt, TILE.CYCLE_MS + 1_000);
  // Negative and odd phases normalise; a negative clock still floors.
  assert.equal(tilePhase(-1, 0), 7);
  assert.equal(tileCycleAt(0, -1), -1);
});

test("hex schedule: phaseOffsetMs — phase slot × PHASE_STEP_MS, wrapped into 0..PHASES − 1", () => {
  assert.equal(phaseOffsetMs(0), 0);
  assert.equal(phaseOffsetMs(1), TILE.PHASE_STEP_MS);
  assert.equal(phaseOffsetMs(TILE.PHASES - 1), (TILE.PHASES - 1) * TILE.PHASE_STEP_MS);
  assert.ok(phaseOffsetMs(TILE.PHASES - 1) < TILE.CYCLE_MS, "every phase starts inside one cycle");
  assert.equal(phaseOffsetMs(TILE.PHASES), 0, "wraps");
  assert.equal(phaseOffsetMs(TILE.PHASES + 2), 2 * TILE.PHASE_STEP_MS);
  assert.equal(phaseOffsetMs(-1), (TILE.PHASES - 1) * TILE.PHASE_STEP_MS);
  assert.equal(phaseOffsetMs(2.7), 2 * TILE.PHASE_STEP_MS, "a fractional phase is floored");
  for (const t of L.tiles) {
    assert.equal(tileCycleOf(t.phase, 0).startsAt, phaseOffsetMs(t.phase), t.key);
    assert.equal(tileCycleAt(t.phase, phaseOffsetMs(t.phase)), 0);
    assert.equal(tileCycleAt(t.phase, phaseOffsetMs(t.phase) - 1), -1);
  }
});

test("hex schedule: neighbours never wipe close — phase gaps {4, 6, 2, 5, 3, 7}; ≥ 13 min when I have GATE.CLOSE_MS", () => {
  const gaps = EDGE_SLOTS.map((s) => tilePhase(slotDir(s).q, slotDir(s).r));
  assert.deepEqual(gaps, [4, 6, 2, 5, 3, 7]);
  const base = 640_000 * TILE.CYCLE_MS;
  for (const t of L.tiles) {
    for (const e of t.edges) {
      if (e.kind !== "gate") continue;
      const n = tile(e.to!);
      const d = (((n.phase - t.phase) % TILE.PHASES) + TILE.PHASES) % TILE.PHASES;
      assert.ok(d >= 2 && d <= 7, `${t.key} → ${n.key}: ${d}`);
      // The neighbour wipes 10–35 min after me; at my gate close it has ≥ GATE.CLOSE_MS + 2 steps (13 min).
      const mine = tileCycleNow(t.phase, base + 7 * MIN);
      const left = msToWipe(n.phase, mine.gateCloseAt);
      assert.ok(left >= GATE.CLOSE_MS + 2 * TILE.PHASE_STEP_MS, `${t.key} → ${n.key}: ${left / MIN} min`);
      assert.ok(msToWipe(n.phase, mine.wipeAt - 1) > 2 * TILE.PHASE_STEP_MS, `${t.key} → ${n.key} at my wipe`);
    }
  }
});

/** Sweep one whole cycle second by second (plus every phase boundary ±1 ms). */
function sweep(fn: (at: number) => void): void {
  const base = 640_000 * TILE.CYCLE_MS;
  for (let s = 0; s < TILE.CYCLE_MS / 1000; s++) fn(base + s * 1000);
  for (let ph = 0; ph < TILE.PHASES; ph++) for (const d of [-1, 0, 1]) fn(base + ph * TILE.PHASE_STEP_MS + d);
}

test("hex schedule: lobby entry is always open on ≥ 4 T1 (L3), ≥ 2 (L2), ≥ 1 (L0/L1) — sector A keeps ≥ 20 min", () => {
  const t1 = (sectors: string) => L.tiles.filter((t) => t.tier === 1 && sectors.includes(t.sector));
  const minOpen = { L3: Infinity, L2: Infinity, L1: Infinity };
  // Best time left among a sector's T1, minimised over time (A 20 min, C 15, B 10 — the sector order A → C → B).
  const worstBest: Record<string, number> = { A: Infinity, B: Infinity, C: Infinity };
  sweep((at) => {
    const open = (ts: HexTile[]) => ts.filter((t) => lobbyEntryOpen(t.phase, at)).length;
    minOpen.L3 = Math.min(minOpen.L3, open(t1("ABC")));
    minOpen.L2 = Math.min(minOpen.L2, open(t1("AC")));
    minOpen.L1 = Math.min(minOpen.L1, open(t1("A")));
    for (const s of ["A", "B", "C"]) worstBest[s] = Math.min(worstBest[s]!, Math.max(...t1(s).map((t) => msToWipe(t.phase, at))));
    // Sector A always has a T1 for Auto / the first raid / newbies.
    assert.ok(t1("A").some((t) => autoPickOk(t.phase, at)), `no Auto T1 in sector A at ${at}`);
  });
  assert.ok(minOpen.L3 >= 4, `L3 ${minOpen.L3}`);
  assert.ok(minOpen.L2 >= 2, `L2 ${minOpen.L2}`);
  assert.ok(minOpen.L1 >= 1, `L1 ${minOpen.L1}`);
  assert.ok(worstBest.A! >= TILE.AUTO_PICK_MIN_LEFT_MS);
  // Within a millisecond of the spec's minutes (the sweep hits the phase boundaries).
  assert.ok(Math.abs(worstBest.A! - 20 * MIN) <= 1 && Math.abs(worstBest.C! - 15 * MIN) <= 1 && Math.abs(worstBest.B! - 10 * MIN) <= 1, JSON.stringify(worstBest));
  // The six T1 sit in phases 2..7; L2 (A + C) — phases 2, 4, 6, 7; L0/L1 (A) — 2, 6.
  assert.deepEqual(t1("ABC").map((t) => t.phase).sort(), [2, 3, 4, 5, 6, 7]);
  assert.deepEqual(t1("AC").map((t) => t.phase).sort(), [2, 4, 6, 7]);
  assert.deepEqual(t1("A").map((t) => t.phase).sort(), [2, 6]);
});

// ---------------------------------------------------------------- open levels

test("hex open levels: L0 Core, sectors A → C → B; nested, connected, every tile has a way out (HW §4)", () => {
  const levels = [0, 1, 2, 3] as OpenLevel[];
  assert.deepEqual(levels.map((l) => tilesAtLevel(l).length), [...OPEN_LEVEL.TILE_COUNT]);
  assert.deepEqual(new Set(tilesAtLevel(0)), new Set(OPEN_LEVEL.LEVELS[0]!.tiles));
  assert.deepEqual([1, 2, 3, 4].map((tier) => tilesAtLevel(0).filter((k) => tile(k).tier === tier).length), [2, 3, 1, 0]);
  assert.deepEqual(new Set(tilesAtLevel(1)), new Set(L.sectors.A));
  assert.deepEqual(new Set(tilesAtLevel(2)), new Set([...L.sectors.A, ...L.sectors.C]));
  assert.equal(tilesAtLevel(3).length, L.tiles.length);
  const fromT1 = gateHops(L, (t) => t.tier === 1);
  for (const l of levels) {
    const keys = tilesAtLevel(l);
    if (l > 0) for (const k of tilesAtLevel((l - 1) as OpenLevel)) assert.ok(keys.includes(k), `L${l - 1} ⊂ L${l}: ${k}`);
    assert.ok(tilesConnected(L, keys), `L${l} connected`);
    const set = new Set(keys);
    for (const k of keys) {
      const t = tile(k);
      if (t.tier === 1) {
        assert.notEqual(t.homeSlot, null, `${k}: E0`);
        continue;
      }
      // An open neighbour strictly closer to T1 (in gate crossings of the whole world).
      const closer = t.edges.some((e) => e.to !== null && set.has(e.to) && fromT1.get(e.to)! < fromT1.get(k)!);
      assert.ok(closer, `L${l}: ${k} has no open way toward T1`);
    }
  }
});

test("hex open levels: a level change seals or opens a tile only on its own wipe", () => {
  const base = 640_000 * TILE.CYCLE_MS;
  const change = base + 7 * MIN + 13_000;
  const src = { levels: [{ at: change, level: 1 as OpenLevel }, { at: base - 86_400_000, level: 3 as OpenLevel }] };
  assert.equal(openLevelAt(src, change - 1), 3);
  assert.equal(openLevelAt(src, change), 1);
  assert.equal(openLevelAt(src, base - 10 * 86_400_000), 3, "the earliest change covers the time before it");
  assert.equal(openLevelAt({ levels: [] }, change), 0);
  assert.equal(openLevelAt(2, change), 2);
  assert.equal(openLevelAt({ levels: [{ at: 5, level: 1 }, { at: 5, level: 2 }] }, 9), 2, "equal timestamps: the later entry");
  const sectorA = new Set(L.sectors.A);
  for (const t of L.tiles) {
    // Over two cycles the open flag only flips at this tile's wipe.
    let prev: boolean | null = null;
    let prevCycle = -1;
    for (let at = change - 2 * MIN; at < change + 2 * TILE.CYCLE_MS; at += 15_000) {
      const s = tileOpenState(src, t.key, at)!;
      if (prev !== null && s.cycle === prevCycle) assert.equal(s.open, prev, `${t.key} flipped mid-cycle at ${at - change}`);
      prev = s.open;
      prevCycle = s.cycle;
    }
    // Right after the change: everything is still open; tiles outside sector A close after this wipe.
    const now = tileOpenState(src, t.key, change + 1)!;
    const cur = tileCycleNow(t.phase, change + 1);
    const decidedBefore = cur.prewarmAt < change;
    assert.equal(now.open, decidedBefore || sectorA.has(t.key), t.key);
    if (decidedBefore) assert.equal(now.closesAfterWipe, !sectorA.has(t.key), t.key);
    // Two cycles later only sector A runs.
    assert.equal(tileOpenState(src, t.key, change + 2 * TILE.CYCLE_MS)!.open, sectorA.has(t.key), t.key);
  }
  assert.deepEqual(new Set(openTiles(src, change + 2 * TILE.CYCLE_MS)), sectorA);
  assert.equal(openTiles(src, change - 1).length, 27);
  // Opening back up: sealed tiles open on their next wipe (opensAfterWipe meanwhile).
  const up = { levels: [...src.levels, { at: change + 2 * TILE.CYCLE_MS, level: 3 as OpenLevel }] };
  const k = L.sectors.B[0]!;
  const s = tileOpenState(up, k, change + 2 * TILE.CYCLE_MS + 1)!;
  const c = tileCycleNow(tile(k).phase, change + 2 * TILE.CYCLE_MS + 1);
  if (c.prewarmAt < change + 2 * TILE.CYCLE_MS) {
    assert.equal(s.open, false);
    assert.equal(s.opensAfterWipe, true);
  }
  assert.equal(tileOpenState(up, k, change + 4 * TILE.CYCLE_MS)!.open, true);
  assert.equal(tileOpenState(src, "9,9", change), null);
});

test("hex open levels: a change after a room's prewarm waits for the next cycle", () => {
  // A sector B tile is decided at its own prewarm: one millisecond late is one cycle late.
  const b = tile("-1,1");
  const cb = tileCycleOf(b.phase, 640_000);
  const late = { levels: [{ at: 0, level: 1 as OpenLevel }, { at: cb.prewarmAt + 1, level: 3 as OpenLevel }] };
  assert.equal(tileOpenState(late, b.key, cb.startsAt)!.open, false);
  assert.equal(tileOpenState(late, b.key, cb.startsAt)!.opensAfterWipe, true);
  assert.equal(tileOpenState(late, b.key, cb.wipeAt)!.open, true);
  const onTime = { levels: [{ at: 0, level: 1 as OpenLevel }, { at: cb.prewarmAt, level: 3 as OpenLevel }] };
  assert.equal(tileOpenState(onTime, b.key, cb.startsAt)!.open, true);
  // A drop after the prewarm waits too: the room already made runs to its wipe, then the tile seals.
  const drop = { levels: [{ at: 0, level: 3 as OpenLevel }, { at: cb.prewarmAt + 1, level: 1 as OpenLevel }] };
  const ds = tileOpenState(drop, b.key, cb.startsAt)!;
  assert.equal(ds.open, true);
  assert.equal(ds.closesAfterWipe, true);
  assert.equal(tileOpenState(drop, b.key, cb.wipeAt)!.open, false);
  // A sector A tile outside the Core (L0) is not open on L0, so L0 → L1 after its prewarm also waits a cycle.
  const a = tile("3,-1");
  assert.equal(a.sector, "A");
  assert.ok(!(OPEN_LEVEL.LEVELS[0]!.tiles as readonly string[]).includes(a.key));
  const ca = tileCycleOf(a.phase, 640_000);
  const up = { levels: [{ at: 0, level: 0 as OpenLevel }, { at: ca.prewarmAt + 1, level: 1 as OpenLevel }] };
  assert.equal(tileOpenState(up, a.key, ca.startsAt)!.open, false);
  assert.equal(tileOpenState(up, a.key, ca.startsAt)!.opensAfterWipe, true);
  assert.equal(tileOpenState(up, a.key, ca.wipeAt)!.open, true);
});

test("hex open levels: in the last PREWARM_MS the next room is already decided — the badge follows it, not a later change", () => {
  const b = tile("-1,1");
  const cur = tileCycleOf(b.phase, 640_000);
  const next = tileCycleOf(b.phase, 640_001);
  assert.equal(next.prewarmAt, cur.wipeAt - TILE.PREWARM_MS);
  // L3 → L1 one millisecond after the next room's prewarm: that room was made under L3 and runs its cycle.
  const drop: OpenLevelSource = { levels: [{ at: 0, level: 3 }, { at: next.prewarmAt + 1, level: 1 }] };
  const s = tileOpenState(drop, b.key, next.prewarmAt + 2)!;
  assert.deepEqual([s.open, s.nextOpen, s.closesAfterWipe, s.opensAfterWipe], [true, true, false, false]);
  assert.equal(tileOpenState(drop, b.key, cur.wipeAt)!.open, true);
  assert.equal(tileOpenState(drop, b.key, cur.wipeAt)!.closesAfterWipe, true, "sealed from the wipe after");
  assert.equal(tileOpenState(drop, b.key, next.wipeAt)!.open, false);
  // The same change one millisecond before the prewarm: the badge shows, and the tile seals on this wipe.
  const early: OpenLevelSource = { levels: [{ at: 0, level: 3 }, { at: next.prewarmAt - 1, level: 1 }] };
  const e = tileOpenState(early, b.key, next.prewarmAt + 2)!;
  assert.deepEqual([e.open, e.nextOpen, e.closesAfterWipe], [true, false, true]);
  assert.equal(tileOpenState(early, b.key, cur.wipeAt)!.open, false);
  // Both rooms exist in that window: the running one and the next (tileRoomsAt).
  assert.deepEqual(tileRoomsAt(b.phase, next.prewarmAt + 2).map((c) => c.cycle), [640_000, 640_001]);
});

test("hex open levels: lobby entry tiles — open T1 with entry open", () => {
  sweep((at) => {
    const l3 = lobbyEntryTiles(3, at);
    assert.ok(l3.length >= 4);
    assert.ok(l3.every((k) => tile(k).tier === 1 && lobbyEntryOpen(tile(k).phase, at)));
    assert.ok(lobbyEntryTiles(2, at).length >= 2);
    assert.ok(lobbyEntryTiles(1, at).length >= 1);
    assert.ok(lobbyEntryTiles(0, at).length >= 1);
    assert.ok(lobbyEntryTiles(0, at).every((k) => L.sectors.A.includes(k)));
  });
});

const DAY = 86_400_000;
/** 00:05 UTC (OPEN_LEVEL.RECALC_AT_UTC) of day `d`. */
const recalcAt = (d: number) => d * DAY + 5 * MIN;

test("hex open levels: daily recalculation — up at once, down after DOWN_AFTER_DAYS days in a row", () => {
  assert.equal(OPEN_LEVEL.DOWN_AFTER_DAYS, 2);
  assert.equal(OPEN_LEVEL.RECALC_AT_UTC, "00:05");
  const now = recalcAt(20_000);
  assert.equal(recalcOpenLevel(0, [], now), 0);
  assert.equal(recalcOpenLevel(0, [10, 200], now), 3, "up at once");
  assert.equal(recalcOpenLevel(1, [30, 90], now), 2);
  assert.equal(recalcOpenLevel(3, [200, 100], now), 3, "one low day is not enough");
  assert.equal(recalcOpenLevel(3, [100], now), 3, "fewer days than DOWN_AFTER_DAYS");
  assert.equal(recalcOpenLevel(3, [100, 90], now), 2);
  assert.equal(recalcOpenLevel(3, [10, 50], now), 1, "down to the highest level the days earned");
  assert.equal(recalcOpenLevel(3, [500, 10, 5], now), 0);
  assert.equal(recalcOpenLevel(2, [100, 10, 120], now), 2);
  // The level in force at `now` is the current one: a history works like a constant that long ago.
  const old: OpenLevelSource = { levels: [{ at: 0, level: 3 }] };
  assert.equal(recalcOpenLevel(old, [100, 90], now), 2);
  assert.equal(recalcOpenLevel(old, [200, 100], now), 3);
});

test("hex open levels: a rush raise or Vlad's override is not undone by the next daily run", () => {
  const d = 20_000;
  // The review probe: L1 for weeks, the open tiles fill up at 23:00 → rush raise to L2. The 7-day p75
  // still earns L1, so the 00:05 run used to drop L2 an hour later (sector C sealing while full).
  const rush: OpenLevelSource = { levels: [{ at: 0, level: 1 }, { at: d * DAY + 23 * 60 * MIN, level: 2 }] };
  assert.equal(recalcOpenLevel(rush, [30, 30], recalcAt(d + 1)), 2, "one midnight on L2: not yet");
  assert.equal(recalcOpenLevel(rush, [30, 30, 30], recalcAt(d + 2)), 1, "two midnights on L2 and two low days: down");
  assert.equal(recalcOpenLevel(rush, [30, 30, 200], recalcAt(d + 2)), 3, "up is still at once");
  assert.equal(recalcOpenLevel(rush, [30, 90, 30], recalcAt(d + 2)), 2, "a day that earned L2 keeps it");
  // A cron that fires a little early or late counts the same midnights.
  assert.equal(recalcOpenLevel(rush, [30, 30, 30], d * DAY + 2 * DAY + 4 * MIN), 1);
  assert.equal(recalcOpenLevel(rush, [30, 30], d * DAY + 2 * DAY - 1), 2);
  // Vlad's override to L3 at 23:59: held through the next run, the run after decides by the days.
  const override: OpenLevelSource = { levels: [{ at: 0, level: 0 }, { at: d * DAY + DAY - MIN, level: 3 }] };
  assert.equal(recalcOpenLevel(override, [10, 10], recalcAt(d + 1)), 3);
  assert.equal(recalcOpenLevel(override, [10, 10, 10], recalcAt(d + 2)), 0);
  // The run's own change counts from its day: up at 00:05 of day d, down possible at day d + 2 —
  // the same as before (day d earned the raise, so day d + 1 alone was never enough).
  const up: OpenLevelSource = { levels: [{ at: 0, level: 1 }, { at: recalcAt(d), level: 3 }] };
  assert.equal(recalcOpenLevel(up, [200, 30], recalcAt(d + 1)), 3);
  assert.equal(recalcOpenLevel(up, [200, 30, 30], recalcAt(d + 2)), 1);
  // A row that repeats the level is not a change: it does not restart the count.
  const repeat: OpenLevelSource = { levels: [{ at: 0, level: 2 }, { at: recalcAt(d + 1) - MIN, level: 2 }] };
  assert.equal(recalcOpenLevel(repeat, [30, 30], recalcAt(d + 1)), 1);
});

test("hex open levels: a missing daily p75 (non-finite) is no measurement, not an empty server", () => {
  const now = recalcAt(20_000);
  assert.equal(recalcOpenLevel(3, [Number.NaN, Number.NaN], now), 3, "the review probe: two NaN days used to drop L3 to L0");
  assert.equal(recalcOpenLevel(3, [10, Number.NaN], now), 3, "a missing latest day changes nothing");
  assert.equal(recalcOpenLevel(3, [Number.NaN, 10], now), 3, "a missing day among the last DOWN_AFTER_DAYS blocks the way down");
  assert.equal(recalcOpenLevel(1, [Number.NaN, Infinity], now), 1);
  assert.equal(recalcOpenLevel(1, [Number.NaN, 200], now), 3, "a measured latest day still raises");
  assert.equal(recalcOpenLevel(3, [Number.NaN, 10, 10], now), 0, "the missing day is out of the last two");
});

test("hex open levels: a bad level row or constant never crashes the planner nor opens a level that does not exist", () => {
  const at = 640_000 * TILE.CYCLE_MS;
  // The review probe: openTiles(4) / a stored row with level 7 / NaN threw a TypeError (no tile set for that level).
  const bad = [
    [4, 3], [7.9, 3], [-2, 0], [1.6, 1], [Number.NaN, 0], [Infinity, 0], ["2", 0], [null, 0], [undefined, 0],
  ] as const;
  for (const [src, want] of bad) {
    const s = src as unknown as OpenLevelSource;
    assert.equal(openLevelAt(s, at), want, String(src));
    assert.deepEqual(openTiles(s, at), tilesAtLevel(want), String(src));
    assert.deepEqual(tilesAtLevel(src as unknown as OpenLevel), tilesAtLevel(want), String(src));
    assert.equal(rushRaise(s, [], at), want);
    assert.equal(openLevelChangedAt(s, at), -Infinity);
  }
  // In a history, a row with a non-finite time or a non-number level is skipped; a number is clamped.
  const rows = {
    levels: [
      { at: 0, level: 1 }, { at: Number.NaN, level: 3 }, { at: at - 10 * DAY, level: "3" }, null, { at: at - 9 * DAY, level: Number.NaN },
      { at: at - 8 * DAY, level: 9 },
    ],
  } as unknown as OpenLevelSource;
  assert.equal(openLevelAt(rows, at), 3);
  assert.equal(openLevelAt(rows, at - 8 * DAY - 1), 1);
  assert.equal(openLevelChangedAt(rows, at), at - 8 * DAY);
  assert.deepEqual(openTiles(rows, at), tilesAtLevel(3));
  assert.equal(openLevelAt({ levels: [{ at: Number.NaN, level: 2 }] } as OpenLevelSource, at), 0, "no valid row: L0");
  assert.equal(openLevelAt({ levels: "x" } as unknown as OpenLevelSource, at), 0);
});

test("hex open levels: rush raise — open tiles ≥ RUSH_FILL of their seats for RUSH_HOLD_MS", () => {
  // Seats of the open tiles: T1 by the gate capacity, T2–T4 by CAP.
  const t0 = 640_000 * TILE.CYCLE_MS;
  assert.equal(openSeatCap(0, t0), 2 * 40 + 3 * 24 + 20);
  assert.equal(openSeatCap(3, t0), 6 * 40 + 9 * 24 + 9 * 20 + 3 * 16);
  const held = Object.fromEntries(tilesAtLevel(0).map((k) => [k, 10]));
  assert.equal(openSeatFill(0, t0, { ...held, "0,3": 999, x: Number.NaN }), 60 / openSeatCap(0, t0));
  const now = 1_000_000_000;
  const hold = OPEN_LEVEL.RUSH_HOLD_MS;
  const step = 60_000;
  const full = Array.from({ length: hold / step + 1 }, (_, i) => ({ at: now - hold + i * step, fill: OPEN_LEVEL.RUSH_FILL }));
  assert.equal(rushRaiseDue(1, full, now), true);
  assert.equal(rushRaise(1, full, now), 2);
  assert.equal(rushRaise(3, full, now), 3);
  assert.equal(rushRaiseDue(1, full.slice(1), now), false, "the window is not covered yet");
  const dip = full.map((s, i) => (i === 4 ? { ...s, fill: OPEN_LEVEL.RUSH_FILL - 0.01 } : s));
  assert.equal(rushRaiseDue(1, dip, now), false);
  assert.equal(rushRaiseDue(1, [...dip, { at: now - hold - step, fill: 1 }], now), false, "a dip inside the window still counts");
  assert.equal(rushRaiseDue(1, [], now), false);
});

test("hex open levels: rush raise needs samples covering the window — no stale anchor, no gap over RUSH_SAMPLE_GAP_MS", () => {
  const now = 1_000_000_000;
  const hold = OPEN_LEVEL.RUSH_HOLD_MS;
  const gap = OPEN_LEVEL.RUSH_SAMPLE_GAP_MS;
  const every = OPEN_LEVEL.RUSH_SAMPLE_EVERY_MS;
  assert.equal(every, MIN);
  assert.equal(gap, 2 * MIN);
  const fill = 0.9;
  const series = (from: number, to: number, step: number): FillSample[] => {
    const out: FillSample[] = [];
    for (let at = from; at <= to; at += step) out.push({ at, fill });
    return out;
  };
  // The review probe: one sample 3 h old and nothing since raises nothing.
  assert.equal(rushRaise(1, [{ at: now - 180 * MIN, fill }], now), 1);
  assert.equal(rushRaiseDue(1, [{ at: now - hold, fill }], now), false, "a lone anchor");
  // Two lone samples RUSH_HOLD_MS apart do not cover the window either.
  assert.equal(rushRaiseDue(1, [{ at: now - hold, fill }, { at: now, fill }], now), false);
  // A sample every RUSH_SAMPLE_GAP_MS is enough; one missed one-minute sample is fine, two in a row are not.
  assert.equal(rushRaiseDue(1, series(now - hold, now, gap), now), true);
  const perMin = series(now - hold, now, every);
  assert.equal(rushRaiseDue(1, perMin, now), true);
  assert.equal(rushRaiseDue(1, perMin.filter((_, i) => i !== 5), now), true, "one missed sample");
  assert.equal(rushRaiseDue(1, perMin.filter((_, i) => i !== 5 && i !== 6), now), false, "two missed samples in a row");
  // A stale anchor: the last sample at or before now − RUSH_HOLD_MS is older than RUSH_SAMPLE_GAP_MS before the next one.
  const inside = series(now - hold + every, now, every);
  assert.equal(rushRaiseDue(1, [{ at: now - 180 * MIN, fill }, ...inside], now), false);
  assert.equal(rushRaiseDue(1, [{ at: now - hold - every, fill }, ...inside], now), true, "anchor exactly RUSH_SAMPLE_GAP_MS before the next");
  assert.equal(rushRaiseDue(1, [{ at: now - hold - every - 1, fill }, ...inside], now), false);
  // A stalled sampler: the window was full, but nothing came for longer than RUSH_SAMPLE_GAP_MS.
  assert.equal(rushRaiseDue(1, series(now - hold - 5 * MIN, now - gap, every), now), true, "the last sample RUSH_SAMPLE_GAP_MS ago");
  assert.equal(rushRaiseDue(1, series(now - hold - 5 * MIN, now - gap - 1, every), now), false);
  assert.equal(rushRaise(2, series(now - hold - 5 * MIN, now - 3 * MIN, every), now), 2);
  // Any order; samples after `now` or with a non-finite time are ignored.
  const noisy = [...perMin].reverse().concat({ at: now + MIN, fill: 0 }, { at: Number.NaN, fill: 0 }, { at: -Infinity, fill: 0 });
  assert.equal(rushRaiseDue(1, noisy, now), true);
  // Several samples at the anchor's time: a low one among them still counts, whatever the order.
  assert.equal(rushRaiseDue(1, [{ at: now - hold, fill: 0.1 }, ...perMin], now), false);
  assert.equal(rushRaiseDue(1, [...perMin, { at: now - hold, fill: 0.1 }], now), false);
});

test("hex open levels: level changes — only an entry with another level is a change", () => {
  assert.equal(openLevelChangedAt(2, 5), -Infinity);
  assert.equal(openLevelChangedAt({ levels: [] }, 5), -Infinity);
  const src: OpenLevelSource = { levels: [{ at: 300, level: 2 }, { at: 100, level: 1 }, { at: 200, level: 1 }, { at: 400, level: 2 }] };
  assert.equal(openLevelChangedAt(src, 50), -Infinity, "the earliest entry covers the time before it");
  assert.equal(openLevelChangedAt(src, 250), -Infinity, "a repeat of the level is no change");
  assert.equal(openLevelChangedAt(src, 300), 300);
  assert.equal(openLevelChangedAt(src, 1_000), 300, "L2 again at 400 is no change");
  // Equal timestamps: list order, as in openLevelAt (the later entry wins).
  const tie: OpenLevelSource = { levels: [{ at: 0, level: 1 }, { at: 9, level: 3 }, { at: 9, level: 1 }] };
  assert.equal(openLevelAt(tie, 9), 1);
  assert.equal(openLevelChangedAt(tie, 9), 9);
});

test("hex open levels: seat fill counts the tiles open now — tiles join and leave on their own wipes", () => {
  const change = 640_000 * TILE.CYCLE_MS + 7 * MIN + 13_000;
  const up: OpenLevelSource = { levels: [{ at: 0, level: 1 }, { at: change, level: 2 }] };
  const seats = (keys: readonly string[]) => keys.reduce((s, k) => s + tileSeatCap(tile(k).tier), 0);
  const sectorC = L.sectors.C;
  assert.equal(seats(L.sectors.A), seats(sectorC));
  // Every tile holds half its seats, sealed tiles too (stale heartbeats): only the open ones count.
  const held = Object.fromEntries(L.tiles.map((t) => [t.key, tileSeatCap(t.tier) / 2]));
  let partly = 0;
  for (let at = change - MIN; at <= change + 2 * TILE.CYCLE_MS; at += 15_000) {
    const open = openTiles(up, at);
    assert.equal(openSeatCap(up, at), seats(open), `cap at ${at - change}`);
    assert.equal(openSeatFill(up, at, held), 0.5);
    // While sector C opens tile by tile, the denominator is neither the L1 nor the L2 seat count.
    if (open.length > L.sectors.A.length && open.length < tilesAtLevel(2).length) {
      partly++;
      assert.ok(openSeatCap(up, at) < seats(tilesAtLevel(2)) && openSeatCap(up, at) > seats(tilesAtLevel(1)));
    }
  }
  assert.ok(partly > 0, "some instant has only part of sector C open");
  assert.equal(openSeatCap(up, change + 1), seats(tilesAtLevel(1)), "right after the raise nothing has opened yet");
  assert.equal(openSeatCap(up, change + 2 * TILE.CYCLE_MS), seats(tilesAtLevel(2)));
  // Players counted only on sector C: no fill until its tiles open.
  const onlyC = Object.fromEntries(sectorC.map((k) => [k, tileSeatCap(tile(k).tier)]));
  assert.equal(openSeatFill(up, change + 1, onlyC), 0);
  assert.equal(openSeatFill(up, change + 2 * TILE.CYCLE_MS, onlyC), 0.5);
  // Down L2 → L1: sector C keeps counting until each tile seals on its wipe.
  const down: OpenLevelSource = { levels: [{ at: 0, level: 2 }, { at: change, level: 1 }] };
  assert.equal(openSeatCap(down, change + 1), seats(tilesAtLevel(2)));
  assert.equal(openSeatFill(down, change + 1, onlyC), 0.5);
  assert.equal(openSeatCap(down, change + 2 * TILE.CYCLE_MS), seats(tilesAtLevel(1)));
});

test("hex open levels: rush raise is one level — the next waits for the raised level to open and fill", () => {
  const hold = OPEN_LEVEL.RUSH_HOLD_MS;
  const step = 60_000;
  const fill = 0.8;
  const t0 = 640_000 * TILE.CYCLE_MS + 3 * MIN;
  const samples = (from: number, to: number): FillSample[] => {
    const out: FillSample[] = [];
    for (let at = from; at <= to; at += step) out.push({ at, fill });
    return out;
  };
  // The review probe: 11 samples at 0.8 over 10 min raise L1 → L2 …
  const now = t0 + hold;
  const s1 = samples(t0, now);
  assert.equal(s1.length, 11);
  const l1: OpenLevelSource = { levels: [{ at: 0, level: 1 }] };
  assert.equal(rushRaise(l1, s1, now), 2);
  const l2: OpenLevelSource = { levels: [{ at: 0, level: 1 }, { at: now, level: 2 }] };
  // … and one more sample a minute later must not raise L2 → L3 on the same samples.
  const s2 = [...s1, { at: now + step, fill }];
  assert.equal(rushRaiseDue(l2, s2, now + step), false);
  assert.equal(rushRaise(l2, s2, now + step), 2);
  // A full window after the raise is not enough while sector C still waits for its wipes.
  const settledAt = Math.max(
    ...L.sectors.C.map((k) => {
      const ph = tile(k).phase;
      let c = tileCycleNow(ph, now);
      while (c.prewarmAt < now) c = tileCycleOf(ph, c.cycle + 1);
      return c.startsAt;
    }),
  );
  assert.ok(settledAt > now + hold, "the last sector C tile opens later than one hold window");
  assert.ok(settledAt <= now + TILE.CYCLE_MS + TILE.PREWARM_MS);
  assert.deepEqual(new Set(openTiles(l2, settledAt)), new Set(tilesAtLevel(2)));
  assert.notDeepEqual(new Set(openTiles(l2, settledAt - 1)), new Set(tilesAtLevel(2)));
  const s3 = [...s1, ...samples(now + step, settledAt + hold + step)];
  for (let at = now + step; at < settledAt + hold; at += 30_000) assert.equal(rushRaise(l2, s3, at), 2, `no second raise at +${(at - now) / step} min`);
  // From the moment all of L2 is open, RUSH_HOLD_MS of full L2 seats raise once more.
  const aligned = [...s1, ...samples(settledAt - 20 * step, settledAt + hold + step)];
  assert.equal(rushRaise(l2, aligned, settledAt + hold - 1), 2, "the anchor is a sample from before the last tile opened");
  assert.equal(rushRaise(l2, aligned, settledAt + hold), 3);
  // A window that starts before the last level change measures another open set: not due.
  const late: OpenLevelSource = { levels: [{ at: 0, level: 1 }, { at: now - 4 * MIN, level: 2 }, { at: now - 3 * MIN, level: 1 }] };
  assert.equal(openLevelChangedAt(late, now), now - 3 * MIN);
  assert.equal(rushRaiseDue(late, s1, now), false);
  // An entry that repeats the level does not restart the window.
  const repeat: OpenLevelSource = { levels: [{ at: 0, level: 1 }, { at: now - 5 * MIN, level: 1 }] };
  assert.equal(rushRaise(repeat, s1, now), 2);
  // Down L2 → L1: no rush back to L2 while sector C is still open (the samples measure L2 seats) …
  const down: OpenLevelSource = { levels: [{ at: 0, level: 2 }, { at: t0 - 2 * MIN, level: 1 }] };
  assert.equal(rushRaise(down, s1, now), 1);
  // … and once it has sealed on its wipes, RUSH_HOLD_MS of full L1 seats bring it back.
  const later = t0 + 2 * TILE.CYCLE_MS;
  assert.equal(rushRaise(down, samples(later - hold, later), later), 2);
});

test("hex open levels: Vlad's override is refused in the last NO_OVERRIDE_LAST_DAYS of a season", () => {
  const end = 100 * 86_400_000;
  const lastDays = OPEN_LEVEL.NO_OVERRIDE_LAST_DAYS * 86_400_000;
  assert.equal(openLevelOverrideAllowed(end - lastDays - 1, end), true);
  assert.equal(openLevelOverrideAllowed(end - lastDays, end), false);
  assert.equal(openLevelOverrideAllowed(end + 1, end), false);
});

test("hex docs: the HW §0 row of map/hex names every value the five modules export", async () => {
  // No skip: a missing spec or a reworded row fails here instead of turning the guard off.
  const p = fileURLToPath(new URL("../../../../../docs/HEX_WORLD.md", import.meta.url));
  assert.ok(existsSync(p), `docs/HEX_WORLD.md not found at ${p}`);
  const row = readFileSync(p, "utf8").split("\n").find((l) => l.startsWith("| `map/hex/"));
  assert.ok(row !== undefined, "the HW §0 table has no row starting with '| `map/hex/'");
  const named = new Set([...row.matchAll(/`([^`]+)`/g)].flatMap((m) => m[1]!.split("/")));
  const missing: string[] = [];
  for (const m of ["coords", "layout", "schedule", "open-level", "shape"]) {
    const mod = (await import(`./${m}.js`)) as Record<string, unknown>;
    for (const name of Object.keys(mod)) if (!named.has(name)) missing.push(`${m}.${name}`);
  }
  assert.deepEqual(missing, [], "add the export to the map/hex row of the HW §0 table");
});
