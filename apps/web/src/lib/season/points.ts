/**
 * Season points, the guild leaderboard of a season (docs/GUILDS.md «Сезон», rules in @extract/shared
 * season.ts, docs/GUILD_SEASON_RULES.md). Sources v1, all credited by the web at a raid exit
 * (applyExit, lib/inventory/raids.ts, inside its transaction, registered players of live raids only):
 *   extract         a qualifying extract: SEASON.EXTRACT_POINTS + 1 per SEASON.LOOT_CR_PER_POINT CR of
 *                   extracted loot (the autosell CR of the haul, dog tags excluded, + the reference CR
 *                   value of uniques the game minted in this raid — GS P-2 on Steppe, never loadout
 *                   gear), ≤ SEASON.LOOT_MAX_POINTS loot points;
 *   boss            SEASON.BOSS_POINTS per boss kill of the exit, only when the exit is an extract
 *                   (GS P-6, exitBossPoints);
 *   pvp             SEASON.PVP_POINTS per ranked PvP kill (the PvP XP anti-farm rules: victim level ≥ 5,
 *                   account ≥ 72 h, ≤ 2 ranked kills per pair per 24 h) that also passes GS P-7's
 *                   preseason part (pvpKillSkip): the killer extracts, the victim's session guild (the
 *                   snapshot of the victim's entry the kill ended, victimSession) is another guild
 *                   founded ≥ 72 h ago, one counted death per victim a UTC day, ≤ 10 counted kills
 *                   per killer a UTC day (counted = a row with points > 0; the day is the kill's —
 *                   the victim's death, killTime — not the killer's exit). One row per kill
 *                   (ref `kill:<pvp_kills.id>`, `at` = the kill);
 *   verified_daily  +SEASON.VERIFIED_DAILY_POINTS once a UTC day for a verified member (season pass)
 *                   whose raid that day lasted ≥ 8 min on the map, with the pass held at the raid's
 *                   entry and ≥ 24 h in the guild at the entry, ≤ 20 a guild a day (GS P-8).
 * Points go to the guild of the session (GS P-1): the snapshot raid_entries.guild_id taken at entry,
 * and only while the player is still in that membership at the exit (joined mid-raid, left mid-raid,
 * or left and rejoined the same guild mid-raid = nothing earned). Every row keeps the member, so leaving keeps the personal contribution on record.
 * Every row is journaled whole (points = raw_points) and added to the guild's week row
 * (season_guild_weeks: raid sources in `points`, the verified bonus in `bonus`). There is no hard
 * weekly cap any more: the board counts each week through the knee of GS P-13 (preseasonWeekScore,
 * weekScoreSql — full up to SEASON.KNEE_K, the rest at SEASON.KNEE_RATE) and a member's contribution
 * is their share of it (c × W / S per week). Idempotent: season_points is unique on (source, ref_id)
 * (ref = the raid entry, the kill, or season:day:user). No points after SPOILS_SEASON_END.
 * Rows are journaled under SeasonInfo.pointsId — `s0` in the preseason (GS §1), so turning
 * SPOILS_PRESEASON off resets the board; the pass (verified) is always the SeasonInfo.id one.
 */
