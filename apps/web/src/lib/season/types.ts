/**
 * JSON shapes of the season API and the /season page. The lobby's Season tab and /season read
 * GET /api/season and GET /api/season/me (players by nickname, guilds by tag); the v1 board reads
 * GET /api/season/board, /board/me, /rules, /digests (GS §6.8: rows carry the guild id; `bySource` and
 * `notCounted` are open maps — a new source or reason never breaks a client). Times are wall ms.
 */
import type { PrizeCheck, TieStep } from "@extract/shared";
import type { GuildLookDto } from "../guild/types";
import type { IntentDto } from "../spoils-pay/ledger";

export interface SeasonInfoDto {
  id: string;
  name: string;
  /** null = no end set (no countdown). */
  endsAt: number | null;
  open: boolean;
  /** GS §1: the preseason runs (points reset at the hex world launch; the preseason plate is shown). */
  preseason: boolean;
}

export interface SeasonGuildRowDto {
  /** null for a guild with no points yet (its own row only). */
  rank: number | null;
  tag: string;
  name: string;
  /** The season score (GS P-14: the best weeks' W). */
  points: number;
  members: number;
  /** Members holding this season's pass (eligible for prizes). */
  verified: number;
  /** GS P-15: another guild has the same score; the step that ordered them. */
  tie: TieStep | null;
  /** `Tied on points — ranked by …` (tieLabel), null without a tie. */
  tieLabel: string | null;
}

export interface SeasonPoolPublicDto {
  /** Whole SPOILS (decimal string): onchain + owed from iDos spends. */
  total: string;
  /** US dollars per SPOILS (Jupiter, cached), null when no fresh price. */
  usdPerSpoils: number | null;
  /** The public season pool wallet (anyone can check it on chain), null when unset. */
  wallet: string | null;
}

/** GET /api/season (public). */
export interface SeasonPublicDto {
  serverTime: number;
  season: SeasonInfoDto;
  pool: SeasonPoolPublicDto;
  leaderboard: SeasonGuildRowDto[];
  /** The signed-in caller's guild (also when outside the top). */
  mine: SeasonGuildRowDto | null;
  rules: {
    /** GS P-13: a guild's points in a week count in full up to this many (SEASON_RULES.KNEE_K) … */
    weekKnee: number;
    /** … and past it at this percent (SEASON_RULES.KNEE_RATE × 100). No hard weekly cap. */
    weekKneePct: number;
    /** Minutes on the map a raid needs for extract points and the verified bonus (XP.MIN_ONMAP_MS). */
    raidMinMinutes: number;
    extract: number;
    /** GS P-3: an extract row's ceiling (5 + depth + loot, SEASON_RULES.EXTRACT.MAX). */
    extractMax: number;
    lootCrPerPoint: number;
    lootMax: number;
    boss: number;
    pvp: number;
    /** GS P-7: counted kills per killer a UTC day. */
    pvpKillerDaily: number;
    /** GS P-7: the victim's guild must be at least this many hours old. */
    pvpGuildMinHours: number;
    verifiedDaily: number;
    /** GS P-8: hours in the guild before a raid earns the verified bonus. */
    verifiedTenureHours: number;
    passUsdCents: number;
    /** GS §1: Season 1 length in days from the hex world launch. */
    seasonDays: number;
    /** Founding a guild, US cents in SPOILS (GUILD.CREATE_USD_CENTS). */
    guildUsdCents: number;
    /** The pool's share of every SPOILS spend in percent (spoils-pay DEFAULT_SPLITS, pool line). */
    poolSpendPct: number;
  };
}

export interface SeasonMemberDto {
  nickname: string;
  points: number;
  verified: boolean;
  /** Still in the guild (former members whose rows count keep their contribution). */
  member: boolean;
  you: boolean;
}

/** GET /api/season/me (registered). */
export interface SeasonMeDto {
  serverTime: number;
  season: SeasonInfoDto;
  pass: { has: boolean; since: number | null; usdCents: number };
  guild: {
    tag: string;
    name: string;
    rank: number | null;
    /** GS P-15: the step that placed the guild among equal scores. */
    tie: TieStep | null;
    tieLabel: string | null;
    points: number;
    /**
     * This season week: raid points and the verified bonus as counted (S), what they count after the knee
     * (W, GS P-13, `counted` < points + bonus only past `knee`), the knee itself and the week's end.
     */
    week: { points: number; bonus: number; counted: number; knee: number; resetsAt: number };
    members: SeasonMemberDto[];
  } | null;
  /** The caller's contribution to their current guild this season. */
  myPoints: number;
}

