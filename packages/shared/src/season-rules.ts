/**
 * Rules book, guild season (docs/GUILD_SEASON_RULES.md §1–§3, §5, §7): every number of the season
 * points and prizes and the deciding functions — extract, donate, trophy, boss, PvP and verified
 * points, the weekly knee, the season score, the strict guild order, score / prize holders, prize
 * eligibility (Z-1…Z-7) and the prize split. The web (lib/season), the board, the `You` checklist
 * and /season/rules import these; no number is written in the UI by hand (ui-numbers.test.ts).
 *
 * Fractional points (×0.5 multipliers, boss share, trophies) are summed per row and rounded down
 * once on the row. Money is in token base units (bigint) and is always rounded down; what cannot be
 * paid goes to the next season pool as explicit lines.
 *
 * WP-11 moved the v0 copies of season.ts here (the web engine is apps/web lib/season/{award,board,
 * week-close}.ts); `extractPoints` is exported from the package root under its own name (and the WP-2
 * alias `extractPointsV1`).
 */
import { XP } from "./economy.js";
import { itemDef } from "./item-defs.js";
import { RES_EVENTS, OIL, eventCapMax, eventCapUnits, tierEventBpMax, type ResAcq, type ResEventKind } from "./resource-events.js";
import { rvCents } from "./tile-loot.js";
import { SERVER, fmtMonthDay, fmtOrdinal, fmtPct, fmtThousands, gateKitCents, type DeepTier, type TileTier } from "./world-rules.js";

/** Bump on any change of a season rule (with a public changelog line once frozen). */
export const SEASON_RULES_V = "1.0-draft";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Season pool to the top 3 guilds: 50 / 30 / 20 % (Vlad) — one place per entry. */
const POOL_BPS = [5_000, 3_000, 2_000] as const;
/** "Top 10" (SEASON_RULES.TOP_PLACES): the last place with a season reward. */
const TOP_PLACES = 10;

export const SEASON_RULES = {
  // ---- §1 season and time
  /** Season length (Vlad), from the hex world launch day at 00:00 UTC. */
  LENGTH_DAYS: 100,
  /** Weeks count from starts_at: week = floor((at − starts_at) / 7 d) + 1; 15 weeks, the 15th lasts 2 days. */
  WEEK_DAYS: 7,
  WEEKS: 15,
  /** Roster lock (T−21), wallet deadline (T−14), re-auth for guild actions from T−30. */
  ROSTER_LOCK_DAYS: 21,
  WALLET_LOCK_DAYS: 14,
  REAUTH_FROM_DAYS: 30,
  /** Re-auth = a sign-in less than this ago, a wallet signature or a fresh iDos sign-in. */
  REAUTH_FRESH_MS: 10 * MIN,
  /** Donations count until the end of the extract week + this (and after T). */
  DONATE_GRACE_MS: 24 * HOUR,
  /** Provisional at T+5 d, 72 h for appeals, Final and payout at T+8 d. */
  REVIEW_DAYS: 5,
  APPEAL_MS: 72 * HOUR,
  FINAL_DAYS: 8,
  /**
   * GS §7.4 p. 4: a guild's score mix is compared with the median of the week's top 20 — ranked before any admin hold
   * or void (§8.7: a voided member does not give up the place).
   */
  REVIEW_MEDIAN_TOP: 20,
  /** Cron season-week-close runs at the week end + 24 h 10 min. */
  WEEK_CLOSE_AFTER_MS: 24 * HOUR + 10 * MIN,
  // ---- §2 sources
  /** P-1: members below this level score only personally. */
  MIN_LEVEL: 5,
  /** A counted session lasts at least this on the map (XP.MIN_ONMAP_MS, short_session). */
  MIN_SESSION_MS: XP.MIN_ONMAP_MS,
  /** P-3: 5 + depth + loot (≤ 25), ≤ 60. */
  EXTRACT: { BASE: 5, LOOT_MAX: 25, MAX: 60 },
  DEPTH: { 1: 0, 2: 5, 3: 15, 4: 30 } as Readonly<Record<TileTier, number>>,
  /** The deepest tier counts after this long on it in the session. */
  DEPTH_MIN_MS: 3 * MIN,
  /** One point per this many ¢ of raid-found value (junk CR at base price = ¢ on this scale). */
  LOOT_PER_POINT: 100,
  /** Session entered from the lobby with a stake below SERVER.ACTIVE: × this (low_stake). */
  LOW_STAKE_MULT: 0.5,
  /** P-4: points = w × DONATE_PTS_PER_BP × contest multiplier. */
  DONATE_PTS_PER_BP: 3,
  /** Not contested: × this (uncontested). */
  UNCONTESTED_MULT: 0.5,
  /** Contested for G: ≥ this PvP damage (dealt + taken) with qualified rivals in the event zone + 800 px. */
  CONTEST_DMG: 200,
  CONTEST_ZONE_EXTRA_PX: OIL.CONTEST_ZONE_EXTRA_PX,
  /** A qualified rival: a guild ≥ 72 h old with ≥ 3 members of level ≥ 5, no strong link to G. */
  CONTEST_RIVAL: { GUILD_MIN_AGE_MS: 72 * HOUR, MIN_MEMBERS: 3, MEMBER_MIN_LEVEL: 5 },
  /** P-5: trophy = this × P-4 (no contest multiplier), ≤ TROPHY_DAILY_MAX per guild per UTC day. */
  TROPHY_SHARE: 0.5,
  TROPHY_DAILY_MAX: 100,
  /** P-6: boss points × damage share (share ≥ BOSS_MIN_SHARE); no bosses on T1; Chemist gives none. */
  BOSS_POINTS: { 2: 30, 3: 45, 4: 60 } as Readonly<Record<DeepTier, number>>,
  BOSS_MIN_SHARE: 0.1,
  /** P-7: points by the tier of the kill. */
  PVP_POINTS: { 1: 10, 2: 10, 3: 15, 4: 20 } as Readonly<Record<TileTier, number>>,
  PVP: {
    /** The victim's guild exists ≥ 72 h and is legit: ≥ 1 000 counted non-PvP points over 7 days. */
    VICTIM_GUILD_MIN_AGE_MS: 72 * HOUR,
    LEGIT_MIN_POINTS: 1_000,
    LEGIT_WINDOW_DAYS: 7,
    /**
     * Ranked — "the PvP XP rules" (P-7): victim level ≥ 5, account ≥ 72 h, ≤ 2 kills of the pair in
     * 24 h, not a teammate. Read from XP, not copied: a change of the ranked rule moves both at once.
     */
    VICTIM_MIN_LEVEL: XP.PVP_VICTIM_MIN_LEVEL,
    VICTIM_ACCOUNT_MIN_AGE_MS: XP.PVP_VICTIM_MIN_AGE_MS,
    PAIR_KILLS_24H: XP.PVP_PAIR_PER_DAY,
    /** The victim was in the session at least this long. */
    VICTIM_MIN_SESSION_MS: 3 * MIN,
    /** One counted death of a victim per UTC day; ≤ 10 per killer and ≤ 10 per guild pair per day. */
    VICTIM_DAILY: 1,
    KILLER_DAILY: 10,
    PAIR_DAILY: 10,
  },
  /** P-8: +5 per UTC day per verified member with a ≥ 8 min session; ≤ 20 per guild per day; tenure ≥ 24 h. */
  VERIFIED_DAILY: 5,
  VERIFIED_DAILY_MAX: 20,
  VERIFIED_TENURE_MS: 24 * HOUR,
  /**
   * P-10: row ceilings — extract EXTRACT.MAX (a row is one exit), boss 4 × 60 and PvP 10 × 20 per
   * exit, donate cap × w × 3 per event, trophy half (rowCap).
   */
  ROW_CAP: { BOSS_KILLS_PER_EXIT: 4, PVP_KILLS_PER_EXIT: 10 },
  // ---- §3 week, season, place
  /** P-11: counted points per account per week. */
  ACCOUNT_WEEK_MAX: 3_000,
  /** P-12: PvP from one victim guild ≤ 10 % of its own non-PvP week; PvP ≤ 0.25 × non-PvP of the guild. */
  PVP_FROM_VICTIM_MAX: 0.1,
  PVP_SHARE_MAX: 0.25,
  /** P-13: W = min(S, K) + KNEE_RATE × max(S − K, 0). */
  KNEE_K: 8_000,
  KNEE_RATE: 0.3,
  /** P-14: the season score is the sum of the best 10 weeks of 15. */
  BEST_WEEKS: 10,
  // (A legit victim guild for P-7 — 1 000 non-PvP points in 7 days — is PVP.LEGIT_MIN_POINTS / LEGIT_WINDOW_DAYS.)
  /**
   * "Top 10" of GS §5.3, §5.4, §5.7, §7.4, §8.5: the places with a season reward (prizes 1–3,
   * cosmetics 4–10). After T−21 their kicks, leader transfers and disbands run BASE.TOP10_ACTION_DELAY_MS
   * late; a guild ever placed in it does not disband before Final; its members do not merge accounts
   * from T−21 to the payout; the review checks it (REVIEW_CHECKS) and pins its replays.
   */
  TOP_PLACES,
  // ---- §6 board
  /** Top 100 on the board; the top 3 of last week wear `Week N · #1/2/3` for 7 days (no SPOILS). */
  BOARD: { TOP: 100, CACHE_MS: 60_000, API_MEMO_MS: 30_000, TOP_CONTRIBUTORS_PUBLIC: 5, HONOR_PLACES: 3, HONOR_DAYS: 7, APPEAL_MAX_CHARS: 1_000 },
  /** Territory (phase 3, prestige only): weekly weight by tier. */
  TERRITORY_WEIGHT: { 1: 0, 2: 1, 3: 2, 4: 3 } as Readonly<Record<TileTier, number>>,
  // ---- §7 prizes
  PRIZE: {
    /** Season pool to the top 3 guilds: 50 / 30 / 20 % (Vlad). */
    POOL_BPS,
    /** NFT of the place for every recipient (Vlad 14.10). */
    NFT: ["gold", "silver", "bronze"],
    /** Places 4–10 (after the prize places, up to TOP_PLACES): season cosmetics to recipients by the same Z list. */
    COSMETIC_PLACES: [POOL_BPS.length + 1, TOP_PLACES],
    /** Cap per person = max(25 %, 1/n) of S_g (Vlad: default). */
    CAP_SHARE: 0.25,
    /** Unclaimed payouts go to the next pool after this; an NFT waits this long for a wallet, then `returned`. */
    UNCLAIMED_DAYS: 30,
    NFT_WALLET_WAIT_DAYS: 30,
  },
  /** Z-3: tenure ≥ 14 days in the guild; level ≥ 10; ≥ 10 sessions of ≥ 8 min this season, ≥ 5 of them extracts. */
  Z: { TENURE_DAYS: 14, MIN_LEVEL: 10, MIN_SESSIONS: 10, MIN_EXTRACTS: 5 },
  /**
   * Z-9 sister guilds (GS §7.2), any one is enough: ≥ 15 % of the sessions of either guild in squads
   * mixed with the other; ≥ 3 account pairs across them with `handoff` (§8.3); ≥ 1 shared wallet
   * funding root (`wallet_root`). At the review only the better placed of the two keeps its prize.
   */
  Z9: { MIXED_SQUAD_SHARE: 0.15, HANDOFF_PAIRS: 3, WALLET_ROOTS: 1 },
  /** Board text of the pass window (Z-1). */
  PASS_SHARE_NOTE: "Your prize share counts points from the day you get the pass.",
} as const;

