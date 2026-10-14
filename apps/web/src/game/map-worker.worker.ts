/**
 * The MapWorker body (map-worker.ts): `{reqId, mapId}` → `{reqId, map}` with the terrain grid
 * transferred, or `{reqId, error}`.
 */
import { buildTileMap } from "./map-worker";

interface WorkerScope {
  onmessage: ((e: MessageEvent<{ reqId: number; mapId: string }>) => void) | null;
  postMessage: (msg: unknown, transfer?: Transferable[]) => void;
}

const ctx = self as unknown as WorkerScope;
ctx.onmessage = (e) => {
  const { reqId, mapId } = e.data;
  try {
    const map = buildTileMap(mapId);
    const transfer: Transferable[] = map.terrain?.buffer ? [map.terrain.buffer as ArrayBuffer] : [];
    ctx.postMessage({ reqId, map }, transfer);
  } catch (err) {
    ctx.postMessage({ reqId, error: String(err) });
  }
};
