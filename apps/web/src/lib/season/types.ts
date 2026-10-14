/**
 * JSON shapes of the season API (GET /api/season, GET /api/season/me, POST /api/season/pass) and the
 * /season page. Players are named by nickname, guilds by tag; ids never leave the server. Times are wall ms.
 */
import type { SeasonTieStep } from "@extract/shared";
import type { IntentDto } from "../spoils-pay/ledger";

export interface SeasonInfoDto {
  id: string;
  name: string;
  /** null = no end set (no countdown). */
  endsAt: number | null;
  open: boolean;
  /** GS §1: the preseason runs (points reset at the hex world launch; PRESEASON_NOTE is shown). */
  preseason: boolean;
}

export interface SeasonGuildRowDto {
  /** null for a guild with no points yet (its own row only). */
  rank: number | null;
  tag: string;
  name: string;
  points: number;
  members: number;
  /** Members holding this season's pass (eligible for prizes). */
  verified: number;
  /** GS P-15: another guild has the same points; the step that ordered them (SEASON_TIE_LABEL). */
  tie: SeasonTieStep | null;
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
    /** GS P-13: a guild's points in a week count in full up to this many (SEASON.KNEE_K) … */
    weekKnee: number;
    /** … and past it at this percent (SEASON.KNEE_RATE × 100). No hard weekly cap. */
    weekKneePct: number;
    /** Minutes on the map a raid needs for extract points and the verified bonus (XP.MIN_ONMAP_MS). */
    raidMinMinutes: number;
    extract: number;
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
  };
}

export interface SeasonMemberDto {
  nickname: string;
  points: number;
  verified: boolean;
  /** Still in the guild (former members keep their recorded contribution). */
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
    /** GS P-15: the step that placed the guild among equal points (SEASON_TIE_LABEL). */
    tie: SeasonTieStep | null;
    points: number;
    /**
     * This UTC week: raid points and the verified bonus as earned, what they count after the knee
     * (GS P-13, `counted` < points + bonus only past `knee`), the knee itself and the next reset.
     */
    week: { points: number; bonus: number; counted: number; knee: number; resetsAt: number };
    members: SeasonMemberDto[];
  } | null;
  /** The caller's points in their current guild this season. */
  myPoints: number;
}

/** POST /api/season/pass → the payment intent to pay with lib/spoils-pay (pay-client.ts payIntent). */
export interface SeasonPassBuyDto {
  intent: IntentDto;
}