export type PointSource = "extract" | "donate" | "trophy" | "boss" | "pvp" | "verified_daily";
export const POINT_SOURCES: readonly PointSource[] = ["extract", "donate", "trophy", "boss", "pvp", "verified_daily"];

// ---------------------------------------------------------------- zero reasons (§2.12)

export type ZeroReason =
  | "no_guild" | "guild_changed" | "level" | "staff" | "not_found" | "short_session" | "low_stake"
  | "not_extracted" | "foreign_resource" | "late_donation" | "uncontested" | "home_server" | "trophy_daily"
  | "boss_share" | "victim_guild" | "victim_unranked" | "victim_no_stake" | "victim_daily" | "killer_daily"
  | "pair_daily" | "verified_no_pass" | "verified_tenure" | "verified_guild_max" | "account_week_max"
  | "pvp_victim_share" | "pvp_share" | "held" | "row_cap" | "sanctioned";

/**
 * UI labels of the zero reasons (GS §2.12). Every number in them is read from SEASON_RULES — a
 * changed rule changes its label (rules-book.test.ts refuses a typed digit in a rule-module label).
 * PvP share of the week: PVP_SHARE_MAX is of the non-PvP points, so of S it is max / (1 + max).
 */
export const ZERO_REASON_LABEL: Readonly<Record<ZeroReason, string>> = {
  no_guild: "No guild at raid start",
  guild_changed: "Guild changed during raid",
  level: `Below level ${SEASON_RULES.MIN_LEVEL}`,
  staff: "Staff account",
  not_found: "Not raid-found",
  short_session: `Raid under ${SEASON_RULES.MIN_SESSION_MS / MIN} min`,
  low_stake: `Free-kit raid ×${SEASON_RULES.LOW_STAKE_MULT}`,
  not_extracted: "Not extracted",
  foreign_resource: "Not your guild's resource",
  late_donation: "Donated after the deadline",
  uncontested: `Uncontested event ×${SEASON_RULES.UNCONTESTED_MULT}`,
  home_server: "Not your guild's home server",
  trophy_daily: "Daily trophy limit",
  boss_share: `Boss damage under ${fmtPct(SEASON_RULES.BOSS_MIN_SHARE)}`,
  victim_guild: "Victim's guild not eligible",
  victim_unranked: "Victim not ranked",
  victim_no_stake: "Victim had no stake",
  victim_daily: "Victim already counted today",
  killer_daily: "Daily kill limit",
  pair_daily: "Daily limit vs this guild",
  verified_no_pass: "No pass at raid start",
  verified_tenure: `Tenure < ${SEASON_RULES.VERIFIED_TENURE_MS / HOUR} h`,
  verified_guild_max: "Guild verified limit",
  account_week_max: "Weekly account limit",
  pvp_victim_share: `PvP over ${fmtPct(SEASON_RULES.PVP_FROM_VICTIM_MAX)} of victim guild`,
  pvp_share: `PvP over ${fmtPct(SEASON_RULES.PVP_SHARE_MAX / (1 + SEASON_RULES.PVP_SHARE_MAX))} of week`,
  held: "Under review",
  row_cap: "Over the row limit",
  sanctioned: "Account sanctioned",
};

/** Rule number of each zero reason (`Removed: rule P-7`). */
export const ZERO_REASON_RULE: Readonly<Record<ZeroReason, string>> = {
  no_guild: "P-1", guild_changed: "P-1", level: "P-1", staff: "P-1", not_found: "P-2", short_session: "P-3",
  low_stake: "P-3", not_extracted: "P-6", foreign_resource: "P-4", late_donation: "P-4", uncontested: "P-4",
  home_server: "P-9", trophy_daily: "P-5", boss_share: "P-6", victim_guild: "P-7", victim_unranked: "P-7",
  victim_no_stake: "P-7", victim_daily: "P-7", killer_daily: "P-7", pair_daily: "P-7", verified_no_pass: "P-8",
  verified_tenure: "P-8", verified_guild_max: "P-8", account_week_max: "P-11", pvp_victim_share: "P-12",
  pvp_share: "P-12", held: "§8.7", row_cap: "P-10", sanctioned: "§8.4",
};

export const ZERO_REASONS = Object.keys(ZERO_REASON_LABEL) as ZeroReason[];

/** UI label of a zero_reason code; unknown codes (a newer server) read "Not counted". */
export function zeroReasonLabel(code: string | null | undefined): string {
  if (!code) return "";
  return Object.prototype.hasOwnProperty.call(ZERO_REASON_LABEL, code) ? ZERO_REASON_LABEL[code as ZeroReason] : "Not counted";
}

/** A point row before writing: raw = what it would be without the reason, points = what counts. */
export interface PointsResult {
  raw: number;
  points: number;
  reason: ZeroReason | null;
}

const fin = (v: number): number => (Number.isFinite(v) ? v : 0);
const cnt = (v: number): number => Math.max(0, Math.floor(fin(v)));

// ---------------------------------------------------------------- §1 time

/** End of a season that starts at `startsAt` (00:00 UTC of the launch day). */
export function seasonEndsAt(startsAt: number): number {
  return startsAt + SEASON_RULES.LENGTH_DAYS * DAY;
}

/**
 * Season week 1..15 holding `at`, or null outside the season. `endsAt` — the season row's end when it is not the
 * rule's (seasonEndsAt); null = an open end (the preseason `s0` runs until Season 1 starts: its weeks keep counting).
 */
export function seasonWeekNo(startsAt: number, at: number, endsAt: number | null = seasonEndsAt(startsAt)): number | null {
  if (!(at >= startsAt) || (endsAt !== null && !(at < endsAt))) return null;
  return Math.floor((at - startsAt) / (SEASON_RULES.WEEK_DAYS * DAY)) + 1;
}

/**
 * [start, end) of season week `week` (the last ends with the season: `endsAt`, as in seasonWeekNo; a week past the
 * end is empty, end = start).
 */
export function seasonWeekBounds(startsAt: number, week: number, endsAt: number | null = seasonEndsAt(startsAt)): { start: number; end: number } {
  const start = startsAt + (Math.max(1, Math.floor(week)) - 1) * SEASON_RULES.WEEK_DAYS * DAY;
  const end = start + SEASON_RULES.WEEK_DAYS * DAY;
  return { start, end: endsAt === null ? end : Math.max(start, Math.min(end, endsAt)) };
}

/** Key dates of a season (T = endsAt: the rule's seasonEndsAt unless the season row sets its own). */
export function seasonSchedule(startsAt: number, endsAt: number = seasonEndsAt(startsAt)): {
  endsAt: number; reauthFrom: number; rosterLockAt: number; walletLockAt: number; donateCloseAt: number;
  provisionalAt: number; appealsCloseAt: number; finalAt: number;
} {
  const T = endsAt;
  const r = SEASON_RULES;
  const provisionalAt = T + r.REVIEW_DAYS * DAY;
  return {
    endsAt: T,
    reauthFrom: T - r.REAUTH_FROM_DAYS * DAY,
    rosterLockAt: T - r.ROSTER_LOCK_DAYS * DAY,
    walletLockAt: T - r.WALLET_LOCK_DAYS * DAY,
    donateCloseAt: T + r.DONATE_GRACE_MS,
    provisionalAt,
    appealsCloseAt: provisionalAt + r.APPEAL_MS,
    finalAt: T + r.FINAL_DAYS * DAY,
  };
}

