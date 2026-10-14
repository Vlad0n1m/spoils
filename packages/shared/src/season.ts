/**
 * Guild seasons (docs/SPOILS_ECONOMY_V2.md «Цифры», docs/GUILDS.md «Сезон»): the season pass (a paid
 * «verified» mark) and the UTC calendar helpers of the lobby. Every number and deciding function of
 * the season points lives in the rules book (season-rules.ts, `SEASON_RULES`, docs/GUILD_SEASON_RULES.md):
 * WP-11 moved the v0 copies there (the knee, the PvP and verified limits, the season length, the board
 * order and its tie labels, extract / boss / PvP / verified points, the zero reasons). Seasons themselves
 * (ids, dates, the preseason `s0`) are rows of the `seasons` table (apps/web lib/season/config.ts).
 * Points never buy power and are never sold for SPOILS.
 */
import { SEASON_RULES, preseasonBannerLabel, tieLabel, type TieStep } from "./season-rules.js";

export const SEASON = {
  /** Season pass price in US cents, paid in SPOILS at the live rate ($5; 50 % owner / 50 % pool). */
  PASS_USD_CENTS: 500,
  /** Rows of the public guild leaderboard (SEASON_RULES.BOARD.TOP). */
  LEADERBOARD_SIZE: SEASON_RULES.BOARD.TOP,
  /**
   * @deprecated The book's SEASON_RULES.LENGTH_DAYS (an alias, not a copy). Kept only for the home page teaser
   * (season-landing.tsx), a WP-1 / WP-15 file WP-11 does not edit (plan §0.3); WP-15 reads the book and drops it.
   */
  S1_LENGTH_DAYS: SEASON_RULES.LENGTH_DAYS,
} as const;

/**
 * @deprecated The book's tieLabel by step (an alias, not a copy). Kept only for the lobby's Season tab and
 * /season (season-tab.tsx, season-live.tsx — WP-1 / WP-15 files, plan §0.3), which print it from the row's
 * `tie`; the rows carry `tieLabel` already. WP-15 switches them to `tieLabel` and drops this.
 */
export const SEASON_TIE_LABEL: Readonly<Record<TieStep, string>> = {
  reached_at: tieLabel("reached_at"),
  donate: tieLabel("donate"),
  founded: tieLabel("founded"),
  guild_id: tieLabel("guild_id"),
};

/**
 * GS §1 (Vlad 14.10): points earned before the hex world launches are the preseason (`s0`): they
 * reset at the launch, the pass bought now stays valid for Season 1. Shown on /season, in the
 * lobby's Season tab and next to the pass purchase while the preseason runs (preseasonBannerLabel).
 */
export const PRESEASON_NOTE = preseasonBannerLabel("Season 1");

/** "2026-10-12": the Monday (UTC) of the week holding `ms` (the preseason `s0` starts on a Monday, so its season weeks are these). */
export function seasonWeek(ms: number): string {
  const day = Math.floor(ms / 86_400_000);
  return new Date((day - ((day + 3) % 7)) * 86_400_000).toISOString().slice(0, 10);
}

/** "2026-10-14": the UTC day of `ms` (the verified daily bonus, the P-7 day limits). */
export function seasonDay(ms: number): string {
  return new Date(Math.floor(ms / 86_400_000) * 86_400_000).toISOString().slice(0, 10);
}
