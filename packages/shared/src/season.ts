/**
 * Guild seasons (docs/SPOILS_ECONOMY_V2.md «Цифры», docs/GUILDS.md «Сезон»): the season pass (a paid
 * «verified» mark: only verified members can receive season prizes) and season points, the guild
 * leaderboard of a season. Points are earned in raids by any guild member (the pass is not needed to
 * earn) and go to the guild of the raid session — the guild the player was in when the raid was
 * entered from the lobby (GS P-1, docs/GUILD_SEASON_RULES.md); every member's own share is recorded
 * (the prize inside a guild is split by personal contribution). Shared by the web (lib/season) and
 * the lobby. Points never buy power and are never sold for SPOILS.
 * Preseason fixes (WP-1, docs/HEX_WORLD_PLAN.md): guild snapshot at entry (P-1), loot points only for
 * raid-found uniques (P-2, simplified for Steppe), boss and PvP points only when the killer extracts
 * (P-6, P-7), verified daily only for an 8-min raid with the pass at entry and 24 h tenure (P-8), PvP
 * day limits and the victim guild's age (part of P-7), a unique place on the board (P-15 without
 * reached_at), preseason points kept apart as `s0` (GS §1), the soft weekly knee instead of v0's hard
 * weekly cap (P-13 with the default K of plan §5 decision 39 — gaps 1 and 6 of the «guild-season» code
 * map, docs/code-maps/guild-season.md).
 *
 * WP-2's rules book (season-rules.ts, `SEASON_RULES`) holds the same numbers for v1. Until WP-11 moves
 * the callers there, these v0 copies stay here and must keep the same values: VERIFIED_DAILY_MAX
 * (= SEASON_RULES.VERIFIED_DAILY_MAX), VERIFIED_MIN_TENURE_MS (VERIFIED_TENURE_MS), PVP_KILLER_DAILY_MAX
 * (PVP.KILLER_DAILY), PVP_VICTIM_DAILY_MAX (PVP.VICTIM_DAILY), PVP_VICTIM_GUILD_MIN_AGE_MS
 * (PVP.VICTIM_GUILD_MIN_AGE_MS), S1_LENGTH_DAYS (LENGTH_DAYS), KNEE_K / KNEE_RATE (KNEE_K / KNEE_RATE);
 * preseasonWeekScore = guildWeek, verifiedDailySkip ≈ verifiedDaily,
 * pvpKillSkip ≈ pvpCounts, seasonBoardCompare / seasonTieStep ≈ compareGuilds / tieStep without
 * reached_at and donations, SEASON_TIE_LABEL = "Tied on points — ranked by " + TIE_STEP_LABEL. Names
 * here never repeat a season-rules.ts export (both are `export *` from index.ts).
 */
import { XP } from "./economy.js";
import type { ExitType } from "./types.js";

