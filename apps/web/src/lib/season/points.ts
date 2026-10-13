/**
 * Season points, the guild leaderboard of a season (docs/GUILDS.md «Сезон», rules in @extract/shared
 * season.ts). Sources v1, all credited by the web at a raid exit (applyExit, lib/inventory/raids.ts,
 * inside its transaction, registered players of live raids only):
 *   extract         a qualifying extract: SEASON.EXTRACT_POINTS + 1 per SEASON.LOOT_CR_PER_POINT CR of
 *                   extracted loot (the autosell CR of the haul, dog tags excluded, + the reference CR
 *                   value of gear found on the map), ≤ SEASON.LOOT_MAX_POINTS loot points;
 *   boss            SEASON.BOSS_POINTS per boss kill of the exit;
 *   pvp             SEASON.PVP_POINTS per ranked PvP kill (the PvP XP anti-farm rules: victim level ≥ 5,
 *                   account ≥ 72 h, ≤ 2 ranked kills per pair per 24 h) of a player in ANOTHER guild;
 *   verified_daily  +SEASON.VERIFIED_DAILY_POINTS once a UTC day for a verified member (season pass)
 *                   who played a raid that day (Vlad 13.10).
 * Points go to the guild the player is in at that moment (no guild = nothing earned); every row keeps
 * the member, so leaving keeps the personal contribution on record. The raid sources share a weekly
 * cap per guild (SEASON.WEEKLY_GUILD_CAP, season_guild_weeks row lock); the verified bonus is outside
 * it. Idempotent: season_points is unique on (source, ref_id) (ref = the raid entry, or day:user).
 * No points after SPOILS_SEASON_END.
 */
import { sql } from "drizzle-orm";
import { SEASON, capPoints, cappedSource, extractPoints, seasonDay, seasonWeek, type ExitType, type SeasonPointSource } from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { currentSeason, seasonOpen, type SeasonInfo } from "./config";
import { hasPass, verifiedSql } from "./verified";
import type { SeasonGuildRowDto, SeasonMemberDto } from "./types";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

export interface AwardInput {
  seasonId: string;
  guildId: string;
  userId: string;
  source: SeasonPointSource;
  refId: string;
  raw: number;
  now: Date;
}

/** One earning: the ledger row (once per source + ref) and the guild's week total. Returns the points credited. */
export async function awardPoints(tx: Tx, a: AwardInput): Promise<number> {
  const raw = Math.max(0, Math.floor(a.raw));
  if (raw <= 0) return 0;
  const week = seasonWeek(a.now.getTime());
  await tx.execute(sql`
    insert into season_guild_weeks (season_id, guild_id, week) values (${a.seasonId}, ${a.guildId}::uuid, ${week})
    on conflict do nothing`);
  const w = await tx.execute<{ points: number }>(sql`
    select points from season_guild_weeks where season_id = ${a.seasonId} and guild_id = ${a.guildId}::uuid and week = ${week} for update`);
  const capped = cappedSource(a.source);
  const points = capped ? capPoints(raw, Number(w.rows[0]?.points ?? 0)) : raw;
  const ins = await tx.execute(sql`
    insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
    values (${a.seasonId}, ${a.guildId}::uuid, ${a.userId}::uuid, ${a.source}, ${a.refId}, ${raw}, ${points}, ${week}, ${a.now})
    on conflict (source, ref_id) do nothing returning id`);
  if (ins.rows.length === 0) return 0;
  if (points > 0) {
    await tx.execute(
      capped
        ? sql`update season_guild_weeks set points = points + ${points}, updated_at = ${a.now}
              where season_id = ${a.seasonId} and guild_id = ${a.guildId}::uuid and week = ${week}`
        : sql`update season_guild_weeks set bonus = bonus + ${points}, updated_at = ${a.now}
              where season_id = ${a.seasonId} and guild_id = ${a.guildId}::uuid and week = ${week}`,
    );
  }
  return points;
}

