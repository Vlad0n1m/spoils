/**
 * Season points, the guild leaderboard of a season (docs/GUILDS.md «Сезон», rules in @extract/shared
 * season.ts, docs/GUILD_SEASON_RULES.md). Sources v1, all credited by the web at a raid exit
 * (applyExit, lib/inventory/raids.ts, inside its transaction, registered players of live raids only):
 *   extract         a qualifying extract: SEASON.EXTRACT_POINTS + 1 per SEASON.LOOT_CR_PER_POINT CR of
 *                   extracted loot (the autosell CR of the haul, dog tags excluded, + the reference CR
 *                   value of uniques the game minted in this raid — GS P-2 on Steppe, never loadout
 *                   gear), ≤ SEASON.LOOT_MAX_POINTS loot points;
 *   boss            SEASON.BOSS_POINTS per boss kill of the exit;
 *   pvp             SEASON.PVP_POINTS per ranked PvP kill (the PvP XP anti-farm rules: victim level ≥ 5,
 *                   account ≥ 72 h, ≤ 2 ranked kills per pair per 24 h) that also passes GS P-7's
 *                   preseason part (pvpKillSkip): the victim's session guild is another guild founded
 *                   ≥ 72 h ago, one counted death per victim a UTC day, ≤ 10 counted kills per killer
 *                   a UTC day. One row per kill (ref `kill:<pvp_kills.id>`);
 *   verified_daily  +SEASON.VERIFIED_DAILY_POINTS once a UTC day for a verified member (season pass)
 *                   whose raid that day lasted ≥ 8 min on the map, with the pass held at the raid's
 *                   entry and ≥ 24 h in the guild at the entry, ≤ 20 a guild a day (GS P-8).
 * Points go to the guild of the session (GS P-1): the snapshot raid_entries.guild_id taken at entry,
 * and only while the player is still in that guild at the exit (joined mid-raid or left mid-raid =
 * nothing earned). Every row keeps the member, so leaving keeps the personal contribution on record.
 * The raid sources share a weekly cap per guild (SEASON.WEEKLY_GUILD_CAP, season_guild_weeks row
 * lock); the verified bonus is outside it. Idempotent: season_points is unique on (source, ref_id)
 * (ref = the raid entry, the kill, or season:day:user). No points after SPOILS_SEASON_END.
 */
import { sql } from "drizzle-orm";
import {
  SEASON,
  capPoints,
  cappedSource,
  extractPoints,
  pvpKillSkip,
  seasonDay,
  seasonWeek,
  sessionGuild,
  verifiedDailySkip,
  type ExitType,
  type SeasonPointSource,
  type SeasonTieStep,
} from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { currentSeason, seasonOpen, type SeasonInfo } from "./config";
import { passStatus, verifiedSql } from "./verified";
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

/** The guild's week row (created when missing), locked for this transaction; returns its capped points. */
async function lockGuildWeek(tx: Tx, seasonId: string, guildId: string, week: string): Promise<number> {
  await tx.execute(sql`
    insert into season_guild_weeks (season_id, guild_id, week) values (${seasonId}, ${guildId}::uuid, ${week})
    on conflict do nothing`);
  const w = await tx.execute<{ points: number }>(sql`
    select points from season_guild_weeks where season_id = ${seasonId} and guild_id = ${guildId}::uuid and week = ${week} for update`);
  return Number(w.rows[0]?.points ?? 0);
}

/** One earning: the ledger row (once per source + ref) and the guild's week total. Returns the points credited. */
export async function awardPoints(tx: Tx, a: AwardInput): Promise<number> {
  const raw = Math.max(0, Math.floor(a.raw));
  if (raw <= 0) return 0;
  const week = seasonWeek(a.now.getTime());
  const weekPoints = await lockGuildWeek(tx, a.seasonId, a.guildId, week);
  const capped = cappedSource(a.source);
  const points = capped ? capPoints(raw, weekPoints) : raw;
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
  /** The shard of the entry (the victims' session guilds are their entries in it). */
  matchId: string;
  /** GS P-1: the entry's guild snapshot (raid_entries.guild_id), null = no guild at entry. */
  sessionGuildId: string | null;
  /** The entry's admission time (GS P-8: pass and tenure are checked at it). */
  enteredAt: Date;
  exit: ExitType;
  onMapMs: number;
  /** Extracted loot value in CR (haul autosell without dog tags + raid-minted uniques' reference value). */
  lootCr: number;
  bossKills: number;
  /** Ranked kills of this exit (recordPvpKills: pvp_kills ids), in report order. */
  rankedKills: readonly { killId: number; victimId: string }[];
  now: Date;
}

