"use client";

import { Client } from "colyseus.js";
import { resolveGameServerUrl } from "@/lib/game-server-url";

/**
 * One Colyseus client per URL (HW §5.4, §7.6 step 7): the hex world puts every host of a world server
 * behind one public address with a path per host (`/h1` … `/h4`, `/h2b` for a green host), and a hop
 * joins room B on B's host path. The Steppe and a dev server use the bare URL (no path).
 */
const clients = new Map<string, Client>();

/** `${base}${hostPath}` without a doubled slash; an empty / missing path is the base itself. */
export function hostUrl(base: string, hostPath?: string | null): string {
  const b = base.replace(/\/+$/, "");
  if (!hostPath) return b;
  const p = hostPath.startsWith("/") ? hostPath : `/${hostPath}`;
  return /^\/[a-z0-9]{1,8}$/i.test(p) ? `${b}${p}` : b;
}

/**
 * Resolves the Colyseus client for `hostPath` (URL from `/api/game-server` with geo or
 * `GAME_SERVER_URL_BY_COUNTRY`, see `resolveGameServerUrl`), created once per URL per page load.
 */
export async function getColyseusClient(hostPath?: string | null): Promise<Client> {
  const url = hostUrl(await resolveGameServerUrl(), hostPath);
  let c = clients.get(url);
  if (!c) {
    c = new Client(url);
    clients.set(url, c);
  }
  return c;
}