async function liveGuildOf(q: Q, userId: string): Promise<string | null> {
  const r = await q.execute<{ guild_id: string }>(sql`
    select m.guild_id from guild_members m join guilds g on g.id = m.guild_id
    where m.user_id = ${userId}::uuid and g.disbanded_at is null`);
  return r.rows[0] ? String(r.rows[0].guild_id) : null;
}

export interface ExitPointsInput {
  userId: string;
  entryId: string;
  exit: ExitType;
  onMapMs: number;
  /** Extracted loot value in CR (haul autosell without dog tags + found gear reference value). */
  lootCr: number;
  bossKills: number;
  /** Victims of this exit whose kill was ranked (recordPvpKills), in report order. */
  rankedVictims: readonly string[];
  now: Date;
}

export type ExitPoints = Partial<Record<SeasonPointSource, number>>;

/** All season points of one exit (see the module doc). Empty without a guild or after the season. */
export async function awardSeasonPointsForExit(tx: Tx, i: ExitPointsInput, season: SeasonInfo = currentSeason()): Promise<ExitPoints> {
  if (!seasonOpen(season, i.now.getTime())) return {};
  const guildId = await liveGuildOf(tx, i.userId);
  if (!guildId) return {};
  const out: ExitPoints = {};
  const base = { seasonId: season.id, guildId, userId: i.userId, now: i.now };
  const ext = extractPoints(i.exit, i.onMapMs, i.lootCr);
  if (ext > 0) out.extract = await awardPoints(tx, { ...base, source: "extract", refId: i.entryId, raw: ext });
  const bosses = Math.max(0, Math.min(16, Math.floor(i.bossKills) || 0));
  if (bosses > 0) out.boss = await awardPoints(tx, { ...base, source: "boss", refId: i.entryId, raw: bosses * SEASON.BOSS_POINTS });
  if (i.rankedVictims.length > 0) {
    const ids = [...new Set(i.rankedVictims.map((v) => v.toLowerCase()))];
    const g = await tx.execute<{ user_id: string }>(sql`
      select m.user_id from guild_members m join guilds g on g.id = m.guild_id
      where g.disbanded_at is null and m.guild_id <> ${guildId}::uuid
        and m.user_id in (${sql.join(ids.map((v) => sql`${v}::uuid`), sql`, `)})`);
    const other = new Set(g.rows.map((r) => String(r.user_id).toLowerCase()));
    const n = i.rankedVictims.filter((v) => other.has(v.toLowerCase())).length;
    if (n > 0) out.pvp = await awardPoints(tx, { ...base, source: "pvp", refId: i.entryId, raw: n * SEASON.PVP_POINTS });
  }
  if (await hasPass(tx, i.userId, season.id)) {
    const day = seasonDay(i.now.getTime());
    const got = await awardPoints(tx, { ...base, source: "verified_daily", refId: `${season.id}:${day}:${i.userId.toLowerCase()}`, raw: SEASON.VERIFIED_DAILY_POINTS });
    if (got > 0) out.verified_daily = got;
  }
  return out;
}

// ---------------------------------------------------------------------------- reads

type BoardRow = { guild_id: string; tag: string; name: string; points: number; members: number; verified: number; rank: number };

function boardQuery(seasonId: string) {
  return sql`
    with totals as (
      select w.guild_id, sum(w.points + w.bonus)::int as points
      from season_guild_weeks w where w.season_id = ${seasonId} group by w.guild_id
    ), ranked as (
      select t.guild_id, g.tag, g.name, t.points,
        (select count(*)::int from guild_members m where m.guild_id = g.id) as members,
        (select count(*)::int from guild_members m join users u on u.id = m.user_id where m.guild_id = g.id and ${verifiedSql(sql`u.id`, seasonId)}) as verified,
        rank() over (order by t.points desc)::int as rank, g.created_at
      from totals t join guilds g on g.id = t.guild_id and g.disbanded_at is null
      where t.points > 0
    )`;
}

