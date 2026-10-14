/**
 * MapWorker (docs/HEX_WORLD.md §6.9): a hex tile map is generated off the main thread and comes back by
 * structured clone, the terrain grid transferred (no copy). When the iframe gives no worker (CSP, an old
 * WebView) or the worker fails, the map is built on the main thread under the `Crossing…` screen. The
 * phone budget (≤ 400 ms) is WP-6's measurement; plan B is a prebuilt `/api/world/tile/<mapId>.bin`.
 * Steppe ids keep the shared generateMap (one map, memoised there).
 */
import { generateMap, generateTile, installLockOverlay, isHexTileId, tileDefOfMapId, type MapData, type MapId } from "@extract/shared";

/** A worker answer later than this falls back to the main thread. */
export const MAP_WORKER_TIMEOUT_MS = 20_000;

/** Build a tile map without the shared memo (the client's MapCache holds it). Also the worker's body. */
export function buildTileMap(mapId: string): MapData {
  if (!isHexTileId(mapId)) return generateMap(mapId as MapId);
  const def = tileDefOfMapId(mapId);
  if (!def) throw new Error(`unknown hex map ${mapId}`);
  const m = generateTile(def, { validate: "basic" }).map;
  installLockOverlay(m);
  return m;
}

interface Pending {
  resolve: (m: MapData) => void;
  reject: (e: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

let worker: Worker | null = null;
let broken = false;
let seq = 0;
const pending = new Map<number, Pending>();

function failAll(err: unknown): void {
  broken = true;
  for (const [id, p] of pending) {
    clearTimeout(p.timer);
    p.reject(err);
    pending.delete(id);
  }
  try {
    worker?.terminate();
  } catch {
    /* gone */
  }
  worker = null;
}

function getWorker(): Worker | null {
  if (broken || typeof window === "undefined" || typeof Worker === "undefined") return null;
  if (worker) return worker;
  try {
    worker = new Worker(new URL("./map-worker.worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (e: MessageEvent<{ reqId: number; map?: MapData; error?: string }>) => {
      const p = pending.get(e.data.reqId);
      if (!p) return;
      pending.delete(e.data.reqId);
      clearTimeout(p.timer);
      if (e.data.map) p.resolve(e.data.map);
      else p.reject(new Error(e.data.error ?? "map worker failed"));
    };
    worker.onerror = (e) => failAll(e);
    return worker;
  } catch {
    broken = true;
    return null;
  }
}

/** Whether maps are built off the main thread on this page (false once the worker failed). */
export function mapWorkerAvailable(): boolean {
  return getWorker() !== null;
}

/** Generate a tile map in the worker; the main thread when there is none, it fails or it times out. */
export async function generateTileMap(mapId: string): Promise<MapData> {
  const w = isHexTileId(mapId) ? getWorker() : null;
  if (!w) return buildTileMap(mapId);
  const reqId = ++seq;
  try {
    return await new Promise<MapData>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(reqId);
        reject(new Error("map worker timeout"));
      }, MAP_WORKER_TIMEOUT_MS);
      pending.set(reqId, { resolve, reject, timer });
      w.postMessage({ reqId, mapId });
    });
  } catch {
    return buildTileMap(mapId);
  }
}
