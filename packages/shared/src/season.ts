/**
 * Guild seasons (docs/SPOILS_ECONOMY_V2.md «Цифры», docs/GUILDS.md «Сезон»): the season pass (a paid
 * «verified» mark: only verified members can receive season prizes) and season points, the guild
 * leaderboard of a season. Points are earned in raids by any guild member (the pass is not needed to
 * earn) and go to the guild the player is in at that moment; every member's own share is recorded
 * (the prize inside a guild is split by personal contribution). Shared by the web (lib/season) and
 * the lobby. Points never buy power and are never sold for SPOILS.
 */
import { XP } from "./economy.js";
import type { ExitType } from "./types.js";

export const SEASON = {
  /** Season pass price in US cents, paid in SPOILS at the live rate ($5; 50 % owner / 50 % pool). */
  PASS_USD_CENTS: 500,
  /** An extract that qualifies for XP (≥ XP.MIN_ONMAP_MS on the map) pays this flat part … */
  EXTRACT_POINTS: 5,
  /** … plus one point per this many CR of extracted loot value (autosell CR of the haul + found gear) … */
  LOOT_CR_PER_POINT: 100,
  /** … up to this many loot points per extract. */
  LOOT_MAX_POINTS: 25,
  /** Each boss killed (RaidStats.bossKills of the exit). */
  BOSS_POINTS: 30,
  /**
   * Each ranked PvP kill (the PvP XP anti-farm rules: victim level ≥ 5, account ≥ 72 h old, ≤ 2
   * ranked kills per pair per 24 h) of a player who is in ANOTHER guild at that moment.
   */
  PVP_POINTS: 10,
  /** Vlad 13.10: +5 a UTC day for each verified member who played at least one raid that day. */
  VERIFIED_DAILY_POINTS: 5,
  /**
   * Raid points (extract, boss, PvP) one guild can earn in a UTC week (Monday 00:00): the rest of a
   * week's points are dropped, so no guild runs away in two days. The verified daily bonus is outside
   * the cap (≤ 20 × 5 a day by construction). An active 20-member guild reaches it in ~3–4 days.
   */
  WEEKLY_GUILD_CAP: 2_500,
  /** Rows of the public guild leaderboard. */
  LEADERBOARD_SIZE: 100,
} as const;

export type SeasonPointSource = "extract" | "boss" | "pvp" | "verified_daily";
export const SEASON_POINT_SOURCES: readonly SeasonPointSource[] = ["extract", "boss", "pvp", "verified_daily"];
/** Sources that count towards SEASON.WEEKLY_GUILD_CAP. */
export function cappedSource(s: SeasonPointSource): boolean {
  return s !== "verified_daily";
}

const cnt = (v: number): number => (Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0);

/**
 * Points of one extract: 0 unless it qualifies for extract XP (exit "extract" after
 * XP.MIN_ONMAP_MS on the map), else EXTRACT_POINTS + min(LOOT_MAX_POINTS, floor(lootCr / LOOT_CR_PER_POINT)).
 */
export function extractPoints(exit: ExitType, onMapMs: number, lootCr: number): number {
  if (exit !== "extract" || !(Number.isFinite(onMapMs) && onMapMs >= XP.MIN_ONMAP_MS)) return 0;
  return SEASON.EXTRACT_POINTS + Math.min(SEASON.LOOT_MAX_POINTS, Math.floor(cnt(lootCr) / SEASON.LOOT_CR_PER_POINT));
}

/** What `raw` points credit when the guild already has `weekSoFar` capped points this week. */
export function capPoints(raw: number, weekSoFar: number, cap: number = SEASON.WEEKLY_GUILD_CAP): number {
  return Math.max(0, Math.min(cnt(raw), cap - cnt(weekSoFar)));
}

/** "2026-10-12": the Monday (UTC) of the season week holding `ms` (the weekly cap turns Monday 00:00 UTC). */
export function seasonWeek(ms: number): string {
  const day = Math.floor(ms / 86_400_000);
  return new Date((day - ((day + 3) % 7)) * 86_400_000).toISOString().slice(0, 10);
}

/** "2026-10-14": the UTC day of `ms` (the verified daily bonus). */
export function seasonDay(ms: number): string {
  return new Date(Math.floor(ms / 86_400_000) * 86_400_000).toISOString().slice(0, 10);
}
