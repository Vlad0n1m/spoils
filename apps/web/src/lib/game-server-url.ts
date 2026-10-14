import { publicEnv } from "@/lib/env";

/** Set to an ISO2 code (e.g. `KZ`) to request that shard from `/api/game-server` if listed in `GAME_SERVER_URL_BY_COUNTRY`. */
export const GAME_SERVER_PREFER_COUNTRY_STORAGE_KEY =
  "extract:game-server-prefer-country";

/** Per world server ("" = no world: the Steppe / geo URL), for the page lifetime. */
const cached = new Map<string, string>();
const inFlight = new Map<string, Promise<string>>();

function query(worldId: string | null): string {
  const p = new URLSearchParams();
  if (worldId) p.set("world", worldId);
  if (typeof window !== "undefined") {
    try {
      const cc = localStorage.getItem(GAME_SERVER_PREFER_COUNTRY_STORAGE_KEY)?.trim().toUpperCase();
      if (cc && /^[A-Z]{2}$/.test(cc)) p.set("cc", cc);
    } catch {
      /* private mode */
    }
  }
  const s = p.toString();
  return s ? `?${s}` : "";
}

/**
 * Resolves the Colyseus WebSocket URL. `worldId` (the hex world server of the join, HW §5.4, §12.5) asks for that
 * server's own address (GAME_SERVER_URL_BY_WORLD on the server, lib/game-server-pick.ts); without one, or when the
 * map does not list it: geo + `GAME_SERVER_URL_BY_COUNTRY`, with the optional per-browser override
 * {@link GAME_SERVER_PREFER_COUNTRY_STORAGE_KEY} (ISO2). An answer is cached per world server for the page
 * lifetime; a failed request is not: it returns the page's geo URL (else the build default) for this call only, so
 * one blip never pins a session's joins, hops and rejoins to a host that is not its world server's.
 */
export async function resolveGameServerUrl(worldId: string | null = null): Promise<string> {
  const world = worldId && /^[a-z0-9]{1,16}$/.test(worldId) ? worldId : null;
  const key = world ?? "";
  const hit = cached.get(key);
  if (hit) return hit;
  let p = inFlight.get(key);
  if (!p) {
    p = (async () => {
      if (typeof window === "undefined") return publicEnv.gameServerUrl;
      try {
        const res = await fetch(`/api/game-server${query(world)}`, { cache: "no-store" });
        if (!res.ok) throw new Error(`game_server_http_${res.status}`);
        const j = (await res.json()) as { url?: unknown };
        if (typeof j?.url === "string" && j.url.length > 0) {
          cached.set(key, j.url);
          return j.url;
        }
      } catch {
        /* fall through */
      }
      return cached.get("") ?? publicEnv.gameServerUrl;
    })().finally(() => {
      inFlight.delete(key);
    });
    inFlight.set(key, p);
  }
  return p;
}

/** Tests: forget every resolved URL. */
export function resetGameServerUrlForTests(): void {
  cached.clear();
  inFlight.clear();
}