export type SeasonPhase = "upcoming" | "live" | "closing" | "review" | "provisional" | "final";
/** Scheduled state of the season (§6.5); `final` still needs the admin's Final. `endsAt` — as in seasonSchedule. */
export function seasonPhaseAt(startsAt: number, at: number, endsAt: number = seasonEndsAt(startsAt)): SeasonPhase {
  const s = seasonSchedule(startsAt, endsAt);
  if (at < startsAt) return "upcoming";
  if (at < s.endsAt) return "live";
  if (at < s.donateCloseAt) return "closing";
  if (at < s.provisionalAt) return "review";
  if (at < s.finalAt) return "provisional";
  return "final";
}

/** Last moment a resource extracted at `extractAt` counts for points when donated (P-4 p. 4). */
export function donateDeadline(startsAt: number, extractAt: number): number {
  const week = seasonWeekNo(startsAt, extractAt);
  if (week === null) return extractAt < startsAt ? startsAt - 1 : seasonEndsAt(startsAt) + SEASON_RULES.DONATE_GRACE_MS;
  return seasonWeekBounds(startsAt, week).end + SEASON_RULES.DONATE_GRACE_MS;
}

// ---------------------------------------------------------------- P-1, P-2, P-3

/** P-1: whose points. Null = the row may count for the session guild. */
export function p1Reason(i: {
  /** raid_entries.guild_id (snapshot at the lobby entry). */
  entryGuildId: string | null;
  /** The player's guild now (at the exit / the row). */
  guildIdNow: string | null;
  level: number;
  staff: boolean;
}): ZeroReason | null {
  if (i.staff) return "staff";
  if (!i.entryGuildId) return "no_guild";
  if (i.guildIdNow !== i.entryGuildId) return "guild_changed";
  if (!(i.level >= SEASON_RULES.MIN_LEVEL)) return "level";
  return null;
}

/** An item or junk stack of the exit for P-2. */
export interface FoundItem {
  def: string;
  qty: number;
  rarity: number;
  /** 0..100 %. */
  durPct: number;
  /** Uniques: items.origin ("mint", "alpha", "loadout", "store", …); junk stacks: absent. */
  origin?: string | null;
  foundBy: string | null;
  /** Uniques: items.found_entry_id. */
  foundEntryId?: string | null;
  scoredAt?: number | null;
  /** false: came from the guild storage (never "found"). */
  clean?: boolean;
}

/** P-2 "raid-found": created by the game in this session and first picked up by the extracting player. */
export function raidFound(it: FoundItem, userId: string, entryId: string): boolean {
  const d = itemDef(it.def);
  if (!d || it.foundBy !== userId || it.clean === false) return false;
  if (d.id === "junk_dogtag" || it.def.startsWith("res_")) return false;
  if (d.unique) {
    return (it.origin === "mint" || it.origin === "alpha") && it.foundEntryId === entryId && (it.scoredAt ?? null) === null;
  }
  return d.cat === "junk";
}

/** V of P-3: junk at its base value (no autosell, no free-kit ×0.5) + uniques RV × durability. */
export function lootValueOf(items: readonly FoundItem[], userId: string, entryId: string): number {
  let v = 0;
  for (const it of items) {
    if (!raidFound(it, userId, entryId)) continue;
    const d = itemDef(it.def)!;
    if (d.unique) v += (rvCents(it.def, it.rarity) * Math.max(0, Math.min(100, fin(it.durPct)))) / 100;
    else v += (d.value ?? 0) * cnt(it.qty);
  }
  return Math.floor(v);
}

/** Deepest tier the session spent ≥ DEPTH_MIN_MS on (tierMs[0..3] = T1..T4). */
export function deepestTier(tierMs: readonly number[]): TileTier {
  for (let t = 4; t >= 2; t--) if (fin(tierMs[t - 1] ?? 0) >= SEASON_RULES.DEPTH_MIN_MS) return t as TileTier;
  return 1;
}

/**
 * P-3 extract points: 5 + DEPTH[deepest tier] + min(25, floor(V / 100)), ≤ 60. Needs an extract (T1
 * or the paid T2 one) and a session (sum of legs) ≥ 8 min; a free-kit entry gets × LOW_STAKE_MULT.
 */
export function extractPoints(i: { extracted: boolean; onMapMs: number; tierMs: readonly number[]; lootValue: number; lowStake: boolean }): PointsResult {
  const e = SEASON_RULES.EXTRACT;
  const raw = Math.min(e.MAX, e.BASE + SEASON_RULES.DEPTH[deepestTier(i.tierMs)] + Math.min(e.LOOT_MAX, Math.floor(cnt(i.lootValue) / SEASON_RULES.LOOT_PER_POINT)));
  if (!i.extracted) return { raw, points: 0, reason: "not_extracted" };
  if (!(fin(i.onMapMs) >= SEASON_RULES.MIN_SESSION_MS)) return { raw, points: 0, reason: "short_session" };
  if (i.lowStake) return { raw, points: Math.floor(raw * SEASON_RULES.LOW_STAKE_MULT), reason: "low_stake" };
  return { raw, points: raw, reason: null };
}

// ---------------------------------------------------------------- P-4, P-5 resources

/** One donated unit (resource_units row with its acq chain). */
export interface DonatedUnit {
  /** BP per unit (w). */
  w: number;
  /** Guild the unit was minted to (by the receiver's session snapshot); null — solo / no guild. */
  mg: string | null;
  /** How the unit moved, from the mint to the donor, in order. */
  acq: readonly ResAcq[];
  /** Killer guild of the last corpse_kill step. */
  tg?: string | null;
  /** That kill passes the P-7 victim requirements (other legit guild, ranked, stake). */
  killCounts?: boolean;
  /** extracted_by. */
  extractedBy: string;
  /** Session guild of the extracting session, and whether the extractor was still in it at the exit. */
  exitGuildId: string | null;
  inGuildAtExit: boolean;
  /** Minted this season. */
  mintedThisSeason: boolean;
  /** Extract time (week of the points) and the donate deadline for it (donateDeadline). */
  deadlineAt: number;
  /** Extracted on G's home server (P-9). */
  homeServer: boolean;
  /** The event was contested for G (P-4 p. 5, contestedFor). */
  contested: boolean;
  /**
   * false once the unit has been in the guild storage (B-6, GS §4.5: `clean = false`, like an item):
   * a unit from the storage never scores, even when its extractor takes it back and donates it.
   */
  clean: boolean;
}

export interface UnitPoints extends PointsResult {
  source: "donate" | "trophy";
}

/** Own unit: minted to G and never left G's hands (acq ⊂ {mint, pass}). */
export function ownUnit(u: Pick<DonatedUnit, "mg" | "acq">, guildId: string): boolean {
  return u.mg === guildId && u.acq.length > 0 && u.acq.every((a) => a === "mint" || a === "pass");
}

/** Trophy: the last hand-over that is not a pass within G is a corpse_kill by G that passes P-7. */
export function trophyUnit(u: Pick<DonatedUnit, "acq" | "tg" | "killCounts">, guildId: string): boolean {
  for (let k = u.acq.length - 1; k >= 0; k--) {
    const a = u.acq[k];
    if (a === "pass") continue;
    return a === "corpse_kill" && u.tg === guildId && u.killCounts === true;
  }
  return false;
}

/**
 * Points of one donated unit for guild G by donor D (P-4, P-5): own units w × 3 × (1 or 0.5 when
 * uncontested), trophies w × 3 × 0.5 (no contest multiplier). A unit that went through the guild
 * storage (`clean = false`) or the market scores 0 (`foreign_resource`, P-4 p. 2, §4.5). Fractions
 * stay on the unit; a row sums its units and rounds down (sumPoints). The trophy daily cap is applied
 * on the row (trophyDailyCredit).
 */
export function unitPoints(u: DonatedUnit, ctx: { donorId: string; guildId: string; donorInGuild: boolean; donatedAt: number }): UnitPoints {
  const r = SEASON_RULES;
  const base = Math.max(0, fin(u.w)) * r.DONATE_PTS_PER_BP;
  const own = ownUnit(u, ctx.guildId);
  const trophy = !own && trophyUnit(u, ctx.guildId);
  const source: UnitPoints["source"] = trophy ? "trophy" : "donate";
  const raw = trophy ? base * r.TROPHY_SHARE : base;
  const zero = (reason: ZeroReason): UnitPoints => ({ source, raw, points: 0, reason });
  if (u.extractedBy !== ctx.donorId) return zero("foreign_resource");
  if (u.exitGuildId !== ctx.guildId || !u.inGuildAtExit || !ctx.donorInGuild) return zero("guild_changed");
  if (u.clean !== true || (!own && !trophy)) return zero("foreign_resource");
  if (!u.mintedThisSeason || !(ctx.donatedAt <= u.deadlineAt)) return zero("late_donation");
  if (!u.homeServer) return zero("home_server");
  if (trophy) return { source, raw, points: raw, reason: null };
  if (!u.contested) return { source, raw, points: raw * r.UNCONTESTED_MULT, reason: "uncontested" };
  return { source, raw, points: raw, reason: null };
}

/** A guild as a P-4 p. 5 rival candidate of the event. */
export interface ContestGuild {
  guildId: string;
  /** Guild age at the event. */
  ageMs: number;
  /** Members of level ≥ CONTEST_RIVAL.MEMBER_MIN_LEVEL. */
  membersAtLevel: number;
  /** Guilds this one has a strong account link with (§8.2: two accounts with direct strong edges of weight ≥ 3). */
  linkedGuilds: readonly string[];
}

