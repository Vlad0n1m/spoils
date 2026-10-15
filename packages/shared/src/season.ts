/**
 * Guild seasons (docs/SPOILS_ECONOMY_V2.md «Цифры», docs/GUILDS.md «Сезон»): the season pass (a paid
 * «verified» mark) and the UTC calendar helpers of the lobby. Every number and deciding function of
 * the season points lives in the rules book (season-rules.ts, `SEASON_RULES`, docs/GUILD_SEASON_RULES.md):
 * WP-11 moved the v0 copies there (the knee, the PvP and verified limits, the season length, the board
 * order and its tie labels, extract / boss / PvP / verified points, the zero reasons). Seasons themselves
 * (ids, dates, the preseason `s0`) are rows of the `seasons` table (apps/web lib/season/config.ts).
 * Points never buy power and are never sold for SPOILS.
 */
import { SEASON_RULES, preseasonBannerLabel } from "./season-rules.js";

export const SEASON = {
  /** Season pass price in US cents, paid in SPOILS at the live rate ($5; 50 % owner / 50 % pool). */
  PASS_USD_CENTS: 500,
  /** Rows of the public guild leaderboard (SEASON_RULES.BOARD.TOP). */
  LEADERBOARD_SIZE: SEASON_RULES.BOARD.TOP,
} as const;

/**
 * The first season's name and title (a product name, not a rule; the `seasons` row of S1 carries the same
 * name, `scripts/season-start.ts`): the home page teaser and the preseason plate name it before that row exists.
 */
export const S1 = { NAME: "Season 1", TITLE: "Founders" } as const;

/**
 * GS §1 (Vlad 14.10): points earned before the hex world launches are the preseason (`s0`): they
 * reset at the launch, the pass bought now stays valid for Season 1. Shown on /season, in the
 * lobby's Season tab and next to the pass purchase while the preseason runs (preseasonBannerLabel).
 */
export const PRESEASON_NOTE = preseasonBannerLabel(S1.NAME);

/** "2026-10-12": the Monday (UTC) of the week holding `ms` (the preseason `s0` starts on a Monday, so its season weeks are these). */
export function seasonWeek(ms: number): string {
  const day = Math.floor(ms / 86_400_000);
  return new Date((day - ((day + 3) % 7)) * 86_400_000).toISOString().slice(0, 10);
}

/** "2026-10-14": the UTC day of `ms` (the verified daily bonus, the P-7 day limits). */
export function seasonDay(ms: number): string {
  return new Date(Math.floor(ms / 86_400_000) * 86_400_000).toISOString().slice(0, 10);
}
