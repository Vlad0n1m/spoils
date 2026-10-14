/**
 * WP-6 tile-generation bench core (docs/HEX_BENCH.md, docs/HEX_WORLD.md §6.9): times what a phone does
 * before it can draw a hex tile, without any DOM, so the same code runs in Node
 * (scripts/bench/tile-gen-node.mts), in a page's main thread, in a Worker (hex-bench-worker.ts) and on
 * the dev page /dev/hex-bench.
 *
 * One sample = one fresh tile (generateTile, never the generateMap memo), split into the phases the
 * client pays for:
 *   gen    generateTile(def, { validate }) — "basic" is what generateMap runs today; "none" is the
 *          generator alone (the client could skip validation: CI proves every s1a tile and mapHash
 *          against world-s1a.ts catches drift);
 *   hash   mapHash(map) — the client checks it against the tile's hash in world-s1a.ts (plan B too);
 *   finish installLockOverlay + getCollisionIndex + buildBushIndex — what the renderer builds on the
 *          main thread after the map arrives (buildMap), in the worker case after the structured clone.
 */
import {
  buildBushIndex,
  generateTile,
  getCollisionIndex,
  installLockOverlay,
  mapHash,
  tileDefOfMapId,
  worldMetaFile,
  type MapData,
} from "@extract/shared";

export type GenValidate = "none" | "basic" | "full";

export interface TileGenSample {
  mapId: string;
  tier: number;
  validate: GenValidate;
  genMs: number;
  hashMs: number;
  /** installLockOverlay + collision index + bush index (main thread, after the map is there). */
  finishMs: number;
  /** genMs + hashMs (+ finishMs when it ran in the same thread). */
  totalMs: number;
  /** mapHash equals the tile's hash in the shipped world meta. */
  hashOk: boolean;
}

export interface Summary {
  n: number;
  mean: number;
  p50: number;
  p95: number;
  max: number;
  min: number;
}

/** Map ids of every tile of a shipped layout (default s1a, 27 tiles), in world-meta order. */
export function layoutMapIds(layoutId = "s1a"): string[] {
  const meta = worldMetaFile(layoutId);
  if (!meta) throw new Error(`no world meta for layout ${layoutId}`);
  return meta.tiles.map((t) => t.mapId);
}

function expectedHash(mapId: string): string | null {
  const p = mapId.split("/");
  const meta = worldMetaFile(p[1] ?? "");
  return meta?.tiles.find((t) => t.mapId === mapId)?.hash ?? null;
}

/** genTile + finishTile calls in this JS realm (a page's main thread and each worker count apart). */
let realmTileCalls = 0;

/** How much tile work this realm has done: 0 before its first genTile / finishTile (a cold JIT). */
export function tileCallsInThisRealm(): number {
  return realmTileCalls;
}

/** Generate and hash one tile (the worker's part). */
export function genTile(mapId: string, validate: GenValidate, now: () => number = () => performance.now()): { map: MapData; sample: TileGenSample } {
  const def = tileDefOfMapId(mapId);
  if (!def) throw new Error(`unknown hex tile ${mapId}`);
  realmTileCalls++;
  const t0 = now();
  const { map } = generateTile(def, { validate });
  const t1 = now();
  const hash = mapHash(map);
  const t2 = now();
  return {
    map,
    sample: {
      mapId,
      tier: def.tier,
      validate,
      genMs: t1 - t0,
      hashMs: t2 - t1,
      finishMs: 0,
      totalMs: t2 - t0,
      hashOk: hash === expectedHash(mapId),
    },
  };
}

/** The main-thread part once a MapData is there (after a structured clone it has no cached indexes). */
export function finishTile(map: MapData, now: () => number = () => performance.now()): number {
  realmTileCalls++;
  const t0 = now();
  installLockOverlay(map);
  getCollisionIndex(map);
  buildBushIndex(map.bushes, map.width, map.height);
  return now() - t0;
}

/** Whole client path in one thread: generate, hash, finish. */
export function timeTile(mapId: string, validate: GenValidate, now: () => number = () => performance.now()): { map: MapData; sample: TileGenSample } {
  const r = genTile(mapId, validate, now);
  r.sample.finishMs = finishTile(r.map, now);
  r.sample.totalMs += r.sample.finishMs;
  return r;
}

/**
 * The hop prototype's walk through gate-neighbouring s1a tiles (axial q/r; hex-bench.test.ts checks every
 * step is a gate): T1 → T2 → T3 → T2 → T1 → T2 → T4 → T2 → T1 → T3 → T2 → T2 → back to the start.
 */
export const HOP_WALK: readonly string[] = ["1/0", "2/0", "3/-1", "2/-1", "1/-1", "2/-2", "3/-2", "2/-1", "1/0", "1/1", "2/0", "2/-1"];

export function hopPath(layoutId = "s1a"): string[] {
  return HOP_WALK.map((k) => `hex/${layoutId}/${k}`);
}

/** Nearest-rank percentiles of a sample (p in 0..100). */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return NaN;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i]!;
}

export function summarize(xs: readonly number[]): Summary {
  const s = [...xs].sort((a, b) => a - b);
  const mean = s.length ? s.reduce((a, b) => a + b, 0) / s.length : NaN;
  return { n: s.length, mean, p50: percentile(s, 50), p95: percentile(s, 95), max: s[s.length - 1] ?? NaN, min: s[0] ?? NaN };
}

/** Round every number of a summary to 0.1 ms (reports). */
export function roundSummary(s: Summary): Summary {
  const r = (v: number) => Math.round(v * 10) / 10;
  return { n: s.n, mean: r(s.mean), p50: r(s.p50), p95: r(s.p95), max: r(s.max), min: r(s.min) };
}

/** Bytes a MapData occupies in a structured clone, roughly (typed arrays exact, the rest JSON-sized). */
export function approxMapBytes(map: MapData): { terrain: number; other: number } {
  const terrain = map.terrain.byteLength;
  const rest = { ...map, terrain: undefined };
  return { terrain, other: JSON.stringify(rest).length };
}

/** Messages between a page and hex-bench-worker.ts. */
export interface WorkerGenRequest {
  id: number;
  mapId: string;
  validate: GenValidate;
  /** Only answer `{ id }`: the start-up handshake (a URL worker that WebKit refused never answers). */
  ping?: true;
}
export interface WorkerGenReply {
  id: number;
  sample?: TileGenSample;
  map?: MapData;
  error?: string;
}
