/**
 * VITE_SPOILS_GAME_SERVER_URL of the iDos shell build (HW §5.4, §15; HEX_WORLD_PLAN §1 WP-17: the host path
 * in the shell's game server URL). The hex world puts every game host of a world server behind one public
 * origin with a path per host: wss://game.spoils.gg/h1 … /h4, green /h1b … /h4b (deploy/nginx/spoils.conf).
 * The path is never part of this URL: the client takes it from the join answer (raids.host_path) and
 * connects to `${base}${hostPath}` (apps/web lib/colyseus.ts hostUrl), the base itself coming from
 * GET /api/game-server of the main server, with this value as the fallback when that call fails. So the
 * value is a bare ws(s):// origin; a path in it would double (…/h1/h2) and reach no host.
 *
 * Plain TypeScript without imports: vite.config.ts runs it at build time, deploy/scripts/idos-shell-url.test.mjs
 * tests it.
 */

/** The value, or the reason the build refuses it. `release`: a build for iDos (not `vite dev`). */
export function shellGameServerUrl(raw: string, release: boolean): { url: string } | { problem: string } {
  const value = raw.trim();
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return { problem: "VITE_SPOILS_GAME_SERVER_URL is not a URL (wss://game.<domain>)" };
  }
  if (u.protocol !== "ws:" && u.protocol !== "wss:") {
    return { problem: "VITE_SPOILS_GAME_SERVER_URL must be a ws:// or wss:// URL (wss://game.<domain>)" };
  }
  if (u.pathname !== "/" && u.pathname !== "") {
    return {
      problem:
        "VITE_SPOILS_GAME_SERVER_URL must be the bare game server origin (wss://game.<domain>): the client adds the " +
        "host path (/h1 … /h4b, raids.host_path) itself, a path here would double it",
    };
  }
  if (u.search || u.hash || u.username || u.password) {
    return { problem: "VITE_SPOILS_GAME_SERVER_URL must be the bare game server origin (no query, fragment or credentials)" };
  }
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
  // The shell runs on https://<titleid>.idos.games: a ws:// socket to a public host is mixed content.
  if (release && u.protocol === "ws:" && !local) {
    return { problem: "VITE_SPOILS_GAME_SERVER_URL must be wss:// for an iDos build (the shell page is https)" };
  }
  return { url: `${u.protocol}//${u.host}` };
}