/** P-4 p. 5: a qualified rival of G — another guild ≥ 72 h old with ≥ 3 members of level ≥ 5 and no strong link to G. */
export function qualifiedRival(rival: ContestGuild, guildId: string): boolean {
  const r = SEASON_RULES.CONTEST_RIVAL;
  return (
    rival.guildId !== guildId && fin(rival.ageMs) >= r.GUILD_MIN_AGE_MS && cnt(rival.membersAtLevel) >= r.MIN_MEMBERS &&
    !rival.linkedGuilds.includes(guildId)
  );
}

/**
 * One PvP hit of the event, as the EventLedger keeps it (HW §9.11): only hits during ACTIVE inside
 * the zone + CONTEST_ZONE_EXTRA_PX (the convoy: around the truck and its crates) are recorded.
 */
export interface ContestHit {
  /** Sides of the shooter and the target (guild by session snapshot, HW §9.4); null — a side without a guild. */
  from: string | null;
  to: string | null;
  dmg: number;
  /** The shooter passed OIL.CONTEST_MIN (canContest) at the hit: damage of a holder who cannot contest never counts. */
  fromCanContest: boolean;
}

/** P-4 p. 5: PvP damage G exchanged (dealt + taken) with qualified rivals, counting only shooters that can contest. */
export function contestDamage(guildId: string, hits: readonly ContestHit[], rivals: readonly ContestGuild[]): number {
  const ok = new Set(rivals.filter((r) => qualifiedRival(r, guildId)).map((r) => r.guildId));
  let d = 0;
  for (const h of hits) {
    if (!h.fromCanContest || !(fin(h.dmg) > 0)) continue;
    const dealt = h.from === guildId && h.to !== null && ok.has(h.to);
    const taken = h.to === guildId && h.from !== null && ok.has(h.from);
    if (dealt || taken) d += fin(h.dmg);
  }
  return d;
}

/** P-4 p. 5: is the event contested for G (≥ CONTEST_DMG exchanged with qualified rivals)? W decides it on DONE. */
export function contestedFor(guildId: string, hits: readonly ContestHit[], rivals: readonly ContestGuild[]): boolean {
  return contestDamage(guildId, hits, rivals) >= SEASON_RULES.CONTEST_DMG;
}

/** Row total of unit results: raw and points summed, rounded down once. */
export function sumPoints(rows: ReadonlyArray<Pick<PointsResult, "raw" | "points">>): { raw: number; points: number } {
  let raw = 0;
  let points = 0;
  for (const r of rows) {
    raw += fin(r.raw);
    points += fin(r.points);
  }
  return { raw: Math.floor(raw + 1e-9), points: Math.floor(points + 1e-9) };
}

/** Trophy points a guild may still credit today (P-5 TROPHY_DAILY_MAX). */
export function trophyDailyCredit(points: number, guildTrophyToday: number): PointsResult {
  const raw = cnt(points);
  const room = Math.max(0, SEASON_RULES.TROPHY_DAILY_MAX - cnt(guildTrophyToday));
  return raw <= room ? { raw, points: raw, reason: null } : { raw, points: room, reason: "trophy_daily" };
}

// ---------------------------------------------------------------- P-6, P-7, P-8

/**
 * P-6 boss points: BOSS_POINTS[tier] × damage share of the last HP life, share ≥ 10 %, extracted.
 * The result is fractional (45 × 0.37 = 16.65): the exit's boss row sums its bosses and rounds down
 * once (sumPoints, P-10), so two hits of 16.65 make 33, not 32.
 */
export function bossPoints(i: { tier: TileTier; share: number; extracted: boolean; chemist?: boolean }): PointsResult {
  if (i.tier === 1 || i.chemist) return { raw: 0, points: 0, reason: null };
  const share = Math.max(0, Math.min(1, fin(i.share)));
  const raw = SEASON_RULES.BOSS_POINTS[i.tier] * share;
  if (share < SEASON_RULES.BOSS_MIN_SHARE) return { raw, points: 0, reason: "boss_share" };
  if (!i.extracted) return { raw, points: 0, reason: "not_extracted" };
  return { raw, points: raw, reason: null };
}

/** Minimum victim stake for P-7: SERVER.ACTIVE on T1–T2, GATE.KIT_CENTS of the tier on T3/T4. */
export function pvpVictimStakeMin(tier: TileTier): number {
  return tier >= 3 ? gateKitCents(tier) : SERVER.ACTIVE.MIN_STAKE_CENTS;
}

export interface PvpKillInput {
  /** Tier of the tile where the kill happened. */
  tier: TileTier;
  killerExtracted: boolean;
  killerGuildId: string | null;
  victimGuildId: string | null;
  victimGuildAgeMs: number;
  /** Counted non-PvP points of the victim's guild over the last 7 days. */
  victimGuildNonPvp7d: number;
  victimLevel: number;
  victimAccountAgeMs: number;
  /** Earlier kills of this killer–victim pair in the last 24 h. */
  pairKills24h: number;
  teammates: boolean;
  /** stakeCentsOf of the victim at death. */
  victimStakeCents: number;
  /** The victim's session time before the death. */
  victimOnMapMs: number;
  /** Counted today: deaths of this victim (any killer), kills of this killer, kills killer guild → victim guild. */
  victimCountedToday: number;
  killerCountedToday: number;
  pairGuildCountedToday: number;
}

/** P-7: does a PvP kill count for the killer's guild? Checks in the order of the rule. */
export function pvpCounts(i: PvpKillInput): PointsResult {
  const p = SEASON_RULES.PVP;
  const raw = SEASON_RULES.PVP_POINTS[i.tier];
  const zero = (reason: ZeroReason): PointsResult => ({ raw, points: 0, reason });
  if (!i.killerExtracted) return zero("not_extracted");
  if (!i.victimGuildId || i.victimGuildId === i.killerGuildId || !(i.victimGuildAgeMs >= p.VICTIM_GUILD_MIN_AGE_MS) || !(i.victimGuildNonPvp7d >= p.LEGIT_MIN_POINTS)) {
    return zero("victim_guild");
  }
  if (
    i.teammates || !(i.victimLevel >= p.VICTIM_MIN_LEVEL) || !(i.victimAccountAgeMs >= p.VICTIM_ACCOUNT_MIN_AGE_MS) ||
    !(cnt(i.pairKills24h) < p.PAIR_KILLS_24H) || !(i.victimOnMapMs >= p.VICTIM_MIN_SESSION_MS)
  ) {
    return zero("victim_unranked");
  }
  if (!(i.victimStakeCents >= pvpVictimStakeMin(i.tier))) return zero("victim_no_stake");
  if (cnt(i.victimCountedToday) >= p.VICTIM_DAILY) return zero("victim_daily");
  if (cnt(i.killerCountedToday) >= p.KILLER_DAILY) return zero("killer_daily");
  if (cnt(i.pairGuildCountedToday) >= p.PAIR_DAILY) return zero("pair_daily");
  return { raw, points: raw, reason: null };
}

/** P-8: the verified daily bonus of one member for one UTC day. */
export function verifiedDaily(i: { session8m: boolean; passAtEntry: boolean; tenureMsAtEntry: number; guildVerifiedToday: number }): PointsResult {
  const raw = SEASON_RULES.VERIFIED_DAILY;
  if (!i.session8m) return { raw, points: 0, reason: "short_session" };
  if (!i.passAtEntry) return { raw, points: 0, reason: "verified_no_pass" };
  if (!(i.tenureMsAtEntry >= SEASON_RULES.VERIFIED_TENURE_MS)) return { raw, points: 0, reason: "verified_tenure" };
  if (cnt(i.guildVerifiedToday) >= SEASON_RULES.VERIFIED_DAILY_MAX) return { raw, points: 0, reason: "verified_guild_max" };
  return { raw, points: raw, reason: null };
}

/**
 * P-10: ceiling of one row; a row above it is written with 0 and an alert. donate / trophy: the
 * event cap × w × DONATE_PTS_PER_BP of THAT event (`kind`; `cap` — its world_events.cap, else the
 * tier's cap under RES_EVENTS.CAP_MODE; T4 electronics 400 × 3 × 3 = 3 600 in "units" mode), trophy
 * half of it; without `kind` the tier bound tierEventBpMax × DONATE_PTS_PER_BP (the dearest kind of
 * the tier: T4 serum 400 × 5 = 2 000 BP in "units" mode, TIER_CAP in "bp" mode). 0 on a tier the kind
 * does not run on.
 */
export function rowCap(source: PointSource, tier: TileTier = 4, kind?: ResEventKind, cap?: number): number {
  const r = SEASON_RULES;
  const eventBp = (): number => {
    if (tier === 1) return 0;
    if (kind === undefined) return tierEventBpMax(tier);
    if (eventCapUnits(kind, tier, "bp") === 0) return 0;
    const units = cap !== undefined && Number.isFinite(cap) ? Math.min(Math.max(0, Math.floor(cap)), eventCapMax(kind, tier)) : eventCapUnits(kind, tier);
    return units * RES_EVENTS.KINDS[kind].w;
  };
  switch (source) {
    case "extract":
      return r.EXTRACT.MAX;
    case "boss":
      return r.ROW_CAP.BOSS_KILLS_PER_EXIT * r.BOSS_POINTS[4];
    case "pvp":
      return r.ROW_CAP.PVP_KILLS_PER_EXIT * r.PVP_POINTS[4];
    case "donate":
      return eventBp() * r.DONATE_PTS_PER_BP;
    case "trophy":
      return Math.floor(eventBp() * r.DONATE_PTS_PER_BP * r.TROPHY_SHARE);
    case "verified_daily":
      return r.VERIFIED_DAILY;
  }
}

