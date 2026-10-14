/**
 * Build one map without the shared generateMap memo (the client's MapCache holds tile maps; the Steppe
 * stays memoised there). Shared by the main thread (map-worker.ts fallback) and the worker body
 * (map-worker.worker.ts) — kept apart from the Worker constructor so the worker chunk does not import
 * itself.
 */
import { generateMap, generateTile, installLockOverlay, isHexTileId, tileDefOfMapId, type MapData, type MapId } from "@extract/shared";

export function buildTileMap(mapId: string): MapData {
  if (!isHexTileId(mapId)) return generateMap(mapId as MapId);
  const def = tileDefOfMapId(mapId);
  if (!def) throw new Error(`unknown hex map ${mapId}`);
  const m = generateTile(def, { validate: "basic" }).map;
  installLockOverlay(m);
  return m;
}
