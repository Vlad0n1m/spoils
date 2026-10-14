/**
 * WP-6 bench worker (docs/HEX_BENCH.md): generates and hashes one hex tile per message and sends the
 * MapData back the way the client's MapWorker will (HW §6.9: structured clone, the terrain bytes
 * transferred). Bundled by scripts/bench/build.mjs for tile-gen-phone.html and loaded by /dev/hex-bench
 * through `new Worker(new URL(...))`.
 */
import { genTile, type WorkerGenReply, type WorkerGenRequest } from "./hex-bench";

const scope = globalThis as unknown as {
  onmessage: ((e: MessageEvent<WorkerGenRequest>) => void) | null;
  postMessage(message: WorkerGenReply, transfer?: Transferable[]): void;
};

scope.onmessage = (e) => {
  const { id, mapId, validate } = e.data;
  if (e.data.ping) return scope.postMessage({ id });
  try {
    const { map, sample } = genTile(mapId, validate);
    scope.postMessage({ id, sample, map }, [map.terrain.buffer]);
  } catch (err) {
    scope.postMessage({ id, error: err instanceof Error ? `${err.name}: ${err.message}` : String(err) });
  }
};
