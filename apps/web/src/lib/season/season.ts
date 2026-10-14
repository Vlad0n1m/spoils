/**
 * The season page and the lobby's Season tab (GET /api/season, GET /api/season/me): season info, the
 * live prize pool (lib/spoils-pay seasonPool), the guild leaderboard (board.ts, v1 engine) and the
 * caller's standing. The v1 board itself is GET /api/season/board (board.ts boardDto).
 */
import { GUILD, SEASON, SEASON_RULES, XP } from "@extract/shared";
import type { Db } from "../inventory/db";
import { membershipOf } from "../guild/guild";
import { seasonPool } from "../spoils-pay/ledger";
import { BPS_TOTAL, DEFAULT_SPLITS } from "../spoils-pay/rules";
import { payWallets } from "../spoils-pay/config";
import { poolTotal } from "./pool-balance";
import { spoilsSpot } from "../spoils-pay/spot-price";
import { seasonDays, seasonNow, seasonOpen, type SeasonInfo } from "./config";
import { passStatus } from "./verified";
import { guildSeasonStanding, seasonLeaderboard } from "./board";
import { sharedSeasonBoard } from "./views";
import type { SeasonInfoDto, SeasonMeDto, SeasonPublicDto } from "./types";

export function seasonInfoDto(s: SeasonInfo, now: number): SeasonInfoDto {
  return { id: s.id, name: s.name, endsAt: s.endsAt, open: seasonOpen(s, now), preseason: s.preseason };
}

const HOUR_MS = 3_600_000;
const MIN_MS = 60_000;

/** The numbers the season UI prints, all from the rules book (no rule number is written in the UI). */
export function seasonRulesDto(s?: Pick<SeasonInfo, "startsAt" | "endsAt" | "preseason">): SeasonPublicDto["rules"] {
  const r = SEASON_RULES;
  return {
    weekKnee: r.KNEE_K,
    weekKneePct: Math.round(r.KNEE_RATE * 100),
    raidMinMinutes: XP.MIN_ONMAP_MS / MIN_MS,
    extract: r.EXTRACT.BASE,
    extractMax: r.EXTRACT.MAX,
    lootCrPerPoint: r.LOOT_PER_POINT,
    lootMax: r.EXTRACT.LOOT_MAX,
    boss: r.BOSS_POINTS[2],
    pvp: r.PVP_POINTS[1],
    pvpKillerDaily: r.PVP.KILLER_DAILY,
    pvpGuildMinHours: r.PVP.VICTIM_GUILD_MIN_AGE_MS / HOUR_MS,
    verifiedDaily: r.VERIFIED_DAILY,
    verifiedTenureHours: r.VERIFIED_TENURE_MS / HOUR_MS,
    passUsdCents: SEASON.PASS_USD_CENTS,
    seasonDays: s ? seasonDays(s) : r.LENGTH_DAYS,
    guildUsdCents: GUILD.CREATE_USD_CENTS,
    poolSpendPct: Math.round((DEFAULT_SPLITS.filter((x) => x.to === "pool").reduce((n, x) => n + x.bps, 0) * 100) / BPS_TOTAL),
  };
}

/**
 * How a season read gets its board: `memo` — the process's memoized season board (views.ts sharedSeasonBoard, at most
 * BOARD.API_MEMO_MS old): the routes polled by every open Season tab pass it; without it the board is read fresh.
 */
export interface SeasonReadOpts {
  memo?: boolean;
}

export async function seasonPublic(db: Db, me: string | null, now: number, seasonIn?: SeasonInfo, opts: SeasonReadOpts = {}): Promise<SeasonPublicDto> {
  const season = seasonIn ?? (await seasonNow(db, now));
  const wallet = payWallets()?.pool ?? null;
  const ranked = opts.memo ? await sharedSeasonBoard(db, season, now) : undefined;
  const [pool, board, price] = await Promise.all([
    seasonPool(db, season.id),
    seasonLeaderboard(db, season, me, SEASON.LEADERBOARD_SIZE, now, ranked),
    spoilsSpot.get().catch(() => null),
  ]);
  return {
    serverTime: now,
    season: seasonInfoDto(season, now),
    pool: { total: await poolTotal(pool, wallet), usdPerSpoils: price?.usd ?? null, wallet },
    leaderboard: board.rows,
    mine: board.mine,
    rules: seasonRulesDto(season),
  };
}

export async function seasonMe(db: Db, me: string, now: number, seasonIn?: SeasonInfo, opts: SeasonReadOpts = {}): Promise<SeasonMeDto> {
  const season = seasonIn ?? (await seasonNow(db, now));
  const pass = await passStatus(db, me, season.id);
  const m = await membershipOf(db, me);
  let guild: SeasonMeDto["guild"] = null;
  let myPoints = 0;
  if (m) {
    const ranked = opts.memo ? await sharedSeasonBoard(db, season, now) : undefined;
    const st = await guildSeasonStanding(db, season, m.guildId, me, now, ranked ? { holders: ranked.holders } : undefined);
    const board = await seasonLeaderboard(db, season, me, 1, now, ranked);
    myPoints = st.mine;
    guild = {
      tag: m.tag,
      name: m.name,
      rank: board.mine?.rank ?? null,
      tie: board.mine?.tie ?? null,
      tieLabel: board.mine?.tieLabel ?? null,
      points: st.points,
      week: {
        points: st.weekPoints,
        bonus: st.weekBonus,
        counted: st.weekCounted,
        knee: SEASON_RULES.KNEE_K,
        resetsAt: st.weekEnd,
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