// ---------------------------------------------------------------- §3 week and season

/** P-11: what a row credits when the account already has `weekSoFar` counted points this week. */
export function accountWeekCredit(points: number, weekSoFar: number): PointsResult {
  const raw = cnt(points);
  const room = Math.max(0, SEASON_RULES.ACCOUNT_WEEK_MAX - cnt(weekSoFar));
  return raw <= room ? { raw, points: raw, reason: null } : { raw, points: room, reason: "account_week_max" };
}

/**
 * P-12 PvP cuts at the week close: (a) PvP from one victim guild ≤ 10 % of that guild's non-PvP week;
 * (b) the guild's PvP after (a) ≤ 0.25 × its non-PvP week. Cuts are spread over the PvP rows by
 * prorate() as compensating rows.
 */
export function pvpWeekCuts(i: { nonPvp: number; byVictim: ReadonlyArray<{ victimGuildId: string; pvp: number; victimNonPvp: number }> }): {
  victimCuts: Array<{ victimGuildId: string; cut: number }>;
  shareCut: number;
  pvpAfter: number;
} {
  const r = SEASON_RULES;
  // One allowance per victim guild: entries of the same guild (rows passed one by one) are summed
  // first, else each copy would get its own 10 % and the cap would multiply.
  const merged = new Map<string, { victimGuildId: string; pvp: number; victimNonPvp: number }>();
  for (const v of i.byVictim) {
    const m = merged.get(v.victimGuildId);
    if (m) {
      m.pvp += cnt(v.pvp);
      m.victimNonPvp = Math.max(m.victimNonPvp, cnt(v.victimNonPvp));
    } else merged.set(v.victimGuildId, { victimGuildId: v.victimGuildId, pvp: cnt(v.pvp), victimNonPvp: cnt(v.victimNonPvp) });
  }
  const victimCuts: Array<{ victimGuildId: string; cut: number }> = [];
  let after = 0;
  for (const v of merged.values()) {
    const allowed = Math.floor(cnt(v.victimNonPvp) * r.PVP_FROM_VICTIM_MAX + 1e-9);
    const cut = Math.max(0, cnt(v.pvp) - allowed);
    if (cut > 0) victimCuts.push({ victimGuildId: v.victimGuildId, cut });
    after += cnt(v.pvp) - cut;
  }
  const allowedShare = Math.floor(cnt(i.nonPvp) * r.PVP_SHARE_MAX + 1e-9);
  const shareCut = Math.max(0, after - allowedShare);
  return { victimCuts, shareCut, pvpAfter: after - shareCut };
}

/** Spread `cut` over rows proportionally (largest remainder, ties by index); never more than a row has. */
export function prorate(rows: readonly number[], cut: number): number[] {
  const vals = rows.map(cnt);
  const total = vals.reduce((s, v) => s + v, 0);
  const c = Math.min(cnt(cut), total);
  if (c === 0 || total === 0) return vals.map(() => 0);
  const exact = vals.map((v) => (v * c) / total);
  const out = exact.map(Math.floor);
  let rest = c - out.reduce((s, v) => s + v, 0);
  const order = exact.map((x, k) => ({ k, f: x - Math.floor(x) })).sort((a, b) => b.f - a.f || a.k - b.k);
  for (const o of order) {
    if (rest <= 0) break;
    if (out[o.k]! < vals[o.k]!) {
      out[o.k]!++;
      rest--;
    }
  }
  return out;
}

/** P-13: counted week W of a guild with S counted points (soft knee at K, integer). */
export function guildWeek(s: number): number {
  const S = cnt(s);
  const K = SEASON_RULES.KNEE_K;
  const rateBps = Math.round(SEASON_RULES.KNEE_RATE * 10_000);
  return Math.min(S, K) + Math.floor((Math.max(0, S - K) * rateBps) / 10_000);
}

/** P-14: season score = the sum of the BEST_WEEKS best W. */
export function seasonScore(weeks: readonly number[]): number {
  return [...weeks].map(cnt).sort((a, b) => b - a).slice(0, SEASON_RULES.BEST_WEEKS).reduce((s, v) => s + v, 0);
}

/**
 * Contribution P_u of a member to the guild prize, in milli-points (integer, deterministic):
 * Σ_w c(u, g, w) × W(g, w) / S(g, w) over rows with at ≥ pass_at (the caller passes those c).
 */
export function contributionMilli(weeks: ReadonlyArray<{ c: number; s: number; w: number }>): number {
  let p = 0;
  for (const wk of weeks) {
    const s = cnt(wk.s);
    if (s === 0) continue;
    p += Math.floor((cnt(wk.c) * cnt(wk.w) * 1000) / s);
  }
  return p;
}

/** One counted point row of a member for the prize contribution (season_points). */
export interface ContributionRow {
  /** Row time (the Z-1 pass filter compares it with pass_at). */
  at: number;
  /** Counted points of the row (compensations negative). */
  points: number;
  /** Season week the row counts in (a donation counts in its extract week, P-4 p. 4). */
  week: number;
  /**
   * A compensating row (`voids_id`, §8.7): the time of the row it voids. The pass filter reads it
   * instead of `at` — a P-11 / P-12 / review cut written after pass_at for points earned before it
   * must not take P away for points that never were in P.
   */
  voidsAt?: number | null;
}

/**
 * P_u of a member in milli-points from their rows in guild g (GS §7.3, Z-1): only rows with
 * at ≥ pass_at count (a compensating row by the time of the row it voids, `voidsAt`) — a late pass
 * gives the NFT, but the SPOILS share only from points after it;
 * c(u, g, w) is summed per week and weighted by W / S of g that week (contributionMilli). No pass — 0.
 */
export function prizeContributionMilli(rows: readonly ContributionRow[], passAt: number | null, guildWeeks: Readonly<Record<number, { s: number; w: number }>>): number {
  if (passAt === null) return 0;
  const byWeek = new Map<number, number>();
  for (const r of rows) if ((r.voidsAt ?? r.at) >= passAt) byWeek.set(r.week, (byWeek.get(r.week) ?? 0) + fin(r.points));
  const weeks: Array<{ c: number; s: number; w: number }> = [];
  for (const [week, c] of [...byWeek].sort((a, b) => a[0] - b[0])) {
    const g = guildWeeks[week];
    if (g) weeks.push({ c, s: g.s, w: g.w });
  }
  return contributionMilli(weeks);
}

/** A guild on the board (P-15). */
export interface GuildStanding {
  guildId: string;
  score: number;
  /** When the score reached its final value (time of that row); null = never (0 points). */
  reachedAt: number | null;
  donatePoints: number;
  foundedAt: number;
}

export type TieStep = "reached_at" | "donate" | "founded" | "guild_id";
export const TIE_STEP_LABEL: Readonly<Record<TieStep, string>> = {
  reached_at: "who got there first",
  donate: "donation points",
  founded: "guild age",
  guild_id: "guild id",
};

/**
 * P-15 strict total order: score ↓ → reachedAt ↑ → donation points ↓ → founded ↑ → guildId. Returns
 * < 0 when `a` ranks above `b`; 0 only for the same guild.
 */
export function compareGuilds(a: GuildStanding, b: GuildStanding): number {
  if (a.score !== b.score) return b.score - a.score;
  const ra = a.reachedAt ?? Number.MAX_SAFE_INTEGER;
  const rb = b.reachedAt ?? Number.MAX_SAFE_INTEGER;
  if (ra !== rb) return ra - rb;
  if (a.donatePoints !== b.donatePoints) return b.donatePoints - a.donatePoints;
  if (a.foundedAt !== b.foundedAt) return a.foundedAt - b.foundedAt;
  return a.guildId < b.guildId ? -1 : a.guildId > b.guildId ? 1 : 0;
}

/** GS P-15 hint next to a guild that shares its score with a neighbour: "Tied on points — ranked by guild age". */
export function tieLabel(step: TieStep): string {
  return `Tied on points — ranked by ${TIE_STEP_LABEL[step]}`;
}

/** The step that broke a tie on points (`Tied on points — ranked by <step>`), null when the scores differ. */
export function tieStep(a: GuildStanding, b: GuildStanding): TieStep | null {
  if (a.score !== b.score) return null;
  if ((a.reachedAt ?? Number.MAX_SAFE_INTEGER) !== (b.reachedAt ?? Number.MAX_SAFE_INTEGER)) return "reached_at";
  if (a.donatePoints !== b.donatePoints) return "donate";
  if (a.foundedAt !== b.foundedAt) return "founded";
  return "guild_id";
}

// ---------------------------------------------------------------- §5.5 score and prize holders

/** How a membership ended: left (own will, account deletion, merge), kicked (incl. recruit term), disbanded. */
export type MemberEnd = "left" | "kicked" | "disbanded";
/** One row of guild_member_history. */
export interface MembershipSpan {
  userId: string;
  guildId: string;
  joinedAt: number;
  endedAt: number | null;
  end: MemberEnd | null;
}

/**
 * Holder of g at t by the LATEST membership in g that began by t: open at t — a member; ended by a
 * kick — a holder until the user joins another guild (by t); ended by leaving or a disband — not a
 * holder. An earlier kick does not survive a later return and voluntary leave (M-4: the leaver's
 * points leave the score and the prize right goes).
 */