import { sql } from "drizzle-orm";
import {
  SEASON,
  SEASON_KNEE_RATE_BPS,
  exitBossPoints,
  extractPoints,
  isBonusSource,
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
import { nonHolderPairs, type ScorePairs } from "../guild/holders";
import { currentSeason, seasonOpen, type SeasonInfo, type SeasonKeys } from "./config";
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

/**
 * GS P-13 in SQL: the counted week W of a week row's points S (`s`, an int expression) — in full up to
 * SEASON.KNEE_K, the rest at SEASON.KNEE_RATE, rounded down. The same integers as preseasonWeekScore
 * in @extract/shared (the board test checks the two agree).
 */
export function weekScoreSql(s: ReturnType<typeof sql>) {
  return sql`(least(${s}, ${SEASON.KNEE_K}) + (greatest(${s} - ${SEASON.KNEE_K}, 0)::bigint * ${SEASON_KNEE_RATE_BPS}) / 10000)`;
}

/** The guild's week row (created when missing), locked for this transaction (serializes the guild's P-8 day count). */
async function lockGuildWeek(tx: Tx, seasonId: string, guildId: string, week: string): Promise<void> {
  await tx.execute(sql`
    insert into season_guild_weeks (season_id, guild_id, week) values (${seasonId}, ${guildId}::uuid, ${week})
    on conflict do nothing`);
  await tx.execute(sql`
    select 1 from season_guild_weeks where season_id = ${seasonId} and guild_id = ${guildId}::uuid and week = ${week} for update`);
}

/**
 * One earning: the ledger row (once per source + ref; written whole — no weekly cap, the board takes
 * the week through the knee) and the guild's week row (`points`, or `bonus` for the verified bonus).
 * The week is the one of `now` (a kill: the kill's time). Returns the points credited (0: already on record).
 */
export async function awardPoints(tx: Tx, a: AwardInput): Promise<number> {
  const points = Math.max(0, Math.floor(a.raw));
  if (points <= 0) return 0;
  const week = seasonWeek(a.now.getTime());
  await lockGuildWeek(tx, a.seasonId, a.guildId, week);
  const ins = await tx.execute(sql`
    insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
    values (${a.seasonId}, ${a.guildId}::uuid, ${a.userId}::uuid, ${a.source}, ${a.refId}, ${points}, ${points}, ${week}, ${a.now})
    on conflict (source, ref_id) do nothing returning id`);
  if (ins.rows.length === 0) return 0;
  await tx.execute(
    isBonusSource(a.source)
      ? sql`update season_guild_weeks set bonus = bonus + ${points}, updated_at = ${a.now}
            where season_id = ${a.seasonId} and guild_id = ${a.guildId}::uuid and week = ${week}`
      : sql`update season_guild_weeks set points = points + ${points}, updated_at = ${a.now}
            where season_id = ${a.seasonId} and guild_id = ${a.guildId}::uuid and week = ${week}`,
  );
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
 * Counted season kills in the UTC day `day`, of one killer or of one victim: a pvp row of the kill
 * (written by this module) that credited points, by the kill's time (the row's `at`, killTime), not
 * the killer's exit — a kill at 23:50 UTC settled after midnight counts for the day it happened. A
 * row a later limit zeroes (S1: `account_week_max`) is not counted, so it neither uses up the
 * victim's one death a day nor the killer's limit (GS P-7 «засчитанная»). The exit (pvp_kills.at)
 * is never before the kill, so `k.at >= from` only narrows the scan (pvp_kills_board_idx /
 * pvp_kills_pair_idx).
 */
async function countedKills(tx: Tx, who: { killerId: string } | { victimId: string }, day: { from: Date; to: Date }): Promise<number> {
  const r = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from pvp_kills k
    join season_points p on p.source = 'pvp' and p.ref_id = 'kill:' || k.id::text and p.points > 0
    where k.ranked and k.at >= ${day.from} and p.at >= ${day.from} and p.at < ${day.to}
      and ${"killerId" in who ? sql`k.killer_id = ${who.killerId}::uuid` : sql`k.victim_id = ${who.victimId}::uuid`}`);
  return Number(r.rows[0]?.n ?? 0);
}

/**
 * The victim's session guild (GS P-1, `pvpKillSkip`) with that guild's founding time (null when the
 * guild is gone): the snapshot of the victim's entry in this shard that this kill ended. The exit
 * report names victims only, so the entry is found from what the web already has, best first:
 *   1. the victim's death settled in this shard during the killer's session (raid_exits.at between
 *      the killer's entry and exit) whose report names this killer (`killedBy` = nickname, a human
 *      killer: `killedByRole` 0) — the exact session;
 *   2. the victim's entry still active (its death report not settled yet; one active entry a user,
 *      so it cannot have re-entered);
 *   3. a death in this shard during the killer's session (older servers without `killedBy`);
 *   4. the latest entry admitted before the killer's exit.
 * So a victim who died, switched guilds and re-entered the same shard before the killer settled is
 * judged by the session the kill ended, not the newer one (WP-1 review).
 * `killedAt` is the kill's time for the GS P-7 day limits: the victim's death report (settled as the
 * victim left the map) in cases 1 and 3; otherwise the killer's exit `now` (the death is not on
 * record yet). Always within the killer's session.
 */
type VictimSession = { guildId: string | null; foundedAt: number | null; killedAt: Date };

async function victimSession(
  tx: Tx,
  victimId: string,
  matchId: string,
  killer: { nickname: string | null; enteredAt: Date },
  now: Date,
): Promise<VictimSession> {
  const inKillerSession = sql`x.exit = 'dead' and x.at >= ${killer.enteredAt} and x.at <= ${now}`;
  const r = await tx.execute<{ guild_id: string | null; created_at: Date | string | null; pick: number; died_at: Date | string | null }>(sql`
    select e.guild_id, g.created_at, x.at as died_at,
      case
        when ${inKillerSession} and x.report->>'killedBy' = ${killer.nickname ?? ""}
          and coalesce(x.report->>'killedByRole', '0') = '0' then 0
        when e.status = 'active' then 1
        when ${inKillerSession} then 2
        else 3
      end as pick
    from raid_entries e
    left join raid_exits x on x.entry_id = e.entry_id
    left join guilds g on g.id = e.guild_id and g.disbanded_at is null
    where e.user_id = ${victimId}::uuid and e.match_id = ${matchId}::uuid and e.created_at <= ${now}
    order by pick, e.created_at desc
    limit 1`);
  const x = r.rows[0];
  const pick = Number(x?.pick ?? 3);
  const diedAt = (pick === 0 || pick === 2) && x?.died_at ? new Date(x.died_at) : null;
  return {
    guildId: x?.guild_id ? String(x.guild_id) : null,
    foundedAt: x?.created_at ? new Date(x.created_at).getTime() : null,
    killedAt: diedAt && diedAt.getTime() <= now.getTime() ? diedAt : now,
  };
}

/** All season points of one exit (see the module doc). Empty without a session guild or after the season. */
export async function awardSeasonPointsForExit(tx: Tx, i: ExitPointsInput, season: SeasonInfo = currentSeason()): Promise<ExitPoints> {
  const nowMs = i.now.getTime();
  if (!seasonOpen(season, nowMs)) return {};
  const member = await tx.execute<{ guild_id: string; joined_at: Date | string }>(sql`
    select m.guild_id, m.joined_at from guild_members m join guilds g on g.id = m.guild_id
    where m.user_id = ${i.userId}::uuid and g.disbanded_at is null`);
  const mem = member.rows[0];
  const session = sessionGuild(
    i.sessionGuildId,
    mem ? { guildId: String(mem.guild_id), joinedAt: new Date(mem.joined_at).getTime() } : null,
    i.enteredAt.getTime(),
  );
  if (!session.guildId || !mem) return {};
  const guildId = session.guildId;
  // GS P-7: kills score on the killer's extract only (pvpKillSkip `not_extracted`); a kill of an exit
  // that did not extract writes nothing and leaves the victim's day untouched.
  const kills = i.exit === "extract" ? i.rankedKills : [];
  // Two killers of one victim settling at once must not both count it (a killer's own exits are
  // serialized by applyExit's users row lock). Taken sorted and before any guild week row lock, so
  // two exits never wait on each other in opposite order.
  for (const v of [...new Set(kills.map((k) => k.victimId.toLowerCase()))].sort()) {
    await tx.execute(sql`select pg_advisory_xact_lock(${VICTIM_LOCK_NS}, hashtext(${v}))`);
  }
  // Each kill's victim session (read only): its guild and the kill's time, hence the kill's week.
  const judged: { kill: ExitPointsInput["rankedKills"][number]; victim: VictimSession }[] = [];
  if (kills.length > 0) {
    const nick = await tx.execute<{ nickname: string }>(sql`select nickname from users where id = ${i.userId}::uuid`);
    const killer = { nickname: nick.rows[0]?.nickname ?? null, enteredAt: i.enteredAt };
    for (const k of kills) judged.push({ kill: k, victim: await victimSession(tx, k.victimId, i.matchId, killer, i.now) });
  }
  const pass = await passStatus(tx, i.userId, season.id);
  const ext = extractPoints(i.exit, i.onMapMs, i.lootCr);
  const boss = exitBossPoints(i.exit, i.bossKills);
  // Every guild week row this exit may write, locked up front in week order: the exit's own week (raid
  // points, the verified bonus) and each kill's week (a kill before Monday 00:00 UTC settled after it
  // goes to the week it happened). Taken one by one as the points came, two exits of one guild that
  // straddle the week boundary could lock the two rows in opposite order — a deadlock, one exit rolled
  // back. awardPoints' own lockGuildWeek then finds the row already held.
  const weeks = new Set(judged.map((x) => seasonWeek(x.victim.killedAt.getTime())));
  if (ext > 0 || boss.points > 0 || pass.has) weeks.add(seasonWeek(nowMs));
  for (const w of [...weeks].sort()) await lockGuildWeek(tx, season.pointsId, guildId, w);
  const out: ExitPoints = {};
  const base = { seasonId: season.pointsId, guildId, userId: i.userId, now: i.now };
  if (ext > 0) out.extract = await awardPoints(tx, { ...base, source: "extract", refId: i.entryId, raw: ext });
  if (boss.points > 0) out.boss = await awardPoints(tx, { ...base, source: "boss", refId: i.entryId, raw: boss.points });
  if (judged.length > 0) {
    let pvp = 0;
    for (const { kill: k, victim } of judged) {
      // GS P-7 day limits count by the UTC day of the kill (the row's `at`), not of the exit.
      const killDay = utcDay(victim.killedAt.getTime());
      const skip = pvpKillSkip({
        killerExtracted: i.exit === "extract",
        killerGuildId: guildId,
        victimGuildId: victim.guildId,
        victimGuildFoundedAt: victim.foundedAt,
        victimToday: await countedKills(tx, { victimId: k.victimId }, killDay),
        killerToday: await countedKills(tx, { killerId: i.userId }, killDay),
        now: nowMs,
      });
      if (skip) continue;
      pvp += await awardPoints(tx, { ...base, now: victim.killedAt, source: "pvp", refId: `kill:${k.killId}`, raw: SEASON.PVP_POINTS });
    }
    if (pvp > 0) out.pvp = pvp;
  }
  if (pass.has) {
    const day = utcDay(nowMs);
    // The guild's week row, locked above, serializes the guild's day count.
    const today = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from season_points
      where season_id = ${season.pointsId} and guild_id = ${guildId}::uuid and source = 'verified_daily'
        and at >= ${day.from} and at < ${day.to}`);
    const skip = verifiedDailySkip({
      onMapMs: i.onMapMs,
      enteredAt: i.enteredAt.getTime(),
      passAt: pass.since,
      joinedAt: new Date(mem.joined_at).getTime(),
      guildToday: Number(today.rows[0]?.n ?? 0),
    });
    if (!skip) {
      const ref = `${season.pointsId}:${seasonDay(nowMs)}:${i.userId.toLowerCase()}`;
      // One bonus a member a day: on the WP-1 release day the old web may already have paid today's
      // under the Season 1 id (`<id>:<day>:<user>` — refs never move between ids, the preseason sweep
      // keeps them), so the preseason looks for that ref too.
      const legacy = season.pointsId !== season.id ? `${season.id}:${seasonDay(nowMs)}:${i.userId.toLowerCase()}` : ref;
      const paidToday = await tx.execute(sql`
        select 1 from season_points where source = 'verified_daily' and ref_id in (${ref}, ${legacy}) limit 1`);
      if (paidToday.rows.length === 0) {
        const got = await awardPoints(tx, { ...base, source: "verified_daily", refId: ref, raw: SEASON.VERIFIED_DAILY_POINTS });
        if (got > 0) out.verified_daily = got;
      }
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
 * The season of a board read: the points and pass ids, and — for the M-8 score holders — the end (the roster
 * lock is T−21) and the preseason flag (no lock). Without them the read is before any lock.
 */
export type BoardSeason = SeasonKeys & Partial<Pick<SeasonInfo, "endsAt" | "preseason">>;

/** The season as nonHolderPairs reads it: the lock, and the points id that bounds its candidates to this season's rows. */
const lockSeason = (s: BoardSeason) => ({ id: s.id, pointsId: s.pointsId, endsAt: s.endsAt ?? null, preseason: s.preseason ?? false });
const uuidArray = (ids: readonly string[]) => `{${ids.join(",")}}`;

/**
 * The guilds' counted totals (GS P-13) over their score holders (M-8, WP-12): each week's points + bonus less
 * the rows of the (guild, user) pairs that are not score holders at the read (`ex`, holders.ts
 * nonHolderPairs — a voluntary leaver before the roster lock, M-4), then the knee. CTE `totals(guild_id, points)`.
 */
function totalsCte(season: SeasonKeys, ex: ScorePairs, guildId: string | null = null) {
  const one = guildId ? sql`and w.guild_id = ${guildId}::uuid` : sql``;
  return sql`
    ex as (
      select * from unnest(${uuidArray(ex.guilds)}::uuid[], ${uuidArray(ex.users)}::uuid[]) as e(guild_id, user_id)
    ), xw as (
      select p.guild_id, p.week,
        coalesce(sum(p.points) filter (where p.source <> 'verified_daily'), 0)::bigint as points,
        coalesce(sum(p.points) filter (where p.source = 'verified_daily'), 0)::bigint as bonus
      from season_points p join ex on ex.guild_id = p.guild_id and ex.user_id = p.user_id
      where p.season_id = ${season.pointsId} group by p.guild_id, p.week
    ), counted as (
      -- isBonusSource: the verified bonus sits in bonus, every other source in points (awardPoints).
      select w.guild_id, w.week,
        greatest(w.points - coalesce(xw.points, 0), 0) as points,
        greatest(w.bonus - coalesce(xw.bonus, 0), 0) as bonus,
        greatest(w.points - coalesce(xw.points, 0), 0) + greatest(w.bonus - coalesce(xw.bonus, 0), 0) as s
      from season_guild_weeks w left join xw on xw.guild_id = w.guild_id and xw.week = w.week
      where w.season_id = ${season.pointsId} ${one}
    ), totals as (
      select guild_id, sum(${weekScoreSql(sql`s`)})::int as points from counted group by guild_id
    )`;
}

/**
 * The board (live guilds with points): a guild's points are the sum of its counted weeks (GS P-13,
 * weekScoreSql over the week's points + bonus of its score holders, totalsCte). GS P-15: every place is unique —
 * `row_number` over points ↓, founding time ↑, guild id ↑ (seasonBoardCompare in @extract/shared; `reached_at`
 * and donation points join with WP-11). same_points / same_founded name the step that broke a tie
 * (SEASON_TIE_LABEL). Points of `season.pointsId`, verified members by the pass of `season.id`.
 */
function boardQuery(season: SeasonKeys, ex: ScorePairs) {
  return sql`
    with ${totalsCte(season, ex)}, ranked as (
      select t.guild_id, g.tag, g.name, t.points,
        (select count(*)::int from guild_members m where m.guild_id = g.id) as members,
        (select count(*)::int from guild_members m join users u on u.id = m.user_id where m.guild_id = g.id and ${verifiedSql(sql`u.id`, season.id)}) as verified,
        row_number() over (order by t.points desc, g.created_at asc, g.id asc)::int as rank,
        count(*) over (partition by t.points)::int as same_points,
        count(*) over (partition by t.points, g.created_at)::int as same_founded,
        g.created_at
      from totals t join guilds g on g.id = t.guild_id and g.disbanded_at is null
      where t.points > 0
    )`;
}

/**
 * Ids of the guilds on the board's first `n` places at `at` (the order of boardQuery, without its member counts):
 * the top-10 checks of M-5 / M-6 (lib/guild/members.ts) and the merge lock (lib/account/merge.ts).
 */
export async function boardTopGuildIds(q: Q, season: BoardSeason, n: number, at: number = Date.now()): Promise<string[]> {
  const ex = await nonHolderPairs(q, lockSeason(season), at);
  const r = await q.execute<{ guild_id: string }>(sql`
    with ${totalsCte(season, ex)}
    select t.guild_id::text as guild_id from totals t join guilds g on g.id = t.guild_id and g.disbanded_at is null
    where t.points > 0 order by t.points desc, g.created_at asc, g.id asc limit ${n}`);
  return r.rows.map((x) => x.guild_id.toLowerCase());
}

const tieOf = (r: BoardRow): SeasonTieStep | null => (Number(r.same_points) > 1 ? (Number(r.same_founded) > 1 ? "guild_id" : "founded") : null);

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
  season: BoardSeason,
  me: string | null,
  limit: number = SEASON.LEADERBOARD_SIZE,
  at: number = Date.now(),
): Promise<{ rows: SeasonGuildRowDto[]; mine: SeasonGuildRowDto | null }> {
  const ex = await nonHolderPairs(q, lockSeason(season), at);
  const top = await q.execute<BoardRow>(sql`${boardQuery(season, ex)} select * from ranked order by rank limit ${limit}`);
  const rows = top.rows.map(toRow);
  let mine: SeasonGuildRowDto | null = null;
  if (me) {
    const g = await liveGuildOf(q, me);
    if (g) {
      const r = await q.execute<BoardRow>(sql`${boardQuery(season, ex)} select * from ranked where guild_id = ${g}::uuid`);
      if (r.rows[0]) mine = toRow(r.rows[0]);
      else {
        const t = await q.execute<{ tag: string; name: string; members: number; verified: number }>(sql`
          select g.tag, g.name,
            (select count(*)::int from guild_members m where m.guild_id = g.id) as members,
            (select count(*)::int from guild_members m join users u on u.id = m.user_id where m.guild_id = g.id and ${verifiedSql(sql`u.id`, season.id)}) as verified
          from guilds g where g.id = ${g}::uuid`);
        const x = t.rows[0];
        if (x) mine = { rank: null, tag: x.tag, name: x.name, points: 0, members: Number(x.members), verified: Number(x.verified), tie: null };
      }
    }
  }
  return { rows, mine };
}

/**
 * A guild's season standing for its members: total (the sum of counted weeks, GS P-13), this week's
 * points (raid + verified bonus) and what they count after the knee, each member's contribution (points
 * of `season.pointsId`, verified marks by the pass of `season.id`). A contribution is the member's
 * share of each counted week, c × W / S rounded down (GS «Вклад участника», without the pass date
 * filter Z-1 of the prize split): past the knee every member's points count at the same rate, whoever
 * raided first (gap 6 of the «guild-season» code map). Only score holders count (M-8, totalsCte): a
 * voluntary leaver's rows leave the weeks and the list before the roster lock (M-4); a kicked member who
 * has not joined another guild stays in both.
 */
export async function guildSeasonStanding(
  q: Q,
  season: BoardSeason,
  guildId: string,
  me: string,
  now: number,
): Promise<{ points: number; weekPoints: number; weekBonus: number; weekCounted: number; members: SeasonMemberDto[]; mine: number }> {
  const week = seasonWeek(now);
  const ex = await nonHolderPairs(q, lockSeason(season), now, guildId);
  const t = await q.execute<{ points: number; week_points: number; week_bonus: number; week_counted: number }>(sql`
    with ${totalsCte(season, ex, guildId)}
    select coalesce(sum(${weekScoreSql(sql`s`)}), 0)::int as points,
      coalesce(sum(points) filter (where week = ${week}), 0)::int as week_points,
      coalesce(sum(bonus) filter (where week = ${week}), 0)::int as week_bonus,
      coalesce(sum(${weekScoreSql(sql`s`)}) filter (where week = ${week}), 0)::int as week_counted
    from counted`);
  // Current members (0 when they earned nothing yet) and former ones whose rows still count here.
  const m = await q.execute<{ user_id: string; nickname: string; points: number; verified: boolean; member: boolean }>(sql`
    with ${totalsCte(season, ex, guildId)}, weeks as (
      select week, s, ${weekScoreSql(sql`s`)} as w from counted
    ), mine as (
      select p.user_id, p.week, sum(p.points)::bigint as c from season_points p
      where p.season_id = ${season.pointsId} and p.guild_id = ${guildId}::uuid
        and not exists (select 1 from ex where ex.guild_id = p.guild_id and ex.user_id = p.user_id)
      group by p.user_id, p.week
    ), earned as (
      select c.user_id,
        sum(case when wk.s is null or wk.s <= 0 or wk.w >= wk.s then c.c else (c.c * wk.w) / wk.s end)::int as points
      from mine c left join weeks wk on wk.week = c.week group by c.user_id
    ), people as (
      select user_id from guild_members where guild_id = ${guildId}::uuid
      union select user_id from earned
    )
    select u.id as user_id, u.nickname, coalesce(e.points, 0)::int as points, ${verifiedSql(sql`u.id`, season.id)} as verified,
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
    weekCounted: Number(t.rows[0]?.week_counted ?? 0),
    members,
    mine: members.find((x) => x.you)?.points ?? 0,
  };
}