export const SEASON = {
  /** Season pass price in US cents, paid in SPOILS at the live rate ($5; 50 % owner / 50 % pool). */
  PASS_USD_CENTS: 500,
  /** An extract that qualifies for XP (≥ XP.MIN_ONMAP_MS on the map) pays this flat part … */
  EXTRACT_POINTS: 5,
  /**
   * … plus one point per this many CR of extracted loot value: the autosell CR of the junk haul (dog
   * tags excluded) + the reference CR value of uniques the game minted in this raid (GS P-2 on Steppe:
   * never gear from a loadout, the player's own or a guildmate's) …
   */
  LOOT_CR_PER_POINT: 100,
  /** … up to this many loot points per extract. */
  LOOT_MAX_POINTS: 25,
  /** Each boss killed (RaidStats.bossKills of the exit), only when the killer extracts (GS P-6). */
  BOSS_POINTS: 30,
  /**
   * Each ranked PvP kill (the PvP XP anti-farm rules: victim level ≥ 5, account ≥ 72 h old, ≤ 2
   * ranked kills per pair per 24 h) of a player of ANOTHER guild (the victim's session guild), only
   * when the killer extracts (GS P-7).
   */
  PVP_POINTS: 10,
  /**
   * Vlad 13.10: +5 a UTC day for each verified member who played a raid that day. GS P-8 (WP-1): the
   * raid lasted ≥ XP.MIN_ONMAP_MS on the map (any outcome), the pass was held at its entry and the
   * member had been in the session's guild ≥ VERIFIED_MIN_TENURE_MS at its entry.
   */
  VERIFIED_DAILY_POINTS: 5,
  /** GS P-8: guild tenure at the raid's entry for the verified daily bonus. */
  VERIFIED_MIN_TENURE_MS: 24 * 3600_000,
  /** GS P-8: verified daily bonuses one guild earns in a UTC day (`verified_guild_max`). */
  VERIFIED_DAILY_MAX: 20,
  /** GS P-7: counted kills of one killer in a UTC day (`killer_daily`). */
  PVP_KILLER_DAILY_MAX: 10,
  /** GS P-7: counted deaths of one victim in a UTC day, from any killer (`victim_daily`). */
  PVP_VICTIM_DAILY_MAX: 1,
  /** GS P-7: the victim's guild (of its session) exists at least this long (`victim_guild`). */
  PVP_VICTIM_GUILD_MIN_AGE_MS: 72 * 3600_000,
  /**
   * GS P-13, the guild's UTC week (Monday 00:00): all its points S of the week (every source, the
   * verified bonus too) count in full up to KNEE_K, the rest at KNEE_RATE —
   * W = min(S, K) + KNEE_RATE × max(S − K, 0) (preseasonWeekScore). A soft knee instead of v0's hard
   * weekly cap of 2,500: the cap pinned every active guild at the same total, so the verified bonus
   * decided the places (gap 1 of the «guild-season» code map) and the members who raided late in a
   * week earned nothing (gap 6). Plan §5 decision 39 (Vlad: yes): K = 8,000, rate 0.3 until econ-sim
   * fixes K in Rules v1.
   */
  KNEE_K: 8_000,
  /** GS P-13: the share of a guild's week above KNEE_K that counts. */
  KNEE_RATE: 0.3,
  /** Rows of the public guild leaderboard. */
  LEADERBOARD_SIZE: 100,
  /** GS §1: Season 1 runs this many days from the hex world launch (Vlad 14.10). */
  S1_LENGTH_DAYS: 100,
  /**
   * GS §1: the season id of points earned before the hex world launches (`s0`). The pass and the prize
   * pool keep the Season 1 id (SPOILS_SEASON_ID), so a preseason pass stays valid for Season 1.
   */
  PRESEASON_ID: "s0",
} as const;

/**
 * GS §1 (Vlad 14.10): points earned before the hex world launches are the preseason (`s0`): they
 * reset at the launch, the pass bought now stays valid for Season 1. Shown on /season, in the
 * lobby's Season tab and next to the pass purchase while the preseason runs.
 */
export const PRESEASON_NOTE = `Preseason — points reset when the hex world launches; Season 1 runs ${SEASON.S1_LENGTH_DAYS} days from launch. Your pass stays valid for Season 1.`;

export type SeasonPointSource = "extract" | "boss" | "pvp" | "verified_daily";
export const SEASON_POINT_SOURCES: readonly SeasonPointSource[] = ["extract", "boss", "pvp", "verified_daily"];
/**
 * The verified daily bonus (GS P-8): kept apart in the guild's week row (season_guild_weeks.bonus) so
 * the UI can show it; the knee (preseasonWeekScore) takes it together with the raid points.
 */
export function isBonusSource(s: SeasonPointSource): boolean {
  return s === "verified_daily";
}

const cnt = (v: number): number => (Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0);

/** SEASON.KNEE_RATE in basis points: the knee is integer arithmetic (the SQL board mirrors it). */
export const SEASON_KNEE_RATE_BPS = Math.round(SEASON.KNEE_RATE * 10_000);

/**
 * GS P-13: the counted week W of a guild with `s` points in the week — in full up to SEASON.KNEE_K,
 * the rest at SEASON.KNEE_RATE, rounded down (integer; lib/season/points.ts weekScoreSql is the same
 * in SQL). The v0 copy of season-rules.ts guildWeek.
 */
export function preseasonWeekScore(s: number): number {
  const S = cnt(s);
  return Math.min(S, SEASON.KNEE_K) + Math.floor((Math.max(0, S - SEASON.KNEE_K) * SEASON_KNEE_RATE_BPS) / 10_000);
}

/**
 * Points of one extract: 0 unless it qualifies for extract XP (exit "extract" after
 * XP.MIN_ONMAP_MS on the map), else EXTRACT_POINTS + min(LOOT_MAX_POINTS, floor(lootCr / LOOT_CR_PER_POINT)).
 */
