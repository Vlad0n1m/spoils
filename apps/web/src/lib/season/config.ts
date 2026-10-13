/**
 * The current guild season (server only). Names only here and in docs; values live in the server env.
 *
 *   SPOILS_SEASON_ID    the season id (default "s1"; shared with the payment rails' prize pool,
 *                       lib/spoils-pay/config.ts currentSeasonId).
 *   SPOILS_SEASON_END   the season end, an ISO date / date-time ("2026-12-31T20:00:00Z"). Unset or
 *                       unreadable → no countdown on /season and the season never ends by itself.
 *                       After it: no new season points and no pass sales.
 *   SPOILS_SEASON_NAME  optional display name (default by id: s1 → "Season 1 — Founders").
 *   SPOILS_PRESEASON    GS §1 (WP-1): the preseason runs until the hex world launches — /season, the
 *                       Season tab and the pass purchase show PRESEASON_NOTE. On unless "0", "false"
 *                       or "off" (set it off at the hex world launch; WP-11 moves this to `seasons`).
 */
import { currentSeasonId } from "../spoils-pay/config";

type EnvSource = Readonly<Record<string, string | undefined>>;

const DEFAULT_NAMES: Readonly<Record<string, string>> = { s1: "Season 1 — Founders" };

export interface SeasonInfo {
  id: string;
  name: string;
  /** Wall ms of the end, or null when SPOILS_SEASON_END is unset or unreadable. */
  endsAt: number | null;
  /** GS §1: points of this period reset when the hex world launches (SPOILS_PRESEASON). */
  preseason: boolean;
}

/** SPOILS_PRESEASON: on unless explicitly "0" / "false" / "off". */
export function preseasonOn(env: EnvSource = process.env): boolean {
  const raw = env.SPOILS_PRESEASON?.trim().toLowerCase();
  return !(raw === "0" || raw === "false" || raw === "off");
}

export function seasonEnd(env: EnvSource = process.env): number | null {
  const raw = env.SPOILS_SEASON_END?.trim();
  if (!raw) return null;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? t : null;
}

export function currentSeason(env: EnvSource = process.env): SeasonInfo {
  const id = currentSeasonId(env);
  const custom = env.SPOILS_SEASON_NAME?.trim();
  return {
    id,
    name: custom ? custom.slice(0, 60) : (DEFAULT_NAMES[id] ?? `Season ${id.toUpperCase()}`),
    endsAt: seasonEnd(env),
    preseason: preseasonOn(env),
  };
}

/** The season is still running at `now` (no end set = running). */
export function seasonOpen(s: SeasonInfo, now: number): boolean {
  return s.endsAt === null || now < s.endsAt;
}
