/**
 * The host's side of the assignment contract (WP-7; HW §5.4, plan §0.3 — WP-7 owns this file): W's answer
 * to GET /api/world/assignment (`WorldAssignment`, packages/shared/src/world-api.ts) is fetched and
 * parsed by net/web-api.ts and applied by TileDirectory.poll; this module holds what the host derives from
 * an assignment by itself:
 *   - `standaloneAssignment`: a dev host without a web (WEB_API_BASE_URL unset) runs every tile of one
 *     open level (WORLD_DEV_LEVEL, default L0) of the layout, nothing registered or settled;
 *   - `warmAssigned`: the static runtimes of the tiles the assignment opens (map, collision, walk grid,
 *     regions; per yard set — nav.ts), built before the process listens (HW §5.4) and then whenever an
 *     assignment names a (tile, yard set) the process has not built yet — between ticks, never inside a
 *     room's creation at its prewarm.
 */
import {
  OPEN_LEVEL,
  PROTOCOL_V,
  TILE,
  generateMap,
  hexLayout,
  tilesAtLevel,
  worldMetaFile,
  type MapId,
  type OpenLevel,
  type SiteKind,
  type WorldAssignment,
} from "@extract/shared";
import { siteKindIndex } from "../sim/match.js";
import { mapRuntime, siteMapRuntime, type MapRuntime } from "../sim/nav.js";
import type { HostIdentity } from "./host.js";

/**
 * Open level of a standalone dev host: WORLD_DEV_LEVEL (0–3) outside production, else L0 (OPEN_LEVEL Core).
 * Lets a local one-host world without a web run L1 (sector A, 9 tiles) and above.
 */
export function devLevel(env: Readonly<Record<string, string | undefined>> = process.env): OpenLevel {
  if (env.NODE_ENV === "production") return 0;
  const n = Number(env.WORLD_DEV_LEVEL?.trim());
  return Number.isInteger(n) && n >= 0 && n < OPEN_LEVEL.LEVELS.length ? (n as OpenLevel) : 0;
}

/**
 * Dev without a web (WEB_API_BASE_URL unset): a one-host world of the tiles of `level` (default
 * WORLD_DEV_LEVEL, else L0), the running and the next cycle of each open, no rows (nothing registers,
 * nothing settles).
 */
export function standaloneAssignment(identity: HostIdentity, now: number, level: OpenLevel = devLevel()): WorldAssignment {
  const layout = hexLayout(TILE.LAYOUT_ID);
  const open = new Set(tilesAtLevel(level, layout));
  return {
    worldId: identity.worldId,
    layoutId: layout.id,
    worldDigest: worldMetaFile(layout.id)?.worldDigest ?? "",
    protocolV: PROTOCOL_V,
    serverTime: now,
    level,
    maintenance: "none",
    tiles: layout.tiles.filter((t) => open.has(t.key)).map((t) => {
      const k = Math.floor((now - t.phase * TILE.PHASE_STEP_MS) / TILE.CYCLE_MS);
      return { key: t.key, mapId: t.mapId, tier: t.tier, cycles: [k, k + 1].map((cycle) => ({ cycle, open: true, rows: 0, siteKind: "idle" as SiteKind })) };
    }),
    neighbours: [],
    hops: [],
    plans: [],
    feed: { lines: [], cursor: 0 },
  };
}

/** The static runtime a tile room of (map, yard set) runs on — the same call as the Match constructor's. */
export function tileRuntime(mapId: string, siteKind: SiteKind): MapRuntime {
  const map = generateMap(mapId as MapId);
  return map.site ? siteMapRuntime(map, siteKindIndex(siteKind)) : mapRuntime(map);
}

export interface WarmResult {
  /** (tile, yard set) runtimes built by this call. */
  built: string[];
  ms: number;
}

/**
 * Builds the static runtime of every (tile, yard set) an open cycle of the assignment needs and `warmed`
 * does not list yet (then lists it). Generation is cached per map and yard set (shared generateMap, nav.ts),
 * so a room's creation at its prewarm finds everything built.
 */
export function warmAssigned(a: WorldAssignment, warmed: Set<string>): WarmResult {
  const t0 = performance.now();
  const built: string[] = [];
  for (const t of a.tiles) {
    for (const c of t.cycles) {
      if (!c.open) continue;
      const id = `${t.mapId}#${c.siteKind}`;
      if (warmed.has(id)) continue;
      warmed.add(id);
      try {
        tileRuntime(t.mapId, c.siteKind);
        built.push(id);
      } catch (e) {
        // A tile that cannot build fails its room at creation (logged there, retried); the others go on.
        console.error(`[tiles] warming ${t.key} (${id}) failed:`, e);
      }
    }
  }
  return { built, ms: performance.now() - t0 };
}