/** POST /api/season/pass → the payment intent to pay with lib/spoils-pay (pay-client.ts payIntent). */
export interface SeasonPassBuyDto {
  intent: IntentDto;
}

// ---------------------------------------------------------------------------- v1 board (GS §6.8)

export type BoardStateDto = "live" | "closing" | "review" | "provisional" | "final";

/**
 * What a board row draws of the guild's look (GS §4.6 B-7, WP-12 guildLooks): the tag's colour and frame — the chip
 * GuildTag (components/menu/guild-look.tsx) draws; the rest of the look stays on /g/<TAG>.
 */
export type BoardLookDto = Pick<GuildLookDto, "tagColor" | "tagFrame">;

export interface BoardRowDto {
  /** Unique place (P-15). */
  pos: number;
  guildId: string;
  tag: string;
  /** The tag's colour and frame (B-7; views.ts reads guildLooks once per board page), null where not read. */
  look: BoardLookDto | null;
  name: string;
  disbanded: boolean;
  /** A staff member is in the guild (§5.8): `STAFF`, no prize place. */
  staff: boolean;
  /** Guild base level (WP-12 guild_bases; L1 without its row), null where not read. */
  baseLevel: number | null;
  members: number;
  verified: number;
  /** GS §6.1 `Home EU-1`: the guild's home server (WP-7 guilds.home_server_id) by its display name (worldServerName), null until set. */
  homeServer: string | null;
  /** Members holding the prize right now (Z-1…Z-5, claims.ts), null where not computed. */
  prizeEligible: number | null;
  /** Prize place 1…TOP_PLACES (staff, disbanded and removed guilds are skipped), null outside. */
  prizeRank: number | null;
  /** `1st` … `4–10`, or `No prize recipients`, `Staff guild — no prize`, `Removed: rule N`, `Disbanded`. */
  prizeStatus: string | null;
  /** Scope `season`: the season score (P-14); `week`: W of the week. */
  counted: number;
  /** Scope `season`: Σ S of the weeks; `week`: S of the week (the «raw» of weekCountedLabel). */
  raw: number;
  /** W of the scope's week (season scope: the current week). */
  w: number;
  /** S of the scope's week. */
  s: number;
  /** Counted points by source (open map). */
  bySource: Record<string, number>;
  /**
   * GS §2.8, P-12: the counted PvP (bySource.pvp) of weeks not closed yet — the week close may still cut it; the
   * board marks it `provisional`. 0 when every week of the scope is closed.
   */
  pvpProvisional: number;
  /**
   * Not counted: zero_reason codes, `rule:<N>` compensations, `held`, `left` (members who left before the roster
   * lock, M-4 — leftMembersPointsLabel), `joined_after_lock` (members outside the T−21 roster, GS §5.5), `knee`,
   * `best_weeks` (open map).
   */
  notCounted: Record<string, number>;
  /**
   * Places gained since yesterday's snapshot (season_board_daily): scope `season` — the season place; `week` of the
   * current week — the place on that week's board, only when yesterday was in the same week; null without one and
   * for the closed week (`prev`).
   */
  trend: number | null;
  tie: TieStep | null;
  tieLabel: string | null;
  /**
   * GS §6.1: the guild's top SEASON_RULES.BOARD.TOP_CONTRIBUTORS_PUBLIC contributors, public — Σ over the weeks of each
   * score holder's counted points × W / S (the members' list in full is for members only). Empty when not computed.
   */
  topContributors: Array<{ nickname: string; points: number }>;
}

/** The board header's live prize pool (GS §6.1): whole SPOILS, the places' shares (`prizePoolLabel`) and the NFTs. */
export interface BoardPoolDto {
  /** Whole SPOILS (decimal string) the season pool holds or is owed (lib/season/pool-balance.ts). */
  total: string;
  /** The public pool wallet (to check on chain), null when not configured. */
  wallet: string | null;
  /** `Prize: 1st 50% · 2nd 30% · 3rd 20%` (prizePoolLabel). */
  label: string;
  /** The places' shares in bps (SEASON_RULES.PRIZE.POOL_BPS) and NFTs (PRIZE.NFT), place 1 first. */
  places: Array<{ place: number; bps: number; nft: string }>;
}