const toRow = (r: BoardRow): SeasonGuildRowDto => ({
  rank: Number(r.rank),
  tag: r.tag,
  name: r.name,
  points: Number(r.points),
  members: Number(r.members),
  verified: Number(r.verified),
});

/** The top of the season's guild leaderboard (live guilds with points), and the caller's guild row. */
export async function seasonLeaderboard(
  q: Q,
  seasonId: string,
  me: string | null,
  limit: number = SEASON.LEADERBOARD_SIZE,
): Promise<{ rows: SeasonGuildRowDto[]; mine: SeasonGuildRowDto | null }> {
  const top = await q.execute<BoardRow>(sql`${boardQuery(seasonId)} select * from ranked order by rank, created_at, tag limit ${limit}`);
  const rows = top.rows.map(toRow);
  let mine: SeasonGuildRowDto | null = null;
  if (me) {
    const g = await liveGuildOf(q, me);
    if (g) {
      const r = await q.execute<BoardRow>(sql`${boardQuery(seasonId)} select * from ranked where guild_id = ${g}::uuid`);
      if (r.rows[0]) mine = toRow(r.rows[0]);
      else {
        const t = await q.execute<{ tag: string; name: string; members: number; verified: number }>(sql`
          select g.tag, g.name,
            (select count(*)::int from guild_members m where m.guild_id = g.id) as members,
            (select count(*)::int from guild_members m join users u on u.id = m.user_id where m.guild_id = g.id and ${verifiedSql(sql`u.id`, seasonId)}) as verified
          from guilds g where g.id = ${g}::uuid`);
        const x = t.rows[0];
        if (x) mine = { rank: null, tag: x.tag, name: x.name, points: 0, members: Number(x.members), verified: Number(x.verified) };
      }
    }
  }
  return { rows, mine };
}

/** A guild's season standing for its members: total, this week's capped points, each member's contribution. */
export async function guildSeasonStanding(
  q: Q,
  seasonId: string,
  guildId: string,
  me: string,
  now: number,
): Promise<{ points: number; weekPoints: number; weekBonus: number; members: SeasonMemberDto[]; mine: number }> {
  const week = seasonWeek(now);
  const t = await q.execute<{ points: number; week_points: number; week_bonus: number }>(sql`
    select coalesce(sum(points + bonus), 0)::int as points,
      coalesce(sum(points) filter (where week = ${week}), 0)::int as week_points,
      coalesce(sum(bonus) filter (where week = ${week}), 0)::int as week_bonus
    from season_guild_weeks where season_id = ${seasonId} and guild_id = ${guildId}::uuid`);
  // Current members (0 when they earned nothing yet) and former ones who earned points here.
  const m = await q.execute<{ user_id: string; nickname: string; points: number; verified: boolean; member: boolean }>(sql`
    with earned as (
      select user_id, sum(points)::int as points from season_points
      where season_id = ${seasonId} and guild_id = ${guildId}::uuid group by user_id
    ), people as (
      select user_id from guild_members where guild_id = ${guildId}::uuid
      union select user_id from earned
    )
    select u.id as user_id, u.nickname, coalesce(e.points, 0)::int as points, ${verifiedSql(sql`u.id`, seasonId)} as verified,
      exists (select 1 from guild_members gm where gm.user_id = u.id and gm.guild_id = ${guildId}::uuid) as member
    from people p join users u on u.id = p.user_id left join earned e on e.user_id = p.user_id
    order by points desc, u.nickname`);
  const self = me.toLowerCase();
  const members: SeasonMemberDto[] = m.rows.map((r) => ({
    nickname: r.nickname,
    points: Number(r.points),
    verified: Boolean(r.verified),
    member: Boolean(r.member),
    you: String(r.user_id).toLowerCase() === self,
  }));
  return {
    points: Number(t.rows[0]?.points ?? 0),
    weekPoints: Number(t.rows[0]?.week_points ?? 0),
    weekBonus: Number(t.rows[0]?.week_bonus ?? 0),
    members,
    mine: members.find((x) => x.you)?.points ?? 0,
  };
}
