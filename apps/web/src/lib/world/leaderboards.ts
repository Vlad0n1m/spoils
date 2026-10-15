import { sql, type SQL } from "drizzle-orm";
import type { LeaderboardBoard, LeaderboardDto, LeaderboardMeDto } from "@extract/shared";
import type { Db } from "../inventory/db";
import { worldNow } from "./clock";

/**
 * Leaderboards (spec §4.9, D24/D25; HW §12.6, GS §6.2): Level (all time, users.xp), Kills (ranked PvP,
 * pvp_kills), NPC (marauders + guards + bosses, raid_exits of registered users). Periods: `day` = today
 * since 00:00 UTC (HW §12.6: the map period `This map` became `Today` — a hex tile has its own cycle, so
 * there is no world map to count), `week` = since Monday 00:00 UTC, `all`. `map` from an old shell is read
 * as `day` (lbPeriod). The level board is all-time only (its period is reported as "all"). Top
 * LEADERBOARD_LIMIT rows; ties share a rank (1, 2, 2, 4). Boards pay nothing: no CR, items or SOL
 * (binding rule). The season board of players (GS §6.2) is lib/season/players.ts.
 */
export const LEADERBOARD_LIMIT = 100;
export const LEADERBOARD_BOARDS: readonly LeaderboardBoard[] = ["level", "kills", "npc"];

/**
 * The periods of the personal boards (HW §12.6). The shared LeaderboardPeriod still names `map` (packages/shared
 * types.ts belongs to the gate / hop packages this wave); the web answers `day` and takes `map` as `day`.
 */
export const LB_PERIODS_V1 = ["day", "week", "all"] as const;
export type LbPeriodV1 = (typeof LB_PERIODS_V1)[number];
/** The leaderboard DTO with the v1 period (`day` instead of `map`; `cycle` is always null now). */
export type LeaderboardV1Dto = Omit<LeaderboardDto, "period"> & { period: LbPeriodV1 };

export function isBoard(v: unknown): v is LeaderboardBoard {
  return typeof v === "string" && (LEADERBOARD_BOARDS as readonly string[]).includes(v);
}

/** The period of a query value: `day`, `week`, `all`, and `map` of the old shell as `day`; null otherwise. */
export function lbPeriod(v: unknown): LbPeriodV1 | null {
  if (v === "map") return "day";
  return typeof v === "string" && (LB_PERIODS_V1 as readonly string[]).includes(v) ? (v as LbPeriodV1) : null;
}

/** Monday 00:00 UTC of the week holding `nowMs`. */
export function weekStartUtc(nowMs: number): number {
  const d = new Date(nowMs);
  const back = (d.getUTCDay() + 6) % 7;
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - back);
}

/** 00:00 UTC of the day holding `nowMs`. */
export function dayStartUtc(nowMs: number): number {
  return Math.floor(nowMs / 86_400_000) * 86_400_000;
}

/** The time filter of a period: day → at ≥ today 00:00 UTC, week → at ≥ Monday, all → everything. */
function periodFilter(period: LbPeriodV1, nowMs: number, at: SQL): SQL {
  if (period === "day") return sql`${at} >= ${new Date(dayStartUtc(nowMs))}`;
  if (period === "week") return sql`${at} >= ${new Date(weekStartUtc(nowMs))}`;
  return sql`true`;
}

/**
 * Per-user values of a board as a SQL subquery with columns (uid, nickname, level, value, first),
 * registered users only, value > 0. `first` breaks ties for the display order (earliest wins).
 */
function boardValues(board: LeaderboardBoard, period: LbPeriodV1, nowMs: number): SQL {
  if (board === "level") {
    return sql`select u.id as uid, u.nickname, u.level, u.xp as value, u.created_at as first from users u where u.xp > 0`;
  }
  if (board === "kills") {
    const f = periodFilter(period, nowMs, sql`k.at`);
    return sql`select u.id as uid, u.nickname, u.level, t.value, t.first
             from (select killer_id, count(*)::int as value, min(at) as first
                   from pvp_kills k where k.ranked and ${f} group by killer_id) t
             join users u on u.id = t.killer_id`;
  }
  const f = periodFilter(period, nowMs, sql`x.at`);
  return sql`select u.id as uid, u.nickname, u.level, t.value, t.first
           from (select user_id, sum(npc_kills + boss_kills)::int as value, min(at) as first
                 from raid_exits x where not x.guest and ${f} group by user_id) t
           join users u on u.id = t.user_id
           where t.value > 0`;
}

export async function leaderboard(
  db: Db,
  board: LeaderboardBoard,
  period: LbPeriodV1,
  now = worldNow(),
): Promise<LeaderboardV1Dto> {
  const p: LbPeriodV1 = board === "level" ? "all" : period;
  const q = boardValues(board, p, now);
  const r = await db.execute<{ rank: number; nickname: string; level: number; value: number; tag: string | null }>(sql`
    select rank() over (order by b.value desc)::int as rank, b.nickname, b.level, b.value::int as value,
      (select g.tag from guild_members gm join guilds g on g.id = gm.guild_id where gm.user_id = b.uid and g.disbanded_at is null) as tag
    from (${q}) b
    order by b.value desc, b.first asc, b.nickname asc
    limit ${LEADERBOARD_LIMIT}`);
  return {
    board,
    period: p,
    cycle: null,
    updatedAt: now,
    rows: r.rows.map((x) => ({
      rank: Number(x.rank),
      nickname: x.nickname,
      level: Number(x.level),
      value: Number(x.value),
      ...(x.tag ? { tag: x.tag } : {}),
    })),
  };
}

/**
 * The caller's own rank (`count(*) + 1` of values above theirs); null when they are not on the board.
 * `b` is NOT MATERIALIZED: the caller's value is then computed for that user only (the uid filter is
 * pushed into the board subquery) and the count reads the board once, instead of materializing the
 * whole board first (level board: an index range instead of every user; docs/DB_REVIEW.md).
 */
export async function leaderboardMe(
  db: Db,
  userId: string,
  board: LeaderboardBoard,
  period: LbPeriodV1,
  now = worldNow(),
): Promise<LeaderboardMeDto> {
  const p: LbPeriodV1 = board === "level" ? "all" : period;
  const q = boardValues(board, p, now);
  const r = await db.execute<{ value: number | null; rank: number }>(sql`
    with b as not materialized (${q}),
         me as (select value from b where uid = ${userId}::uuid)
    select (select value from me)::int as value,
           ((select count(*) from b where b.value > (select value from me)) + 1)::int as rank`);
  const row = r.rows[0];
  if (!row || row.value === null || row.value === undefined) return null;
  return { rank: Number(row.rank), value: Number(row.value) };
}