/** GET /api/season/board (public). */
export interface BoardDto {
  season: { id: string; name: string; startsAt: number | null; endsAt: number | null; preseason: boolean };
  /** GS §6.1 honour: last week's top HONOR_PLACES, `Week N · #k`, shown for HONOR_DAYS (no SPOILS). */
  honor: Array<{ guildId: string; tag: string; place: number; weekNo: number; label: string }>;
  rulesVersion: string;
  scope: "season" | "week";
  /** The scope's week; 0 for `week=prev` in the season's first week (there is no last week: no rows). */
  weekNo: number;
  weekStart: number;
  /** The scope's week is closed (P-11 linked caps and P-12 PvP cuts written, season_week_digests); false: provisional. */
  weekClosed: boolean;
  state: BoardStateDto;
  /** From T−21 on: `Roster locked for prizes`. */
  rosterLocked: boolean;
  /** GS §6.1 header: the live prize pool; null when the caller did not read it. */
  pool: BoardPoolDto | null;
  updatedAt: number;
  rows: BoardRowDto[];
}

/** GET /api/season/board/daily (public): one day's board snapshot (GS §6.6 «Daily standings», season_board_daily). */
export interface DailyStandingsDto {
  season: { id: string; name: string };
  /** The snapshot's day (YYYY-MM-DD; taken at 00:10 UTC by cron season-week-close), null when there is none yet. */
  day: string | null;
  /** Days with a snapshot, newest first (≤ SEASON_RULES.LENGTH_DAYS + the preseason's). */
  days: string[];
  rows: Array<{
    pos: number;
    guildId: string;
    tag: string;
    /** The tag's colour and frame now (B-7), null for a guild without its row. */
    look: BoardLookDto | null;
    name: string;
    /** The season score (P-14) at the snapshot. */
    score: number;
    /** W of the snapshot's week (P-13) and the place on that week's board (null: not on it). */
    weekCounted: number;
    weekPos: number | null;
  }>;
}

/** One journal row of the caller (GS §6.3, §9.5). */
export interface MyPointRowDto {
  id: number;
  source: string;
  at: number;
  raw: number;
  points: number;
  /** zero_reason code and its label (ZERO_REASON_LABEL), null when counted in full. */
  reason: string | null;
  reasonLabel: string | null;
  /** A compensating row: the rule (`Removed: rule N`). */
  rule: string | null;
  held: boolean;
  /** The guild the row counts for (tag), null for a personal-only row. */
  guildTag: string | null;
  /**
   * GS §9.5 — where the row comes from: the tile tier (T1…T4; extract — the deepest of the session, boss and PvP — the
   * kill's tile) and the session's leg, null where the row has none (the verified bonus).
   */
  tier: number | null;
  leg: number | null;
  /**
   * The row's reference (season_points.ref_id): the raid entry (`extract`, `boss`), `kill:<id>` (`pvp`),
   * `<donation>:<event>` (`donate`, `trophy`), `<season>:<day>:<user>` (`verified_daily`). A compensating row carries
   * the reference of the row it voids.
   */
  ref: string;
  /** `pvp`: the victim's guild at the kill (P-7), null otherwise or when it no longer exists. */
  victimTag: string | null;
  /** `donate` / `trophy`: the donation's units × the resource's weight w (HW §9.1; guild_donations), null otherwise. */
  donate: { resource: string; units: number; w: number; eventId: string | null } | null;
}

