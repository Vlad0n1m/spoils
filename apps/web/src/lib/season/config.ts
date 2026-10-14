/**
 * The current guild season (server only). Names only here and in docs; values live in the server env.
 *
 *   SPOILS_SEASON_ID    the season id (default "s1"; shared with the payment rails' prize pool,
 *                       lib/spoils-pay/config.ts currentSeasonId): the pass and the pool. Points are
 *                       journaled under it too, except in the preseason (below).
 *   SPOILS_SEASON_END   the season end, an ISO date / date-time ("2026-12-31T20:00:00Z"). Unset or
 *                       unreadable → no countdown on /season and the season never ends by itself.
 *                       After it: no new season points and no pass sales.
 *   SPOILS_SEASON_NAME  optional display name (default by id: s1 → "Season 1 — Founders").
 *   SPOILS_PRESEASON    GS §1 (WP-1): the preseason runs until the hex world launches — /season, the
 *                       Season tab and the pass purchase show PRESEASON_NOTE, and season points are
 *                       journaled and ranked as season SEASON.PRESEASON_ID (`s0`) while the pass and
 *                       the pool stay on SPOILS_SEASON_ID. On unless "0", "false" or "off". Turning it
 *                       off at the hex world launch is the points reset: the board then reads the
 *                       Season 1 rows only, `s0` stays in the journal (WP-11 moves this to `seasons`).
 */
import { SEASON } from "@extract/shared";
import { currentSeasonId } from "../spoils-pay/config";

type EnvSource = Readonly<Record<string, string | undefined>>;

const DEFAULT_NAMES: Readonly<Record<string, string>> = { s1: "Season 1 — Founders" };

export interface SeasonInfo {
  /** The pass and prize pool season (SPOILS_SEASON_ID). */
  id: string;
  /** The season id points are journaled and ranked under: SEASON.PRESEASON_ID in the preseason, else `id`. */
  pointsId: string;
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
  const preseason = preseasonOn(env);
  return {
    id,
    pointsId: preseason ? SEASON.PRESEASON_ID : id,
    name: custom ? custom.slice(0, 60) : (DEFAULT_NAMES[id] ?? `Season ${id.toUpperCase()}`),
    endsAt: seasonEnd(env),
    preseason,
  };
}

/** Which season a points read uses: `pointsId` for the rows, `id` for the pass (verified marks). */
export type SeasonKeys = Pick<SeasonInfo, "id" | "pointsId">;

/** The season is still running at `now` (no end set = running). */
export function seasonOpen(s: SeasonInfo, now: number): boolean {
  return s.endsAt === null || now < s.endsAt;
}
