/**
 * Axial coordinates of the hex world (docs/HEX_WORLD.md §2.2): flat-top hexes, (q, r), the lobby
 * "Camp" at (0, 0) — not a tile, no room. Distance (|q| + |r| + |q + r|) / 2; the ring of a tile is
 * its distance to (0, 0). Edge slot = direction index (TILE.EDGES), the same in the DB, BattleState
 * and the UI. Integer math only (map determinism rules: no trig, no √3), browser-safe.
 */
import { EDGE_SLOTS, TILE, type EdgeSlot } from "../../world-rules.js";

export interface Axial {
  readonly q: number;
  readonly r: number;
}

/** The lobby "Camp" in the middle of the world. */
export const HEX_ORIGIN: Axial = Object.freeze({ q: 0, r: 0 });

/** Axial direction (dq, dr) of an edge slot: 0 N (0, −1), 1 NE (+1, −1), 2 SE (+1, 0), 3 S, 4 SW, 5 NW. */
export function slotDir(slot: EdgeSlot): Axial {
  const e = TILE.EDGES[slot];
  return { q: e.dq, r: e.dr };
}

/** The slot on the other side of an edge: crossing e of A lands at gate (e + 3) % 6 of the neighbour. */
export function oppositeSlot(slot: EdgeSlot): EdgeSlot {
  return ((slot + 3) % 6) as EdgeSlot;
}

/** Hex distance between two tiles (the number of edges to cross). */
export function hexDistance(a: Axial, b: Axial = HEX_ORIGIN): number {
  const dq = a.q - b.q;
  const dr = a.r - b.r;
  return (Math.abs(dq) + Math.abs(dr) + Math.abs(dq + dr)) / 2;
}

/** Ring of a tile = its distance to the lobby (T1 tiles are ring 1). */
export function hexRing(t: Axial): number {
  return hexDistance(t, HEX_ORIGIN);
}

/** The tile behind edge `slot` of `t`. */
export function neighborOf(t: Axial, slot: EdgeSlot): Axial {
  const e = TILE.EDGES[slot];
  return { q: t.q + e.dq, r: t.r + e.dr };
}

/** Slot of the edge of `a` that `b` sits behind; null when they are not neighbours. */
export function slotBetween(a: Axial, b: Axial): EdgeSlot | null {
  for (const s of EDGE_SLOTS) {
    const e = TILE.EDGES[s];
    if (b.q - a.q === e.dq && b.r - a.r === e.dr) return s;
  }
  return null;
}

/** Rotation by 120° around the lobby, (q, r) → (−q − r, q): the symmetry of layout s1a (sector A → B → C). */
export function rotate120(t: Axial): Axial {
  // `0 - x` keeps −0 out of keys and comparisons.
  return { q: 0 - t.q - t.r, r: t.q };
}

/** Is this the lobby (no tile, no room)? */
export function isLobby(t: Axial): boolean {
  return t.q === 0 && t.r === 0;
}

/** Tile key "q,r" (the key of world_tiles, raids, the world map DTO). */
export function tileKey(q: number, r: number): string {
  return `${q},${r}`;
}

const KEY_RE = /^(-?\d{1,2}),(-?\d{1,2})$/;

/** Parse a tile key "q,r"; null on garbage (no "-0", no spaces, at most two digits a coordinate). */
export function parseTileKey(key: string): Axial | null {
  if (typeof key !== "string") return null;
  const m = KEY_RE.exec(key);
  if (!m) return null;
  const q = Number(m[1]);
  const r = Number(m[2]);
  return tileKey(q, r) === key ? { q, r } : null;
}

/** Map id of a hex tile: "hex/<layoutId>/<q>/<r>" (HW §2.2, TILE.MAP_ID_RE). */
export function hexMapId(layoutId: string, q: number, r: number): string {
  return `hex/${layoutId}/${q}/${r}`;
}

const MAP_ID_RE = new RegExp(TILE.MAP_ID_RE);

/** Parse a hex map id; null for the Steppe, garbage or "-0". Whether the tile exists is the layout's call. */
export function parseHexMapId(id: string): { layoutId: string; q: number; r: number } | null {
  if (typeof id !== "string" || !MAP_ID_RE.test(id)) return null;
  const [, layoutId, qs, rs] = id.split("/");
  const q = Number(qs);
  const r = Number(rs);
  if (hexMapId(layoutId!, q, r) !== id) return null;
  return { layoutId: layoutId!, q, r };
}

/**
 * Centre of a tile in the world frame, px: every tile is the TILE.HEX hexagon, so neighbours sit
 * 2A apart — (q · 3R/2, (2r + q) · A). Gate e of a tile and gate (e + 3) % 6 of its neighbour are
 * the same point of this frame. The world map (SVG) scales it down; nothing else needs it.
 */
export function tileCentrePx(t: Axial): { x: number; y: number } {
  const { R, A } = TILE.HEX;
  return { x: (t.q * 3 * R) / 2, y: (2 * t.r + t.q) * A };
}

/**
 * The six corners of a tile's hexagon in the world frame (the world map polygon), clockwise from
 * the north-east corner: corner k is the clockwise end of edge k (shared by edges k and k + 1).
 */
export function tileCornersPx(t: Axial): Array<{ x: number; y: number }> {
  const { R, A } = TILE.HEX;
  const c = tileCentrePx(t);
  const h = R / 2;
  return [
    { x: c.x + h, y: c.y - A },
    { x: c.x + R, y: c.y },
    { x: c.x + h, y: c.y + A },
    { x: c.x - h, y: c.y + A },
    { x: c.x - R, y: c.y },
    { x: c.x - h, y: c.y - A },
  ];
}
