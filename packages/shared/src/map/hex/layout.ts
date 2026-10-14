/**
 * World layouts (docs/HEX_WORLD.md §2.3). One layout for every server; a new one only on a season
 * boundary. `s1a`: 27 tiles — 6 T1, 9 T2, 9 T3, 3 T4 — symmetric under the 120° rotation
 * (q, r) → (−q − r, q). Tiles that rotate into each other form an orbit (9 orbits); a sector is a
 * connected wedge with one tile of every orbit (2 T1, 3 T2, 3 T3, 1 T4). Static data of the world
 * map (coordinates, tier, name, neighbours, exit kind) comes from here and is never sent over the
 * network (HW §12.1). Properties are checked by hex-layout.test.ts.
 */
import { EDGE_SLOTS, TILE, type Biome, type EdgeSlot, type SectorId, type TileTier } from "../../world-rules.js";
import { hexMapId, hexRing, isLobby, neighborOf, tileKey, type Axial } from "./coords.js";
import { tilePhase } from "./schedule.js";

/** gate — a neighbour tile; home — the neighbour is the lobby (extract E0); rim — no neighbour, no gate. */
export type EdgeKind = "gate" | "home" | "rim";
export const SECTORS: readonly SectorId[] = ["A", "B", "C"];

export interface HexEdge {
  slot: EdgeSlot;
  kind: EdgeKind;
  /** Key of the neighbour behind a gate (a sealed neighbour stays a gate; its gate state is `sealed`). */
  to: string | null;
}

export interface HexTile extends Axial {
  key: string;
  /** "hex/<layoutId>/<q>/<r>". */
  mapId: string;
  name: string;
  tier: TileTier;
  biome: Biome;
  ring: number;
  /** Orbit 1..9 of the 120° rotation. */
  orbit: number;
  sector: SectorId;
  /** Wipe phase (schedule.ts). */
  phase: number;
  /** Six edges by slot. */
  edges: readonly HexEdge[];
  /** Slots with a gate, ascending. */
  gateSlots: readonly EdgeSlot[];
  /** Slot of the `home` edge (T1 only). */
  homeSlot: EdgeSlot | null;
}

export interface HexLayout {
  id: string;
  /** Orbit by orbit, sectors A, B, C inside an orbit (the HW §2.3 table order). */
  tiles: readonly HexTile[];
  byKey: ReadonlyMap<string, HexTile>;
  sectors: Readonly<Record<SectorId, readonly string[]>>;
  orbits: number;
}

type Row = readonly [orbit: number, tier: TileTier, biome: Biome, tiles: readonly [readonly [number, number, string], readonly [number, number, string], readonly [number, number, string]]];

/** HW §2.3: orbit, tier, biome; its tile in sectors A, B, C (q, r, name). Ring and phase follow from (q, r). */
const S1A: readonly Row[] = [
  [1, 1, "farmland", [[1, 0, "Mill Creek"], [-1, 1, "Larkspur"], [0, -1, "Northgate Fields"]]],
  [2, 1, "steppe", [[1, -1, "Copper Hollow"], [0, 1, "Southwind"], [-1, 0, "Old Pike"]]],
  [3, 2, "badlands", [[2, 0, "Saltmarsh"], [-2, 2, "Cinder Flats"], [0, -2, "Ridgeback"]]],
  [4, 2, "forest", [[2, -2, "Ironwood"], [0, 2, "Fernwood"], [-2, 0, "Greywater"]]],
  [5, 2, "steppe", [[2, -1, "Dustbowl"], [-1, 2, "Brimstone Gap"], [-1, -1, "Kestrel Ridge"]]],
  [6, 3, "badlands", [[1, -2, "Blackrock"], [1, 1, "Hollow Sands"], [-2, 1, "Stormbreak"]]],
  [7, 3, "industrial", [[3, -3, "Rustmoor"], [0, 3, "Bonefield"], [-3, 0, "Frostline"]]],
  [8, 4, "industrial", [[3, -2, "The Furnace"], [-1, 3, "Deadlight"], [-2, -1, "Black Pylon"]]],
  [9, 3, "forest", [[3, -1, "Ashfall"], [-2, 3, "Gallows Pass"], [-1, -2, "Vanta Wood"]]],
];