export function extractPoints(exit: ExitType, onMapMs: number, lootCr: number): number {
  if (exit !== "extract" || !(Number.isFinite(onMapMs) && onMapMs >= XP.MIN_ONMAP_MS)) return 0;
  return SEASON.EXTRACT_POINTS + Math.min(SEASON.LOOT_MAX_POINTS, Math.floor(cnt(lootCr) / SEASON.LOOT_CR_PER_POINT));
}

/** "2026-10-12": the Monday (UTC) of the season week holding `ms` (the week's knee resets Monday 00:00 UTC). */
export function seasonWeek(ms: number): string {
  const day = Math.floor(ms / 86_400_000);
  return new Date((day - ((day + 3) % 7)) * 86_400_000).toISOString().slice(0, 10);
}

/** "2026-10-14": the UTC day of `ms` (the verified daily bonus). */
export function seasonDay(ms: number): string {
  return new Date(Math.floor(ms / 86_400_000) * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Why a preseason points row is not written: the codes of GS §2.12 that WP-1 applies (WP-11 stores them
 * as `zero_reason`; until then the row is simply not written).
 */
export type SeasonSkip =
  | "no_guild"
  | "guild_changed"
  | "short_session"
  | "not_extracted"
  | "verified_no_pass"
  | "verified_tenure"
  | "verified_guild_max"
  | "victim_guild"
  | "victim_daily"
  | "killer_daily";

const sameId = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The player's guild at the exit: its id and when the player joined it (guild_members.joined_at). */
export interface GuildNow {
  guildId: string;
  /** Wall ms the player joined this guild (a rejoin is a new membership with a new time). */
  joinedAt: number;
}

/**
 * GS P-1: the guild a raid session scores for — the snapshot taken when the raid was entered from the
 * lobby (raid_entries.guild_id), and only while the player is still in that same membership at the
 * exit. Joined a guild mid-raid → `no_guild`; left it (or it was disbanded) mid-raid → `guild_changed`,
 * also when the player came back to the same guild before the exit (the membership began after the
 * entry: `joinedAt > enteredAt`).
 */
export function sessionGuild(
  entryGuildId: string | null,
  now: GuildNow | null,
  enteredAt: number,
): { guildId: string; skip: null } | { guildId: null; skip: "no_guild" | "guild_changed" } {
  if (!entryGuildId) return { guildId: null, skip: "no_guild" };
  if (!now || !sameId(now.guildId, entryGuildId) || !(now.joinedAt <= enteredAt)) return { guildId: null, skip: "guild_changed" };
  return { guildId: entryGuildId, skip: null };
}

/**
 * GS P-6: boss points of one exit — SEASON.BOSS_POINTS per boss killed, only when the exit is an
 * extract (`not_extracted` otherwise: a killer who dies keeps the kill's XP, not the guild points).
 * `maxKills` bounds a malformed report.
 */
export function exitBossPoints(exit: ExitType, bossKills: number, maxKills = 16): { points: number; skip: "not_extracted" | null } {
  const kills = Math.min(maxKills, cnt(bossKills));
  if (kills === 0) return { points: 0, skip: null };
  if (exit !== "extract") return { points: 0, skip: "not_extracted" };
  return { points: kills * SEASON.BOSS_POINTS, skip: null };
}

export interface VerifiedDailyInput {
  /** The session's time on the map. */
  onMapMs: number;
  /** Wall ms of the session's entry. */
  enteredAt: number;
  /** Wall ms the season pass was granted, null without one. */
  passAt: number | null;
  /** Wall ms the player joined the session's guild. */
  joinedAt: number;
  /** Verified daily bonuses the guild already earned this UTC day. */
  guildToday: number;
}

/**
 * GS P-8: null when the session earns the verified daily bonus, else why not — a raid under
 * XP.MIN_ONMAP_MS on the map (any outcome counts), no pass at the entry, under VERIFIED_MIN_TENURE_MS
 * in the guild at the entry, or the guild's VERIFIED_DAILY_MAX for the day is spent.
 */
export function verifiedDailySkip(i: VerifiedDailyInput): SeasonSkip | null {
  if (!(Number.isFinite(i.onMapMs) && i.onMapMs >= XP.MIN_ONMAP_MS)) return "short_session";
  if (i.passAt === null || !(i.passAt <= i.enteredAt)) return "verified_no_pass";
  if (!(i.joinedAt <= i.enteredAt - SEASON.VERIFIED_MIN_TENURE_MS)) return "verified_tenure";
  if (cnt(i.guildToday) >= SEASON.VERIFIED_DAILY_MAX) return "verified_guild_max";
  return null;
}

export interface PreseasonPvpKillInput {
  /** The killer's exit is an extract (GS P-7: a kill scores on the killer's extraction). */
  killerExtracted: boolean;
  /** The killer's session guild. */
  killerGuildId: string;
  /** The victim's session guild (the snapshot of its raid entry), null without one. */
  victimGuildId: string | null;
  /** Wall ms the victim's guild was founded, null when it is gone (disbanded). */
  victimGuildFoundedAt: number | null;
  /**
   * Counted deaths of the victim in the UTC day of the kill, from any killer. Counted = the kill
   * credited points (a row with points > 0): a kill a later limit zeroes (S1: `account_week_max`) does
   * not use up the victim's day or the killer's limit. The preseason writes no zero rows.
   */
  victimToday: number;
  /** Counted kills of the killer in the UTC day of the kill (points > 0, as above). */
  killerToday: number;
  now: number;
}

/**
 * GS P-7, the preseason part (the kill is already ranked by the PvP XP rules): null when it counts,
 * else why not — the killer did not extract (`not_extracted`); the victim's session guild is none, the killer's own or younger than
 * PVP_VICTIM_GUILD_MIN_AGE_MS (`victim_guild`); the victim already counted PVP_VICTIM_DAILY_MAX times
 * today (`victim_daily`); the killer already counted PVP_KILLER_DAILY_MAX kills today (`killer_daily`).
 */
export function pvpKillSkip(i: PreseasonPvpKillInput): SeasonSkip | null {
  if (!i.killerExtracted) return "not_extracted";
  if (!i.victimGuildId || sameId(i.victimGuildId, i.killerGuildId)) return "victim_guild";
  if (i.victimGuildFoundedAt === null || !(i.victimGuildFoundedAt <= i.now - SEASON.PVP_VICTIM_GUILD_MIN_AGE_MS)) return "victim_guild";
  if (cnt(i.victimToday) >= SEASON.PVP_VICTIM_DAILY_MAX) return "victim_daily";
  if (cnt(i.killerToday) >= SEASON.PVP_KILLER_DAILY_MAX) return "killer_daily";
  return null;
}

/** One guild as the season board orders it (GS P-15 without `reached_at` and donations — WP-11). */
export interface SeasonBoardKey {
  points: number;
  /** Wall ms the guild was founded. */
  foundedAt: number;
  /** Lower-case uuid (Postgres orders uuids as their lower-case hex). */
  guildId: string;
}

/**
 * GS P-15: the board's strict total order — points ↓, founding date ↑, guild id ↑ — so no two guilds
 * share a place (`row_number`, lib/season/points.ts boardQuery mirrors it in SQL).
 */
export function seasonBoardCompare(a: SeasonBoardKey, b: SeasonBoardKey): number {
  return b.points - a.points || a.foundedAt - b.foundedAt || (a.guildId < b.guildId ? -1 : a.guildId > b.guildId ? 1 : 0);
}

/** The steps of the preseason order — a subset of season-rules.ts TieStep (WP-11 adds reached_at, donate). */
export type SeasonTieStep = "founded" | "guild_id";

/** The step of seasonBoardCompare that ordered two guilds with equal points (null when the points differ). */
export function seasonTieStep(a: SeasonBoardKey, b: SeasonBoardKey): SeasonTieStep | null {
  if (a.points !== b.points) return null;
  return a.foundedAt !== b.foundedAt ? "founded" : "guild_id";
}

/**
 * GS P-15 hint next to a guild that shares its points with a neighbour on the board: the same text
 * WP-11 builds from season-rules.ts (`Tied on points — ranked by ` + TIE_STEP_LABEL[step]).
 */
export const SEASON_TIE_LABEL: Readonly<Record<SeasonTieStep, string>> = {
  founded: "Tied on points — ranked by guild age",
  guild_id: "Tied on points — ranked by guild id",
};