export type ExitPoints = Partial<Record<SeasonPointSource, number>>;

const DAY_MS = 86_400_000;
/** [start, end) of the UTC day holding `ms`. */
const utcDay = (ms: number): { from: Date; to: Date } => {
  const from = Math.floor(ms / DAY_MS) * DAY_MS;
  return { from: new Date(from), to: new Date(from + DAY_MS) };
};
/** Advisory lock namespace of the GS P-7 victim day limit (one counted death per victim a day). */
const VICTIM_LOCK_NS = 727_101;

/**
 * Counted season kills (a pvp row of the kill, written by this module) in the UTC day `day`, of one
 * killer or of one victim. Only ranked kills ever count, so the victim side reads pvp_kills_board_idx.
 */
async function countedKills(tx: Tx, who: { killerId: string } | { victimId: string }, day: { from: Date; to: Date }): Promise<number> {
  const r = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from pvp_kills k
    join season_points p on p.source = 'pvp' and p.ref_id = 'kill:' || k.id::text
    where k.ranked and k.at >= ${day.from} and k.at < ${day.to}
      and ${"killerId" in who ? sql`k.killer_id = ${who.killerId}::uuid` : sql`k.victim_id = ${who.victimId}::uuid`}`);
  return Number(r.rows[0]?.n ?? 0);
}

/**
 * The victim's session guild (GS P-1, `pvpKillSkip`): the snapshot of its latest entry in this shard,
 * with that guild's founding time (null when the guild is gone).
 */
async function victimSession(tx: Tx, victimId: string, matchId: string, now: Date): Promise<{ guildId: string | null; foundedAt: number | null }> {
  const r = await tx.execute<{ guild_id: string | null; created_at: Date | string | null }>(sql`
    select e.guild_id, g.created_at from raid_entries e
    left join guilds g on g.id = e.guild_id and g.disbanded_at is null
    where e.user_id = ${victimId}::uuid and e.match_id = ${matchId}::uuid and e.created_at <= ${now}
    order by e.created_at desc limit 1`);
  const x = r.rows[0];
  return { guildId: x?.guild_id ? String(x.guild_id) : null, foundedAt: x?.created_at ? new Date(x.created_at).getTime() : null };
}

/** All season points of one exit (see the module doc). Empty without a session guild or after the season. */
export async function awardSeasonPointsForExit(tx: Tx, i: ExitPointsInput, season: SeasonInfo = currentSeason()): Promise<ExitPoints> {
  const nowMs = i.now.getTime();
  if (!seasonOpen(season, nowMs)) return {};
  const member = await tx.execute<{ guild_id: string; joined_at: Date | string }>(sql`
    select m.guild_id, m.joined_at from guild_members m join guilds g on g.id = m.guild_id
    where m.user_id = ${i.userId}::uuid and g.disbanded_at is null`);
  const mem = member.rows[0];
  const session = sessionGuild(i.sessionGuildId, mem ? String(mem.guild_id) : null);
  if (!session.guildId || !mem) return {};
  const guildId = session.guildId;
  const day = utcDay(nowMs);
  // Two killers of one victim settling at once must not both count it (a killer's own exits are
  // serialized by applyExit's users row lock). Taken sorted and before any guild week row lock, so
  // two exits never wait on each other in opposite order.
  for (const v of [...new Set(i.rankedKills.map((k) => k.victimId.toLowerCase()))].sort()) {
    await tx.execute(sql`select pg_advisory_xact_lock(${VICTIM_LOCK_NS}, hashtext(${v}))`);
  }
  const out: ExitPoints = {};
  const base = { seasonId: season.id, guildId, userId: i.userId, now: i.now };
  const ext = extractPoints(i.exit, i.onMapMs, i.lootCr);
  if (ext > 0) out.extract = await awardPoints(tx, { ...base, source: "extract", refId: i.entryId, raw: ext });
  const bosses = Math.max(0, Math.min(16, Math.floor(i.bossKills) || 0));
  if (bosses > 0) out.boss = await awardPoints(tx, { ...base, source: "boss", refId: i.entryId, raw: bosses * SEASON.BOSS_POINTS });
  if (i.rankedKills.length > 0) {
    let pvp = 0;
    for (const k of i.rankedKills) {
      const victim = await victimSession(tx, k.victimId, i.matchId, i.now);
      const skip = pvpKillSkip({
        killerGuildId: guildId,
        victimGuildId: victim.guildId,
        victimGuildFoundedAt: victim.foundedAt,
        victimToday: await countedKills(tx, { victimId: k.victimId }, day),
        killerToday: await countedKills(tx, { killerId: i.userId }, day),
        now: nowMs,
      });
      if (skip) continue;
      pvp += await awardPoints(tx, { ...base, source: "pvp", refId: `kill:${k.killId}`, raw: SEASON.PVP_POINTS });
    }
    if (pvp > 0) out.pvp = pvp;
  }
  const pass = await passStatus(tx, i.userId, season.id);
  if (pass.has) {
    // The guild's week row lock (awardPoints takes it too) serializes the guild's day count.
    await lockGuildWeek(tx, season.id, guildId, seasonWeek(nowMs));
    const today = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from season_points
      where season_id = ${season.id} and guild_id = ${guildId}::uuid and source = 'verified_daily'
        and at >= ${day.from} and at < ${day.to}`);
    const skip = verifiedDailySkip({
      onMapMs: i.onMapMs,
      enteredAt: i.enteredAt.getTime(),
      passAt: pass.since,
      joinedAt: new Date(mem.joined_at).getTime(),
      guildToday: Number(today.rows[0]?.n ?? 0),
    });
    if (!skip) {
      const ref = `${season.id}:${seasonDay(nowMs)}:${i.userId.toLowerCase()}`;
      const got = await awardPoints(tx, { ...base, source: "verified_daily", refId: ref, raw: SEASON.VERIFIED_DAILY_POINTS });
      if (got > 0) out.verified_daily = got;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------- reads

type BoardRow = {
  guild_id: string;
  tag: string;
  name: string;
  points: number;
  members: number;
  verified: number;
  rank: number;
  same_points: number;
  same_founded: number;
};

/**
 * The board (live guilds with points). GS P-15: every place is unique — `row_number` over points ↓,
 * founding time ↑, guild id ↑ (seasonBoardCompare in @extract/shared; `reached_at` and donation
 * points join with WP-11). same_points / same_founded name the step that broke a tie (SEASON_TIE_LABEL).
 */
function boardQuery(seasonId: string) {
  return sql`
    with totals as (
      select w.guild_id, sum(w.points + w.bonus)::int as points
      from season_guild_weeks w where w.season_id = ${seasonId} group by w.guild_id
    ), ranked as (
      select t.guild_id, g.tag, g.name, t.points,
        (select count(*)::int from guild_members m where m.guild_id = g.id) as members,
        (select count(*)::int from guild_members m join users u on u.id = m.user_id where m.guild_id = g.id and ${verifiedSql(sql`u.id`, seasonId)}) as verified,
        row_number() over (order by t.points desc, g.created_at asc, g.id asc)::int as rank,
        count(*) over (partition by t.points)::int as same_points,
        count(*) over (partition by t.points, g.created_at)::int as same_founded,
        g.created_at
      from totals t join guilds g on g.id = t.guild_id and g.disbanded_at is null
      where t.points > 0
    )`;
}

const tieOf = (r: BoardRow): SeasonTieStep | null => (Number(r.same_points) > 1 ? (Number(r.same_founded) > 1 ? "id" : "founded") : null);

const toRow = (r: BoardRow): SeasonGuildRowDto => ({
  rank: Number(r.rank),
  tag: r.tag,
  name: r.name,
  points: Number(r.points),
  members: Number(r.members),
  verified: Number(r.verified),
  tie: tieOf(r),
});

/** The top of the season's guild leaderboard (live guilds with points), and the caller's guild row. */
export async function seasonLeaderboard(
  q: Q,
  seasonId: string,
  me: string | null,
  limit: number = SEASON.LEADERBOARD_SIZE,
): Promise<{ rows: SeasonGuildRowDto[]; mine: SeasonGuildRowDto | null }> {
  const top = await q.execute<BoardRow>(sql`${boardQuery(seasonId)} select * from ranked order by rank limit ${limit}`);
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
        if (x) mine = { rank: null, tag: x.tag, name: x.name, points: 0, members: Number(x.members), verified: Number(x.verified), tie: null };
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
