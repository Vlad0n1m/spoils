/**
 * MapWorker (docs/HEX_WORLD.md §6.9): a hex tile map is generated off the main thread and comes back by
 * structured clone, the terrain grid transferred (no copy). When the iframe gives no worker (CSP, an old
 * WebView) or the worker fails, the map is built on the main thread under the `Crossing…` screen. The
 * phone budget (≤ 400 ms) is WP-6's measurement; plan B is a prebuilt `/api/world/tile/<mapId>.bin`.
 * Steppe ids keep the shared generateMap (one map, memoised there).
 */
import { installLockOverlay, isHexTileId, type MapData } from "@extract/shared";
import { buildTileMap } from "./map-build";

export { buildTileMap };

/**
 * A map that crossed the worker boundary, made whole on the main thread. The lock / site collision overlay
 * (locked-room gates and bars, the event yard's building sets) lives in module WeakMaps keyed by the
 * MapData object (map/locks.ts, map/query.ts): the worker's install stays in the worker, the structured
 * clone arrives without it, and getCollisionIndex would then build an index with no lock gates — client
 * prediction walking through locked rooms and yard sets. Installed again here, on the clone itself.
 */
export function adoptWorkerMap(m: MapData): MapData {
  installLockOverlay(m);
  return m;
}

/**
 * A worker answer later than this falls back to the main thread, and the worker is dropped for the page (a
 * worker that missed it is stuck or starved: the next hop must not wait on it again). Well under
 * HOP.ARRIVE_GRACE_MS (B places an arrival that has not connected by then) and 20× the phone budget.
 */
export const MAP_WORKER_TIMEOUT_MS = 8_000;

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
      if (!e.data.map) return p.reject(new Error(e.data.error ?? "map worker failed"));
      try {
        p.resolve(adoptWorkerMap(e.data.map));
      } catch (err) {
        p.reject(err);
      }
    };
    worker.onerror = (e) => failAll(e);
    // A map that does not deserialize would otherwise wait out the timeout.
    worker.onmessageerror = (e) => failAll(e);
    return worker;
  } catch {
    broken = true;
    return null;
  }
}

/** Tests: forget the worker and its failure (the next build makes a new one). */
export function resetMapWorkerForTests(): void {
  for (const p of pending.values()) clearTimeout(p.timer);
  pending.clear();
  worker = null;
  broken = false;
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
      // A missed deadline drops the worker for the page (failAll rejects this request and every other one
      // waiting on it; each builds on the main thread).
      const timer = setTimeout(() => failAll(new Error("map worker timeout")), MAP_WORKER_TIMEOUT_MS);
      pending.set(reqId, { resolve, reject, timer });
      w.postMessage({ reqId, mapId });
    });
  } catch {
    return buildTileMap(mapId);
  }
}