const LAYOUT_ROWS: Readonly<Record<string, readonly Row[]>> = { s1a: S1A };

/** Layout ids this build knows. */
export const HEX_LAYOUT_IDS: readonly string[] = Object.keys(LAYOUT_ROWS);

function build(id: string, rows: readonly Row[]): HexLayout {
  const base: Array<Omit<HexTile, "edges" | "gateSlots" | "homeSlot">> = [];
  for (const [orbit, tier, biome, ts] of rows) {
    ts.forEach(([q, r, name], i) => {
      base.push({ q, r, key: tileKey(q, r), mapId: hexMapId(id, q, r), name, tier, biome, ring: hexRing({ q, r }), orbit, sector: SECTORS[i]!, phase: tilePhase(q, r) });
    });
  }
  const keys = new Set(base.map((t) => t.key));
  const tiles: HexTile[] = base.map((t) => {
    const edges: HexEdge[] = EDGE_SLOTS.map((slot) => {
      const n = neighborOf(t, slot);
      if (isLobby(n)) return { slot, kind: "home", to: null };
      const k = tileKey(n.q, n.r);
      return keys.has(k) ? { slot, kind: "gate", to: k } : { slot, kind: "rim", to: null };
    });
    return {
      ...t,
      edges,
      gateSlots: edges.filter((e) => e.kind === "gate").map((e) => e.slot),
      homeSlot: edges.find((e) => e.kind === "home")?.slot ?? null,
    };
  });
  const sectors: Record<SectorId, string[]> = { A: [], B: [], C: [] };
  for (const t of tiles) sectors[t.sector].push(t.key);
  return { id, tiles, byKey: new Map(tiles.map((t) => [t.key, t])), sectors, orbits: rows.length };
}

const memo = new Map<string, HexLayout>();

/** The layout by id (default TILE.LAYOUT_ID); throws on an id this build does not know. */
export function hexLayout(id: string = TILE.LAYOUT_ID): HexLayout {
  let l = memo.get(id);
  if (!l) {
    const rows = Object.prototype.hasOwnProperty.call(LAYOUT_ROWS, id) ? LAYOUT_ROWS[id] : undefined;
    if (!rows) throw new Error(`unknown hex layout ${id}`);
    l = build(id, rows);
    memo.set(id, l);
  }
  return l;
}

/** Tile of a layout by key, or null. */
export function layoutTile(layout: HexLayout, key: string): HexTile | null {
  return layout.byKey.get(key) ?? null;
}

/** Keys of the tiles behind the gates of `key` (by slot). */
export function gateNeighbours(layout: HexLayout, key: string): string[] {
  const t = layout.byKey.get(key);
  return t ? t.edges.flatMap((e) => (e.to !== null ? [e.to] : [])) : [];
}

/**
 * Gate crossings from every tile to the nearest tile matching `target`, walking only tiles in
 * `within` (default: the whole layout). Tiles that cannot reach a target are absent.
 */
export function gateHops(layout: HexLayout, target: (t: HexTile) => boolean, within?: ReadonlySet<string>): Map<string, number> {
  const inSet = (k: string) => layout.byKey.has(k) && (within === undefined || within.has(k));
  const dist = new Map<string, number>();
  const queue: string[] = [];
  for (const t of layout.tiles) {
    if (inSet(t.key) && target(t)) {
      dist.set(t.key, 0);
      queue.push(t.key);
    }
  }
  for (let i = 0; i < queue.length; i++) {
    const k = queue[i]!;
    for (const n of gateNeighbours(layout, k)) {
      if (!inSet(n) || dist.has(n)) continue;
      dist.set(n, dist.get(k)! + 1);
      queue.push(n);
    }
  }
  return dist;
}

/** Is the set of tiles connected through gates? (An empty set is.) */
export function tilesConnected(layout: HexLayout, keys: Iterable<string>): boolean {
  const set = new Set(keys);
  const first = set.values().next();
  if (first.done) return true;
  const reached = gateHops(layout, (t) => t.key === first.value, set);
  return [...set].every((k) => reached.has(k));
}
