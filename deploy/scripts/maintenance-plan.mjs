// Maintenance window of a breaking release (HW §15, MAINTENANCE in packages/shared/src/world-rules.ts):
// the banner on /play and in the feed 24 h before, the lobby entry closes 55 min before (one tile
// cycle + the lobby entry close), then every tile wipes and stays closed, and at the time itself the
// world is empty: web → hosts → iDos shell switch. Used by deploy/scripts/maintenance.sh.
//
//   node deploy/scripts/maintenance-plan.mjs <at, ISO 8601 UTC> [--now <ISO>] [--short-notice] [--json]
//   node deploy/scripts/maintenance-plan.mjs --phase '<stored JSON>' [--now <ISO>]
//
// Prints the timeline (or the stored value as JSON with --json). Exit 1 when the time is invalid, in
// the past, or closer than the banner lead without --short-notice. --phase prints the phase a stored
// value is in now (none / announced / closing / deploying), or `malformed` (exit 1) when the web would
// read it as no window at all. Plain Node 20, no dependencies.
// The two numbers mirror MAINTENANCE (a test keeps them equal): this runs on the VPS host, where the
// shared package is not built. parseWindow / phaseAt are the reference reading of the stored value: the
// web's reader (lib/maintenance/window.ts, HEX_WORLD_PLAN §5 п. 111 — not on hex-world yet) must agree
// with them (deploy-db.test.mjs checks both on a real database).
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

function isoMs(v) {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

/**
 * The stored economy_params.maintenance value as epoch ms, or null when it is missing or malformed
 * (the web then reads no window: no banner, the lobby stays open).
 * @returns {{ at: number, bannerFrom: number, lobbyCloseAt: number, note: string | null } | null}
 */
export function parseWindow(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const at = isoMs(value.at);
  const bannerFrom = isoMs(value.bannerFrom);
  const lobbyCloseAt = isoMs(value.lobbyCloseAt);
  if (at == null || bannerFrom == null || lobbyCloseAt == null) return null;
  if (!(bannerFrom <= lobbyCloseAt && lobbyCloseAt <= at)) return null;
  return { at, bannerFrom, lobbyCloseAt, note: typeof value.note === "string" && value.note ? value.note : null };
}

/** none → announced (bannerFrom) → closing (lobbyCloseAt) → deploying (at, until `cancel`). */
export function phaseAt(w, now) {
  if (!w || now < w.bannerFrom) return "none";
  if (now < w.lobbyCloseAt) return "announced";
  if (now < w.at) return "closing";
  return "deploying";
}

function main(argv) {
  if (argv[0] === "--phase") {
    let value;
    try {
      value = JSON.parse(argv[1] ?? "");
    } catch {
      value = null;
    }
    const nowArg = argv[2] === "--now" ? argv[3] : null;
    const now = nowArg ? parseUtc(nowArg) : Date.now();
    if (now == null) {
      console.error("[maintenance] --now must be ISO 8601 UTC");
      return 3;
    }
    const w = parseWindow(value);
    console.log(w ? phaseAt(w, now) : "malformed");
    return w ? 0 : 1;
  }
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