function holderAt(spans: readonly MembershipSpan[], guildId: string, t: number): boolean {
  let last: MembershipSpan | null = null;
  for (const s of spans) {
    if (s.guildId !== guildId || s.joinedAt > t) continue;
    if (s.endedAt === null || s.endedAt > t) return true;
    if (last === null || s.endedAt > last.endedAt! || (s.endedAt === last.endedAt && s.joinedAt > last.joinedAt)) last = s;
  }
  if (last === null || last.end !== "kicked") return false;
  const kickedAt = last.endedAt!;
  // A kicked member stays a holder until they join another guild (a join at the kick instant counts).
  return !spans.some((s) => s.guildId !== guildId && s.joinedAt >= kickedAt && s.joinedAt <= t);
}

/**
 * M-8 score holder of guild g at `at` (one user's spans, any guilds): before the roster lock —
 * current members and members kicked from g who have not joined another guild; from the lock on —
 * the roster at the lock in full (later leavers and kicked included, later joiners not).
 */
export function isScoreHolder(spans: readonly MembershipSpan[], guildId: string, at: number, lockAt: number): boolean {
  return holderAt(spans, guildId, at < lockAt ? at : lockAt);
}

/** M-8 prize holder: a score holder who did not leave g of their own will (a kick keeps the right). */
export function isPrizeHolder(spans: readonly MembershipSpan[], guildId: string, at: number, lockAt: number): boolean {
  if (at < lockAt) return holderAt(spans, guildId, at);
  if (!holderAt(spans, guildId, lockAt)) return false;
  return !spans.some((s) => s.guildId === guildId && s.end === "left" && s.endedAt !== null && s.endedAt >= lockAt && s.endedAt <= at);
}

function byUser(spans: readonly MembershipSpan[]): Map<string, MembershipSpan[]> {
  const m = new Map<string, MembershipSpan[]>();
  for (const s of spans) {
    const l = m.get(s.userId);
    if (l) l.push(s);
    else m.set(s.userId, [s]);
  }
  return m;
}

/** Score holders of guild g at `at` (sorted user ids) from the membership history of everyone. */
export function scoreHolders(spans: readonly MembershipSpan[], guildId: string, at: number, lockAt: number): string[] {
  return [...byUser(spans)].filter(([, s]) => isScoreHolder(s, guildId, at, lockAt)).map(([u]) => u).sort();
}

/** Prize holders of guild g at `at` (sorted user ids). */
export function prizeHolders(spans: readonly MembershipSpan[], guildId: string, at: number, lockAt: number): string[] {
  return [...byUser(spans)].filter(([, s]) => isPrizeHolder(s, guildId, at, lockAt)).map(([u]) => u).sort();
}

// ---------------------------------------------------------------- §7.1 prize eligibility

export type SanctionKind =
  | "warn" | "strike" | "chat_hide" | "chat_mute" | "chat_shadow" | "chat_ban" | "name_reset" | "reports_ignored"
  | "no_points" | "no_prize" | "ban";
export const SANCTION_KINDS: readonly SanctionKind[] = [
  "warn", "strike", "chat_hide", "chat_mute", "chat_shadow", "chat_ban", "name_reset", "reports_ignored", "no_points", "no_prize", "ban",
];
/** Sanctions that remove the prize right (Z-5). */
export const PRIZE_BLOCKING_SANCTIONS: readonly SanctionKind[] = ["no_prize", "ban"];

export type PrizeCheckKey = "pass" | "roster" | "tenure" | "level" | "sessions" | "extracts" | "sanctions" | "staff" | "wallet" | "one_prize";
export interface PrizeCheck {
  key: PrizeCheckKey;
  rule: "Z-1" | "Z-2" | "Z-3" | "Z-5" | "Z-6" | "Z-7";
  ok: boolean;
  have: number | string | boolean | null;
  need: number | string | boolean | null;
}

export interface PrizeEligibilityInput {
  userId: string;
  seasonStartsAt: number;
  /** Pass purchase time (preseason pass: the S1 start); null = no pass. */
  passAt: number | null;
  /** isPrizeHolder at the season end (Z-2: in the T−21 roster or kicked from it, did not leave). */
  prizeHolder: boolean;
  /** The account's single season claim is with another guild (season_claims). */
  claimElsewhere?: boolean;
  /** Days in the guild this season (kicks and returns add up). */
  tenureDays: number;
  level: number;
  /** Sessions ≥ 8 min this season and extracts among them. */
  sessions: number;
  extracts: number;
  sanctions: readonly SanctionKind[];
  staff: boolean;
  /** When a payout destination was linked: a Solana wallet (NFT and SPOILS) or an iDos account (SPOILS only). */
  solanaWalletAt: number | null;
  idosAccountAt: number | null;
  /** Own contribution and pass time, and those of directly linked accounts (Z-7). */
  p: number;
  linked: readonly LinkedPrizeAccount[];
}

/** A directly linked account (GS §8.2) as Z-7 sees it. */
export interface LinkedPrizeAccount {
  userId: string;
  p: number;
  passAt: number | null;
  /**
   * The linked account holds the prize right itself: it passes Z-1…Z-5 in its own guild and no
   * account linked to IT outranks it and holds the right. Only such an account takes the right
   * away — an alt without a pass, sanctioned, off a top-3 roster or itself outranked does not block
   * the real candidate (links are not transitive, GS §8.2). prizeEligibleLinked resolves it for a batch.
   */
  eligible: boolean;
}

export interface PrizeEligibility {
  /**
   * Holds the prize right — the NFT of the place (top 3) or the season cosmetics (4–10): Z-1 pass,
   * Z-2 roster, Z-3 tenure and activity, Z-5 sanctions and staff, Z-7 one person one prize.
   */
  ok: boolean;
  /** Also gets a SPOILS share (top 3): the right plus a payout destination by T−14 (Z-6). */
  spoils: boolean;
  /** A Solana wallet is linked by T−14: the NFT mints right away (else it waits NFT_WALLET_WAIT_DAYS for one). */
  nftWallet: boolean;
  checks: PrizeCheck[];
}

/** Checks that decide the prize right; Z-6 (the payout destination) decides only the SPOILS share. */
const RIGHT_CHECKS: ReadonlySet<PrizeCheckKey> = new Set(["pass", "roster", "tenure", "level", "sessions", "extracts", "sanctions", "staff", "one_prize"]);

/**
 * The prize right and the SPOILS share of a candidate (Vlad 14.10: the NFT goes to every verified
 * member of a top-3 guild who passes the anti-abuse check — pass, roster, tenure, activity, no
 * sanctions, one person one prize; SPOILS split among them by contribution). Z-6 — a Solana wallet
 * or an iDos account by T−14 — is not an anti-abuse check: without it the member keeps the right and
 * the NFT (it waits NFT_WALLET_WAIT_DAYS for a wallet; a wallet linked after T−14 is `held` for the
 * manual check, §8.8) but gets no SPOILS share (`spoils = false`, HEX_WORLD_PLAN §5 p. 76). No
 * contribution threshold (Z-4 removed) and no recipient limit (Z-8 removed); a late pass still gives
 * the NFT (its SPOILS share counts points after pass_at only).
 */
export function prizeEligible(i: PrizeEligibilityInput): PrizeEligibility {
  const z = SEASON_RULES.Z;
  const s = seasonSchedule(i.seasonStartsAt);
  const passOk = i.passAt !== null && i.passAt < s.endsAt;
  const walletAt = [i.solanaWalletAt, i.idosAccountAt].filter((v): v is number => v !== null).sort((a, b) => a - b)[0] ?? null;
  const walletOk = walletAt !== null && walletAt <= s.walletLockAt;
  const blocked = i.sanctions.filter((k) => PRIZE_BLOCKING_SANCTIONS.includes(k));
  // Z-7: among directly linked accounts that hold the right (Z-1…Z-5) only the one with the largest P
  // (tie: the earlier pass, then the smaller user id) holds it.
  const better = i.linked.find((o) => o.eligible && o.userId !== i.userId && outranks(o, i));
  const checks: PrizeCheck[] = [
    { key: "pass", rule: "Z-1", ok: passOk, have: i.passAt !== null, need: true },
    { key: "roster", rule: "Z-2", ok: i.prizeHolder && !i.claimElsewhere, have: i.prizeHolder, need: true },
    { key: "tenure", rule: "Z-3", ok: i.tenureDays >= z.TENURE_DAYS, have: Math.floor(fin(i.tenureDays)), need: z.TENURE_DAYS },
    { key: "level", rule: "Z-3", ok: i.level >= z.MIN_LEVEL, have: cnt(i.level), need: z.MIN_LEVEL },
    { key: "sessions", rule: "Z-3", ok: i.sessions >= z.MIN_SESSIONS, have: cnt(i.sessions), need: z.MIN_SESSIONS },
    { key: "extracts", rule: "Z-3", ok: i.extracts >= z.MIN_EXTRACTS, have: cnt(i.extracts), need: z.MIN_EXTRACTS },
    { key: "sanctions", rule: "Z-5", ok: blocked.length === 0, have: blocked.join(",") || null, need: null },
    { key: "staff", rule: "Z-5", ok: !i.staff, have: i.staff, need: false },
    { key: "wallet", rule: "Z-6", ok: walletOk, have: walletAt, need: s.walletLockAt },
    { key: "one_prize", rule: "Z-7", ok: !better, have: better ? better.userId : null, need: null },
  ];
  const ok = checks.every((c) => c.ok || !RIGHT_CHECKS.has(c.key));
  return {
    ok,
    spoils: ok && walletOk,
    nftWallet: i.solanaWalletAt !== null && i.solanaWalletAt <= s.walletLockAt,
    checks,
  };
}

