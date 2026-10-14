/**
 * The season page and the lobby's Season tab (GET /api/season, GET /api/season/me): season info, the
 * live prize pool (lib/spoils-pay seasonPool), the guild leaderboard and the caller's standing.
 */
import { SEASON, XP, seasonWeek } from "@extract/shared";
import type { Db } from "../inventory/db";
import { membershipOf } from "../guild/guild";
import { seasonPool } from "../spoils-pay/ledger";
import { payWallets } from "../spoils-pay/config";
import { poolTotal } from "./pool-balance";
import { spoilsSpot } from "../spoils-pay/spot-price";
import { currentSeason, seasonOpen, type SeasonInfo } from "./config";
import { passStatus } from "./verified";
import { guildSeasonStanding, seasonLeaderboard } from "./points";
import type { SeasonInfoDto, SeasonMeDto, SeasonPublicDto } from "./types";

export function seasonInfoDto(s: SeasonInfo, now: number): SeasonInfoDto {
  return { id: s.id, name: s.name, endsAt: s.endsAt, open: seasonOpen(s, now), preseason: s.preseason };
}

const HOUR_MS = 3_600_000;
const MIN_MS = 60_000;

/** The numbers the season UI prints, all from @extract/shared (no rule number is written in the UI). */
export const SEASON_RULES: SeasonPublicDto["rules"] = {
  weekKnee: SEASON.KNEE_K,
  weekKneePct: Math.round(SEASON.KNEE_RATE * 100),
  raidMinMinutes: XP.MIN_ONMAP_MS / MIN_MS,
  extract: SEASON.EXTRACT_POINTS,
  lootCrPerPoint: SEASON.LOOT_CR_PER_POINT,
  lootMax: SEASON.LOOT_MAX_POINTS,
  boss: SEASON.BOSS_POINTS,
  pvp: SEASON.PVP_POINTS,
  pvpKillerDaily: SEASON.PVP_KILLER_DAILY_MAX,
  pvpGuildMinHours: SEASON.PVP_VICTIM_GUILD_MIN_AGE_MS / HOUR_MS,
  verifiedDaily: SEASON.VERIFIED_DAILY_POINTS,
  verifiedTenureHours: SEASON.VERIFIED_MIN_TENURE_MS / HOUR_MS,
  passUsdCents: SEASON.PASS_USD_CENTS,
  seasonDays: SEASON.S1_LENGTH_DAYS,
};

export async function seasonPublic(db: Db, me: string | null, now: number, season: SeasonInfo = currentSeason()): Promise<SeasonPublicDto> {
  const wallet = payWallets()?.pool ?? null;
  const [pool, board, price] = await Promise.all([
    seasonPool(db, season.id),
    seasonLeaderboard(db, season, me, SEASON.LEADERBOARD_SIZE, now),
    spoilsSpot.get().catch(() => null),
  ]);
  return {
    serverTime: now,
    season: seasonInfoDto(season, now),
    pool: { total: await poolTotal(pool, wallet), usdPerSpoils: price?.usd ?? null, wallet },
    leaderboard: board.rows,
    mine: board.mine,
    rules: SEASON_RULES,
  };
}

export async function seasonMe(db: Db, me: string, now: number, season: SeasonInfo = currentSeason()): Promise<SeasonMeDto> {
  const pass = await passStatus(db, me, season.id);
  const m = await membershipOf(db, me);
  let guild: SeasonMeDto["guild"] = null;
  let myPoints = 0;
  if (m) {
    const st = await guildSeasonStanding(db, season, m.guildId, me, now);
    const board = await seasonLeaderboard(db, season, me, 1, now);
    myPoints = st.mine;
    guild = {
      tag: m.tag,
      name: m.name,
      rank: board.mine?.rank ?? null,
      tie: board.mine?.tie ?? null,
      points: st.points,
      week: {
        points: st.weekPoints,
        bonus: st.weekBonus,
        counted: st.weekCounted,
        knee: SEASON.KNEE_K,
        resetsAt: Date.parse(`${seasonWeek(now)}T00:00:00Z`) + 7 * 86_400_000,
      },
      members: st.members,
    };
  }
  return {
    serverTime: now,
    season: seasonInfoDto(season, now),
    pass: { has: pass.has, since: pass.since, usdCents: SEASON.PASS_USD_CENTS },
    guild,
    myPoints,
  };
}
