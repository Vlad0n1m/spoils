/**
 * World meta of the hex layouts this build ships (docs/HEX_WORLD.md §5.4, §6.9, §12.1): what the web
 * reads instead of generating maps — the worldDigest a host must match at boot (layout_mismatch), each
 * tile's map hash, zones, gates, yard, boss points and extracts. scripts/gen-world-meta.mjs writes one
 * module per layout (world-<layout>.ts, from worldMeta); hex-tile.test.ts compares it with a fresh
 * generation, so a generator change without a regenerated module fails CI.
 */
import { parseHexMapId } from "./coords.js";
import type { WorldMeta, WorldTileMeta } from "./tile.js";
import { WORLD_META_S1A } from "./world-s1a.js";

/** The generated world meta by layout id. */
export const WORLD_METAS: Readonly<Record<string, WorldMeta>> = Object.freeze({ s1a: WORLD_META_S1A });

/** The world meta of a layout this build ships, else null (never generates). */
export function worldMetaFile(layoutId: string): WorldMeta | null {
  return Object.hasOwn(WORLD_METAS, layoutId) ? WORLD_METAS[layoutId]! : null;
}

/** The meta of one hex tile by its map id ("hex/<layout>/<q>/<r>"), else null (unknown layout or tile). */
export function worldTileMeta(mapId: string): WorldTileMeta | null {
  const p = parseHexMapId(mapId);
  if (!p) return null;
  return worldMetaFile(p.layoutId)?.tiles.find((t) => t.mapId === mapId) ?? null;
}