/** Z-7 order of two linked accounts: larger P, then the earlier pass (no pass is last), then the smaller user id. */
function outranks(a: { userId: string; p: number; passAt: number | null }, b: { userId: string; p: number; passAt: number | null }): boolean {
  if (a.p !== b.p) return a.p > b.p;
  const pa = a.passAt ?? Infinity;
  const pb = b.passAt ?? Infinity;
  if (pa !== pb) return pa < pb;
  return a.userId < b.userId;
}

/**
 * prizeEligible for a batch (every candidate of the top-3 guilds at once). Z-1…Z-5 first; then Z-7
 * greedily in the Z-7 order (larger P, earlier pass, smaller id): a candidate holds the right unless
 * a directly linked account already holds it. Links are pairs, not components (GS §8.2): with links
 * A–B and B–C only, A and C both hold the right when A outranks B. A linked account outside the
 * batch blocks with the `eligible` flag the caller gave, if it outranks. Result by user id.
 */
export function prizeEligibleLinked(inputs: readonly PrizeEligibilityInput[]): Map<string, PrizeEligibility> {
  const byId = new Map(inputs.map((i) => [i.userId, i] as const));
  // A link is a pair (GS §8.2): when only one side of a pair in the batch lists it, both still see
  // it — else the account that does not list its linked one would keep a second prize.
  const links = new Map<string, Map<string, LinkedPrizeAccount>>(inputs.map((i) => [i.userId, new Map()] as const));
  for (const i of inputs) {
    for (const o of i.linked) {
      if (o.userId === i.userId) continue;
      links.get(i.userId)!.set(o.userId, o);
      const back = links.get(o.userId);
      if (back && !back.has(i.userId)) back.set(i.userId, { userId: i.userId, p: i.p, passAt: i.passAt, eligible: false });
    }
  }
  const linkedOf = (u: string): LinkedPrizeAccount[] => [...links.get(u)!.values()];
  const baseOk = new Set(inputs.filter((i) => prizeEligible({ ...i, linked: [] }).ok).map((i) => i.userId));
  const order = inputs.filter((i) => baseOk.has(i.userId)).sort((a, b) => (outranks(a, b) ? -1 : outranks(b, a) ? 1 : 0));
  const holds = new Set<string>();
  const view = (o: LinkedPrizeAccount): LinkedPrizeAccount => {
    const b = byId.get(o.userId);
    return b ? { userId: b.userId, p: b.p, passAt: b.passAt, eligible: holds.has(b.userId) } : o;
  };
  for (const c of order) {
    if (!linkedOf(c.userId).some((o) => view(o).eligible && outranks(view(o), c))) holds.add(c.userId);
  }
  const out = new Map<string, PrizeEligibility>();
  for (const i of inputs) out.set(i.userId, prizeEligible({ ...i, linked: linkedOf(i.userId).map(view) }));
  return out;
}

/** Z-9: are two guilds sisters (any one condition of SEASON_RULES.Z9)? `mixedSquadShare` — the larger of the two guilds' shares. */
export function sisterGuilds(i: { mixedSquadShare: number; handoffPairs: number; sharedWalletRoots: number }): boolean {
  const z = SEASON_RULES.Z9;
  return fin(i.mixedSquadShare) >= z.MIXED_SQUAD_SHARE || cnt(i.handoffPairs) >= z.HANDOFF_PAIRS || cnt(i.sharedWalletRoots) >= z.WALLET_ROOTS;
}

/**
 * Z-9 at the review: guilds removed from the prizes (`Removed: rule Z-9`). `ranked` — guild ids in
 * board order (compareGuilds), `pairs` — sister pairs confirmed at the review. Pairs, like Z-7: a
 * guild is removed when one of its sisters stands above it (removed or not — the lower guild of a
 * pair never takes a prize while the pair holds), so in A–B–C only the best of each pair keeps it.
 */
export function sisterRemoved(ranked: readonly string[], pairs: ReadonlyArray<readonly [string, string]>): Set<string> {
  const pos = new Map(ranked.map((g, k) => [g, k] as const));
  const out = new Set<string>();
  for (const [a, b] of pairs) {
    const pa = pos.get(a);
    const pb = pos.get(b);
    if (pa === undefined || pb === undefined || a === b) continue;
    out.add(pa < pb ? b : a);
  }
  return out;
}

// ---------------------------------------------------------------- §7.3 prize split

export interface PrizeShare {
  userId: string;
  /** SPOILS base units. */
  amount: bigint;
  /** Cut by the per-person cap. */
  capped: boolean;
  /** Every recipient of a top-3 place gets the NFT, even with P = 0 or without a payout destination. */
  nft: boolean;
  /** Takes part in the SPOILS split; false — NFT only (no payout destination by T−14, Z-6). */
  spoils: boolean;
}

export interface PrizeSplit {
  place: 1 | 2 | 3;
  /** S_g = fund × POOL_BPS[place] / 10 000. */
  sg: bigint;
  /** max(25 %, 1/n) of S_g. */
  capAmount: bigint;
  shares: PrizeShare[];
  /** Everything not paid, by reason (each a public manifest line to the next season pool). */
  unallocated: { capCut: bigint; leftAfterLock: bigint; noRecipients: bigint; noPoints: bigint; rounding: bigint; total: bigint };
}

/**
 * GS §7.3: share_u = S_g × P_u / (Σ P recipients + Σ P of those who left after T−21), capped at
 * max(25 %, 1/n) of S_g; amounts round down in base units. Cap cuts, shares of leavers after the
 * lock, a place without recipients and rounding go to the next pool as separate lines; the sum paid
 * never exceeds S_g. `p` are integers (contributionMilli). `recipients` — prizeEligible `spoils`;
 * `nftOnly` — the right without a payout destination (Z-6): an NFT share with 0 SPOILS, outside the
 * split (not in n, not in Σ P).
 */
export function prizeSplit(i: {
  fund: bigint;
  place: 1 | 2 | 3;
  recipients: ReadonlyArray<{ userId: string; p: number }>;
  leftAfterLock?: ReadonlyArray<{ userId: string; p: number }>;
  nftOnly?: ReadonlyArray<{ userId: string }>;
}): PrizeSplit {
  // One person, one line: a user listed twice (a join that duplicated a row, a leaver who is also a
  // recipient) would be paid twice or counted twice in Σ P — refuse the manifest instead.
  const seen = new Set<string>();
  for (const r of [...i.recipients, ...(i.leftAfterLock ?? []), ...(i.nftOnly ?? [])]) {
    if (seen.has(r.userId)) throw new Error(`prizeSplit: user ${r.userId} is listed more than once`);
    seen.add(r.userId);
  }
  const pr = SEASON_RULES.PRIZE;
  const fund = i.fund > 0n ? i.fund : 0n;
  const sg = (fund * BigInt(pr.POOL_BPS[i.place - 1]!)) / 10_000n;
  const n = i.recipients.length;
  const un = { capCut: 0n, leftAfterLock: 0n, noRecipients: 0n, noPoints: 0n, rounding: 0n, total: 0n };
  const big = (p: number): bigint => BigInt(cnt(p));
  const nftOnly: PrizeShare[] = (i.nftOnly ?? []).map((r) => ({ userId: r.userId, amount: 0n, capped: false, nft: true, spoils: false }));
  if (n === 0) {
    un.noRecipients = sg;
    un.total = sg;
    return { place: i.place, sg, capAmount: 0n, shares: nftOnly, unallocated: un };
  }
  const capBps = BigInt(Math.round(pr.CAP_SHARE * 10_000));
  const capA = (sg * capBps) / 10_000n;
  const capB = sg / BigInt(n);
  const capAmount = capA > capB ? capA : capB;
  const left = i.leftAfterLock ?? [];
  const denom = [...i.recipients, ...left].reduce((s, r) => s + big(r.p), 0n);
  const shares: PrizeShare[] = [];
  let paid = 0n;
  if (denom === 0n) {
    for (const r of i.recipients) shares.push({ userId: r.userId, amount: 0n, capped: false, nft: true, spoils: true });
    un.noPoints = sg;
    un.total = sg;
    return { place: i.place, sg, capAmount, shares: [...shares, ...nftOnly], unallocated: un };
  }
  for (const r of i.recipients) {
    const raw = (sg * big(r.p)) / denom;
    const amount = raw > capAmount ? capAmount : raw;
    if (raw > capAmount) un.capCut += raw - capAmount;
    shares.push({ userId: r.userId, amount, capped: raw > capAmount, nft: true, spoils: true });
    paid += amount;
  }
  for (const r of left) un.leftAfterLock += (sg * big(r.p)) / denom;
  un.total = sg - paid;
  un.rounding = un.total - un.capCut - un.leftAfterLock;
  return { place: i.place, sg, capAmount, shares: [...shares, ...nftOnly], unallocated: un };
}

// ---------------------------------------------------------------- §7.4 review, §7.5 payouts

/** season_payouts.kind (GS §7.5): unique (season_id, user_id, kind). */
export type PayoutKind = "spoils" | "nft" | "cosmetic";
export const PAYOUT_KINDS: readonly PayoutKind[] = ["spoils", "nft", "cosmetic"];
/** season_payouts.status (GS §7.5). */
export type PayoutStatus = "draft" | "approved" | "sent" | "held" | "returned";
export const PAYOUT_STATUSES: readonly PayoutStatus[] = ["draft", "approved", "sent", "held", "returned"];

