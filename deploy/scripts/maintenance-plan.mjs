// Maintenance window of a breaking release (HW §15, MAINTENANCE in packages/shared/src/world-rules.ts):
// the banner on /play and in the feed 24 h before, the lobby entry closes 55 min before (one tile
// cycle + the lobby entry close), then every tile wipes and stays closed, and at the time itself the
// world is empty: web → hosts → iDos shell switch. Used by deploy/scripts/maintenance.sh.
//
//   node deploy/scripts/maintenance-plan.mjs <at, ISO 8601 UTC> [--now <ISO>] [--short-notice] [--json]
//
// Prints the timeline (or the stored value as JSON with --json). Exit 1 when the time is invalid, in
// the past, or closer than the banner lead without --short-notice. Plain Node 20, no dependencies.
// The two numbers mirror MAINTENANCE (a test keeps them equal): this runs on the VPS host, where the
// shared package is not built.
import path from "node:path";
import { fileURLToPath } from "node:url";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
export const MAINTENANCE_MIRROR = {
  BANNER_BEFORE_MS: 24 * HOUR,
  LOBBY_CLOSE_BEFORE_MS: 55 * MINUTE,
};

/** Strict UTC ISO 8601 (`2026-11-02T03:00:00Z`, seconds optional): no local times on an ops command. */
export function parseUtc(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/.test(s)) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

/**
 * @param {number} at  epoch ms of the switch (the world is empty from here)
 * @param {number} now epoch ms
 * @returns {{ at: string, bannerFrom: string, lobbyCloseAt: string, problems: string[], shortNotice: boolean }}
 */
export function planWindow(at, now, { shortNotice = false } = {}) {
  const problems = [];
  const bannerFrom = at - MAINTENANCE_MIRROR.BANNER_BEFORE_MS;
  const lobbyCloseAt = at - MAINTENANCE_MIRROR.LOBBY_CLOSE_BEFORE_MS;
  if (at <= now) problems.push("the window is in the past");
  else if (lobbyCloseAt <= now) problems.push("less than 55 minutes ahead: the lobby could not close a full tile cycle before");
  else if (bannerFrom < now && !shortNotice) {
    problems.push("less than 24 hours ahead: players get the banner late (HW §15); pass --short-notice to accept");
  }
  return {
    at: new Date(at).toISOString(),
    bannerFrom: new Date(Math.max(bannerFrom, now)).toISOString(),
    lobbyCloseAt: new Date(lobbyCloseAt).toISOString(),
    problems,
    shortNotice: bannerFrom < now,
  };
}

function main(argv) {
  let atArg = null;
  let nowArg = null;
  let shortNotice = false;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--now") nowArg = argv[++i];
    else if (a === "--short-notice") shortNotice = true;
    else if (a === "--json") json = true;
    else if (!atArg) atArg = a;
    else {
      console.error(`[maintenance] unexpected argument ${a}`);
      return 3;
    }
  }
  const at = parseUtc(atArg);
  if (at == null) {
    console.error("[maintenance] time must be ISO 8601 UTC, e.g. 2026-11-02T03:00:00Z");
    return 1;
  }
  const now = nowArg ? parseUtc(nowArg) : Date.now();
  if (now == null) {
    console.error("[maintenance] --now must be ISO 8601 UTC");
    return 3;
  }
  const plan = planWindow(at, now, { shortNotice });
  if (plan.problems.length > 0) {
    for (const p of plan.problems) console.error(`[maintenance] ${p}`);
    return 1;
  }
  if (json) {
    // The value stored in economy_params.maintenance (read by the web: lobby, gates, banner).
    console.log(JSON.stringify({ at: plan.at, bannerFrom: plan.bannerFrom, lobbyCloseAt: plan.lobbyCloseAt }));
  } else {
    console.log(`banner on /play and in the feed  from ${plan.bannerFrom}${plan.shortNotice ? "  (short notice)" : ""}`);
    console.log(`lobby entry closes                ${plan.lobbyCloseAt}  (raids get "Maintenance in 45:00 — leave through T1")`);
    console.log(`world empty, deploy               ${plan.at}  (web → hosts → iDos shell switch)`);
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
