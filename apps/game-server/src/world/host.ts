/**
 * Identity of a hex world host (WP-7; HW §5.4, HEX_WORLD_PLAN §5 p. 113). No side effects: env.ts (which
 * loads .env files) and the rooms both read it.
 */

/** "<world>-h<N>[b]" (deploy/scripts/check-hosts.mjs checks the same contract). */
const HOST_ID_RE = /^([a-z0-9]{1,16})-h([1-9]\d?)(b?)$/;
const WORLD_ID_RE = /^[a-z0-9]{1,16}$/;

/**
 * Identity of a hex world host (HW §5.4, plan §5 p. 113): its world server (WORLD_SERVER_ID, "eu1"), its
 * GAME_SERVER_ID ("eu1-h2") and the public path its rooms are reached on (GAME_HOST_PATH, "/h2"). null
 * when WORLD_SERVER_ID is unset: the process then runs the Steppe world directory (dev, the old tests).
 * Outside production an id or path off the contract is accepted (a local one-host world: any id, path "").
 */
export interface HostIdentity {
  worldId: string;
  serverId: string;
  hostPath: string;
}

export function hostIdentity(env: Record<string, string | undefined> = process.env): HostIdentity | null {
  const worldId = env.WORLD_SERVER_ID?.trim();
  if (!worldId) return null;
  return {
    worldId,
    serverId: (env.GAME_SERVER_ID?.trim() || `${worldId}-h1`).slice(0, 64),
    hostPath: env.GAME_HOST_PATH?.trim() ?? "",
  };
}

/** Production: WORLD_SERVER_ID, GAME_SERVER_ID = "<world>-h<N>[b]" and GAME_HOST_PATH = "/h<N>[b]", all three consistent. */
export function hostEnvProblem(env: Record<string, string | undefined> = process.env): string | null {
  const worldId = env.WORLD_SERVER_ID?.trim() ?? "";
  const id = env.GAME_SERVER_ID?.trim() ?? "";
  const path = env.GAME_HOST_PATH?.trim() ?? "";
  if (!WORLD_ID_RE.test(worldId)) return "WORLD_SERVER_ID (the hex world server, e.g. eu1) is required in production";
  const m = HOST_ID_RE.exec(id);
  if (!m || m[1] !== worldId) return "GAME_SERVER_ID must be <WORLD_SERVER_ID>-h<N> (green: -h<N>b) in production";
  if (path !== `/h${m[2]}${m[3]}`) return "GAME_HOST_PATH must be the last segment of GAME_SERVER_ID (/h<N>, green /h<N>b) in production";
  return null;
}
