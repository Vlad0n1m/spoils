"use client";

import { Client } from "colyseus.js";
import { resolveGameServerUrl } from "@/lib/game-server-url";
import { HOST_PATH_RE } from "@/lib/lobby/hex-dto";

/**
 * One Colyseus client per URL (HW §5.4, §7.6 step 7): the hex world puts every host of a world server
 * behind one public address with a path per host (`/h1` … `/h4`, `/h2b` for a green host), and a hop
 * joins room B on B's host path. The Steppe and a dev server use the bare URL (no path).
 */
const clients = new Map<string, Client>();

/**
 * `${base}${hostPath}` without a doubled slash; an empty / missing path is the base itself. A path that is not
 * one plain segment (HOST_PATH_RE, the same rule the join answer is read with) throws `bad_host_path`: the join
 * or the hop fails (the exit screen / the reconnect path) instead of quietly reaching the bare game-server URL.
 */
export function hostUrl(base: string, hostPath?: string | null): string {
  const b = base.replace(/\/+$/, "");
  if (!hostPath) return b;
  const p = hostPath.startsWith("/") ? hostPath : `/${hostPath}`;
  if (!HOST_PATH_RE.test(p)) throw Object.assign(new Error(`bad_host_path:${hostPath.slice(0, 32)}`), { code: "bad_host_path" });
  return `${b}${p}`;
}

/**
 * Resolves the Colyseus client for `hostPath` on world server `worldId` (the base URL from `/api/game-server`:
 * the world server's own address when GAME_SERVER_URL_BY_WORLD lists it, else geo / `GAME_SERVER_URL_BY_COUNTRY`,
 * see `resolveGameServerUrl`), created once per URL per page load.
 */
export async function getColyseusClient(hostPath?: string | null, worldId?: string | null): Promise<Client> {
  const url = hostUrl(await resolveGameServerUrl(worldId ?? null), hostPath);
  let c = clients.get(url);
  if (!c) {
    c = new Client(url);
    clients.set(url, c);
  }
  return c;
}