export type ReviewCheckKey =
  | "flags" | "eligibility" | "links" | "score_mix" | "pvp" | "resources" | "replays" | "bot_telemetry" | "membership" | "payout";
/**
 * GS §7.4 review checklist in the document's order (item n = index + 1), for every guild of the top
 * TOP_PLACES: the prize places check all of them, the cosmetic places only those with `cosmetic`
 * (items 1, 3, 4, 6, 9). Marks go to admin_audit.
 */
export const REVIEW_CHECKS: ReadonlyArray<{ key: ReviewCheckKey; cosmetic: boolean }> = [
  { key: "flags", cosmetic: true },
  { key: "eligibility", cosmetic: false },
  { key: "links", cosmetic: true },
  { key: "score_mix", cosmetic: true },
  { key: "pvp", cosmetic: false },
  { key: "resources", cosmetic: true },
  { key: "replays", cosmetic: false },
  { key: "bot_telemetry", cosmetic: false },
  { key: "membership", cosmetic: true },
  { key: "payout", cosmetic: false },
];

/** Review checks a guild at board place `place` gets (none outside the top TOP_PLACES). */
export function reviewChecksFor(place: number): ReviewCheckKey[] {
  const p = Math.floor(place);
  if (!(p >= 1) || p > SEASON_RULES.TOP_PLACES) return [];
  const prize = p <= SEASON_RULES.PRIZE.POOL_BPS.length;
  return REVIEW_CHECKS.filter((c) => prize || c.cosmetic).map((c) => c.key);
}

// ---------------------------------------------------------------- §1, §5, §6 UI labels (numbers from the rules)

/**
 * Preseason plate (GS §1) on /season, the Season tab and the pass window: "Preseason — points reset
 * when the hex world launches; Season 1 runs 100 days from launch. Your pass stays valid for Season 1."
 * `season` — the season's name from the `seasons` row.
 */
export function preseasonBannerLabel(season: string): string {
  return `Preseason — points reset when the hex world launches; ${season} runs ${SEASON_RULES.LENGTH_DAYS} days from launch. Your pass stays valid for ${season}.`;
}

/** Board header prize split (GS §6.1) from PRIZE.POOL_BPS: "Prize: 1st 50% · 2nd 30% · 3rd 20%". */
export function prizePoolLabel(): string {
  return `Prize: ${SEASON_RULES.PRIZE.POOL_BPS.map((bps, k) => `${fmtOrdinal(k + 1)} ${fmtPct(bps / 10_000)}`).join(" · ")}`;
}

/** Board column of the season score (GS §6.1, P-14): "Season (best 10 of 15)". */
export function seasonScoreColumnLabel(): string {
  return `Season (best ${SEASON_RULES.BEST_WEEKS} of ${SEASON_RULES.WEEKS})`;
}

/** Week line of a guild (GS §6.1, P-13): "Counted 8,630 of raw 10,100 · above 8,000 counts at 30%". */
export function weekCountedLabel(counted: number, raw: number): string {
  return `Counted ${fmtThousands(counted)} of raw ${fmtThousands(raw)} · above ${fmtThousands(SEASON_RULES.KNEE_K)} counts at ${fmtPct(SEASON_RULES.KNEE_RATE)}`;
}

/** Board line of the points of members who left before the lock (GS §6.1, M-4): "Points of members who left are not counted (−1,240)". */
export function leftMembersPointsLabel(points: number): string {
  return `Points of members who left are not counted (−${fmtThousands(Math.abs(points))})`;
}

/** Week digest (GS §8.7): a guild's voided points by rule — "−1,240 pts (rule P-12)". */
export function voidedPointsLabel(points: number, rule: string): string {
  return `−${fmtThousands(Math.abs(points))} pts (rule ${rule})`;
}

/** `You` block (GS §6.3, P-11): "Weekly account limit 2,140/3,000". */
export function weeklyAccountLimitLabel(points: number): string {
  return `Weekly account limit ${fmtThousands(points)}/${fmtThousands(SEASON_RULES.ACCOUNT_WEEK_MAX)}`;
}

/** `You` block (GS §6.3): "Your share: 7.4% of the guild prize (if the season ended now)" — a share of S_g, one decimal. */
export function prizeShareLabel(share: number): string {
  const pct = Math.round(Math.max(0, fin(share)) * 1000) / 10;
  return `Your share: ${pct}% of the guild prize (if the season ended now)`;
}

/**
 * Leave confirmation (GS §5.2, M-4): before the roster lock "Your 1,240 points leave [ABC]'s score",
 * after it "Roster is locked: your points stay in [ABC]'s score, but you lose your prize share".
 */
export function leaveGuildLabel(i: { tag: string; points: number; rosterLocked: boolean }): string {
  return i.rosterLocked
    ? `Roster is locked: your points stay in [${i.tag}]'s score, but you lose your prize share`
    : `Your ${fmtThousands(i.points)} points leave [${i.tag}]'s score`;
}

/** Item of the prize checklist (GS §6.3) from a prizeEligible check: "✓ Season Pass", "✓ 18/14 days in guild", "✗ 7/10 raids", "✗ Link a wallet by Jan 8". */
export function prizeCheckLabel(c: PrizeCheck): string {
  const mark = c.ok ? "✓" : "✗";
  const ratio = (): string => `${c.have ?? 0}/${c.need ?? 0}`;
  switch (c.key) {
    case "pass":
      return `${mark} ${c.ok ? "Season Pass" : "Get the Season Pass"}`;
    case "roster":
      return `${mark} ${c.ok ? "On the prize roster" : "Not on the prize roster"}`;
    case "tenure":
      return `${mark} ${ratio()} days in guild`;
    case "level":
      return `${mark} Level ${ratio()}`;
    case "sessions":
      return `${mark} ${ratio()} raids`;
    case "extracts":
      return `${mark} ${ratio()} extracts`;
    case "sanctions":
      return `${mark} ${c.ok ? "No sanctions" : "Sanctioned"}`;
    case "staff":
      return `${mark} ${c.ok ? "Not staff" : "Staff account"}`;
    case "wallet":
      return `${mark} ${c.ok ? "Payout linked" : `Link a wallet by ${fmtMonthDay(typeof c.need === "number" ? c.need : 0)}`}`;
    case "one_prize":
      return `${mark} ${c.ok ? "One prize per person" : "A linked account holds the prize"}`;
  }
}

// ---------------------------------------------------------------- §6 season pages, pass window, /season/rules (WP-15)

/** Season length (GS §1, LENGTH_DAYS): "100 days" — the /season hero, the home page teaser, the ticker. */
export function seasonLengthLabel(): string {
  return `${SEASON_RULES.LENGTH_DAYS} days`;
}

/** The prize places' split of the pool (GS §7.3, PRIZE.POOL_BPS) in whole percents: "50 / 30 / 20". */
export function prizeSplitLabel(): string {
  return SEASON_RULES.PRIZE.POOL_BPS.map((bps) => fmtPct(bps / 10_000).replace("%", "")).join(" / ");
}

/** One prize place's share of the pool (GS §7.3): place 1 → "50%"; "" outside the prize places. */
export function prizePlaceShareLabel(place: number): string {
  const bps = SEASON_RULES.PRIZE.POOL_BPS[Math.trunc(place) - 1];
  return bps === undefined ? "" : fmtPct(bps / 10_000);
}

/** The prize places (GS §7.2): "Top 3", with a noun "Top 3 guilds". */
export function prizeTopLabel(noun?: string): string {
  return `Top ${SEASON_RULES.PRIZE.POOL_BPS.length}${noun ? ` ${noun}` : ""}`;
}

/** The places with season cosmetics (GS §7.3, PRIZE.COSMETIC_PLACES): "Places 4–10" (`bare` — "4–10"). */
export function cosmeticPlacesLabel(bare = false): string {
  const [from, to] = SEASON_RULES.PRIZE.COSMETIC_PLACES;
  return bare ? `${from}–${to}` : `Places ${from}–${to}`;
}

/** The places with a season reward (GS §3, TOP_PLACES): "top 10". */
export function topPlacesLabel(): string {
  return `top ${SEASON_RULES.TOP_PLACES}`;
}

/** The shortest counted raid (GS P-3, P-8, MIN_SESSION_MS): "8+ min". */
export function minRaidLabel(): string {
  return `${SEASON_RULES.MIN_SESSION_MS / MIN}+ min`;
}

/** Loot points of an extract (GS P-3): "A point per 100 CR of loot found in that raid (up to 25)". */
export function lootPointsLabel(): string {
  return `A point per ${fmtThousands(SEASON_RULES.LOOT_PER_POINT)} CR of loot found in that raid (up to ${SEASON_RULES.EXTRACT.LOOT_MAX})`;
}

/** The appeal window of the provisional standings (GS §1, §6.5, APPEAL_MS): "72 h". */
export function appealWindowLabel(): string {
  return `${SEASON_RULES.APPEAL_MS / HOUR} h`;
}

/** An appeal's length limit (GS §6.5, BOARD.APPEAL_MAX_CHARS): "Up to 1,000 characters". */
export function appealLimitLabel(): string {
  return `Up to ${fmtThousands(SEASON_RULES.BOARD.APPEAL_MAX_CHARS)} characters`;
}
