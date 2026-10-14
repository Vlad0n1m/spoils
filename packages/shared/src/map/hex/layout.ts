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

/**
 * The layout is static and shared by every room of a process (hexLayout memoises it), so it is
 * read-only all the way down — typed and frozen: a sealed gate is a gate state, never a write into
 * the layout (HW §2.2).
 */
export interface HexEdge {
  readonly slot: EdgeSlot;
  readonly kind: EdgeKind;
  /** Key of the neighbour behind a gate (a sealed neighbour stays a gate; its gate state is `sealed`). */
  readonly to: string | null;
}

export interface HexTile extends Axial {
  readonly key: string;
  /** "hex/<layoutId>/<q>/<r>". */
  readonly mapId: string;
  readonly name: string;
  readonly tier: TileTier;
  readonly biome: Biome;
  readonly ring: number;
  /** Orbit 1..9 of the 120° rotation. */
  readonly orbit: number;
  readonly sector: SectorId;
  /** Wipe phase (schedule.ts). */
  readonly phase: number;
  /** Six edges by slot. */
  readonly edges: readonly HexEdge[];
  /** Slots with a gate, ascending. */
  readonly gateSlots: readonly EdgeSlot[];
  /** Slot of the `home` edge (T1 only). */
  readonly homeSlot: EdgeSlot | null;
}

export interface HexLayout {
  readonly id: string;
  /** Orbit by orbit, sectors A, B, C inside an orbit (the HW §2.3 table order). */
  readonly tiles: readonly HexTile[];
  readonly byKey: ReadonlyMap<string, HexTile>;
  readonly sectors: Readonly<Record<SectorId, readonly string[]>>;
  readonly orbits: number;
}

/** One tile of an orbit row: axial (q, r) and the tile's name. */
export interface HexRowTile {
  readonly q: number;
  readonly r: number;
  readonly name: string;
}

/** One orbit row of a layout (the HW §2.3 table): orbit, tier, biome; its tile in sectors A, B, C (SECTORS order). */
export interface HexOrbitRow {
  readonly orbit: number;
  readonly tier: TileTier;
  readonly biome: Biome;
  readonly tiles: readonly [HexRowTile, HexRowTile, HexRowTile];
}

/** Freeze an object and everything inside it (plain data: arrays and records). */
function deepFreeze<T>(v: T): T {
  if (typeof v === "object" && v !== null && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k of Object.keys(v)) deepFreeze((v as Record<string, unknown>)[k]);
  }
  return v;
}

const row = (orbit: number, tier: TileTier, biome: Biome, a: HexRowTile, b: HexRowTile, c: HexRowTile): HexOrbitRow => ({ orbit, tier, biome, tiles: [a, b, c] });
const at = (q: number, r: number, name: string): HexRowTile => ({ q, r, name });

/**
 * The layout data by id — rules, not code: RULES_BOOK.world.HEX_LAYOUTS, so the Rules v1.0 hash
 * changes with any tier, biome, name or position of a tile. Ring, phase, edges and sectors' key
 * lists follow from these rows. HW §2.3, orbit by orbit, sectors A, B, C.
 */
export const HEX_LAYOUTS: Readonly<Record<string, readonly HexOrbitRow[]>> = deepFreeze({
  s1a: [
    row(1, 1, "farmland", at(1, 0, "Mill Creek"), at(-1, 1, "Larkspur"), at(0, -1, "Northgate Fields")),
    row(2, 1, "steppe", at(1, -1, "Copper Hollow"), at(0, 1, "Southwind"), at(-1, 0, "Old Pike")),
    row(3, 2, "badlands", at(2, 0, "Saltmarsh"), at(-2, 2, "Cinder Flats"), at(0, -2, "Ridgeback")),
    row(4, 2, "forest", at(2, -2, "Ironwood"), at(0, 2, "Fernwood"), at(-2, 0, "Greywater")),
    row(5, 2, "steppe", at(2, -1, "Dustbowl"), at(-1, 2, "Brimstone Gap"), at(-1, -1, "Kestrel Ridge")),
    row(6, 3, "badlands", at(1, -2, "Blackrock"), at(1, 1, "Hollow Sands"), at(-2, 1, "Stormbreak")),
    row(7, 3, "industrial", at(3, -3, "Rustmoor"), at(0, 3, "Bonefield"), at(-3, 0, "Frostline")),
    row(8, 4, "industrial", at(3, -2, "The Furnace"), at(-1, 3, "Deadlight"), at(-2, -1, "Black Pylon")),
    row(9, 3, "forest", at(3, -1, "Ashfall"), at(-2, 3, "Gallows Pass"), at(-1, -2, "Vanta Wood")),
  ],
});

/** Layout ids this build knows. */
export const HEX_LAYOUT_IDS: readonly string[] = Object.keys(HEX_LAYOUTS);

function build(id: string, rows: readonly HexOrbitRow[]): HexLayout {
  const base: Array<Omit<HexTile, "edges" | "gateSlots" | "homeSlot">> = [];
  for (const { orbit, tier, biome, tiles: ts } of rows) {
    ts.forEach(({ q, r, name }, i) => {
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
  deepFreeze(tiles);
  deepFreeze(sectors);
  // A Map cannot be frozen; ReadonlyMap keeps writers out at compile time and byKey is built here only.
  return Object.freeze({ id, tiles, byKey: new Map(tiles.map((t) => [t.key, t])), sectors, orbits: rows.length });
}

const memo = new Map<string, HexLayout>();

/** The layout by id (default TILE.LAYOUT_ID); throws on an id this build does not know. */
export function hexLayout(id: string = TILE.LAYOUT_ID): HexLayout {
  let l = memo.get(id);
  if (!l) {
    const rows = Object.prototype.hasOwnProperty.call(HEX_LAYOUTS, id) ? HEX_LAYOUTS[id] : undefined;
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