/** GET /api/season/board/me (registered, no-store). */
export interface BoardMeDto {
  season: { id: string; name: string; preseason: boolean };
  weekNo: number;
  /**
   * GS §6.3 (WP-15): the caller's rows of this season week by source — raw (what the original rows would have been)
   * and counted (compensations included, rows under review count nothing) — and the week's bounds.
   */
  week: { start: number; end: number; bySource: Array<{ source: string; raw: number; counted: number }> };
  /** The caller's counted points this season (all their rows; the players' Season board value); 0 when not read. */
  seasonCounted: number;
  /**
   * The caller's own journal was read: `rows`, `week.bySource` and `seasonCounted` are real. False for `?journal=0`
   * (the guild board and the Season tab poll only the guild block and the pass).
   */
  journal: boolean;
  /** This season's pass (GS §7.1 Z-1; the Season tab and the pass window). */
  pass: { has: boolean; since: number | null; usdCents: number };
  /** P-11: the account's counted points this week and the limit label (weeklyAccountLimitLabel). */
  account: { weekCounted: number; weekLimit: number; label: string };
  guild: {
    guildId: string;
    tag: string;
    row: BoardRowDto | null;
    /** P_u of the prize split in milli-points (Z-1: rows after pass_at) and the share of S_g if the season ended now. */
    contributionMilli: number;
    share: number;
    shareLabel: string;
    /** The prize checklist (prizeEligible, GS §6.3) and its labels. */
    eligible: boolean;
    spoils: boolean;
    checks: PrizeCheck[];
    checkLabels: string[];
    /**
     * GS §6.1 (the own row at the bottom on every tab): the guild's row on the board of this week (`current`) and of
     * the last one (`prev`) — only when asked (`?weeks=1`, the board's week tabs), else absent; null when the guild
     * has nothing on that week's board (`prev` is always null in the season's first week: there is no last week).
     */
    weekRows?: { current: BoardRowDto | null; prev: BoardRowDto | null };
    /**
     * GS §6.3: every member's counted points this season (after the guild's weekly knee; members who left and still
     * count keep a line, `member` false) — the caller's own guild only, and only when asked (`?members=1`, the
     * Contribution tab), else absent.
     */
    members?: SeasonMemberDto[];
  } | null;
  /** The caller's latest rows (newest first). */
  rows: MyPointRowDto[];
}

/** GET /api/season/players (GS §6.2, WP-15): the players' season board (lib/season/players.ts). */
export interface PlayersSeasonDto {
  season: { id: string; name: string; preseason: boolean };
  /** `all` or the caller's guild (`My guild`). */
  scope: "all" | "guild";
  /** The caller's guild tag, null without a guild (or for anon / guests). */
  guildTag: string | null;
  updatedAt: number;
  /** Top SEASON_RULES.BOARD.TOP, ties share a rank. */
  rows: Array<{ rank: number; nickname: string; level: number; value: number; tag?: string; look?: BoardLookDto }>;
  /** The caller's place, null when not on the board. */
  me: { rank: number; value: number } | null;
  /** The caller can be ranked: false for anon, guests and staff (GS §5.8, §6.2). */
  ranked: boolean;
}

/** GET /api/season/rules (public). */
export interface RulesDto {
  season: { id: string; name: string; startsAt: number | null; endsAt: number | null; rulesVersion: string; rulesSha256: string | null };
  /** The running code's rules (SEASON_RULES_V) and the sha256 of its canonical JSON (rules-book.ts). */
  code: { version: string; sha256: string };
  /** The season's frozen hash equals the running code's. */
  frozenMatches: boolean | null;
  rules: Record<string, unknown>;
  changelog: Array<{ at: number; version: string; effectiveWeek: number | null; param: string; was: unknown; now: unknown; reason: string }>;
}

/** GET /api/season/digests (public). */
export interface DigestDto {
  season: string;
  weeks: Array<{
    week: string;
    weekNo: number;
    sha256: string;
    rows: number;
    closedAt: number;
    totals: Record<string, unknown>;
    /** GS §8.7 public voids of the week: per guild and rule, `−X pts (rule N)` (voidedPointsLabel); `tag` — the guild's. */
    voided: Array<{ guildId: string | null; tag: string | null; rule: string; points: number; label: string }>;
    /**
     * GS §8.7 the week's totals per guild as published (`totals`, digest.ts guildTotalLines): counted (journal points
     * before the weekly knee, voids subtracted), voided, held (under review) and counted by source — the most counted
     * first, with the guild's tag, name and look (B-7); `guildId` null: players without a guild.
     */
    guilds: DigestGuildDto[];
  }>;
}

export interface DigestGuildDto {
  guildId: string | null;
  /** Null for `guildId` null and for a guild row that no longer exists. */
  tag: string | null;
  name: string | null;
  look: BoardLookDto | null;
  counted: number;
  voided: number;
  held: number;
  bySource: Record<string, number>;
}
