/**
 * The week close (GS §3, cron `season-week-close`, daily at 00:10 UTC; WP-11). A season week is closed once
 * its end + WEEK_CLOSE_AFTER_MS has passed (24 h 10 min: the donations of the week are in, P-4 p. 4), in one
 * transaction, exactly once (the digest row is the mark; a re-run of a closed week writes nothing):
 *   1. P-11 for directly linked accounts (account_links.linked — pairs, never components — and the season's
 *      confirmed crowds): one ACCOUNT_WEEK_MAX for the two (or the crowd) over their rows in time order, and
 *      one verified daily bonus a UTC day; the excess goes by compensating rows (rule P-11);
 *   2. P-12, per guild: PvP from one victim guild ≤ PVP_FROM_VICTIM_MAX of that guild's non-PvP week, then
 *      PvP ≤ PVP_SHARE_MAX × the guild's non-PvP week (pvpWeekCuts), spread over the PvP rows by prorate
 *      (rule P-12, `pvp_victim_share` / `pvp_share`);
 *   3. the cache season_guild_weeks of the week (S, raw, W, reached_at, the guild's digest, closed) from
 *      board.ts guildCalcs — the same function the board reads with;
 *   4. the week digest (digest.ts) in season_week_digests.
 * GS §0.3 (rule changes apply from the next week): a season whose engine changed mid-way (the preseason `s0`:
 * migration 037 writes the changelog line `engine` v0 → v1 with the week after the deploy) closes its earlier weeks
 * without steps 1–2 — the rows the WP-1 engine journaled are not cut after the fact; steps 3–4 still run.
 * `snapshotBoardDaily` writes the day's board (season_board_daily) for the trend arrow and «Daily standings», and puts
 * the snapshot's top-10 places on record (guild_top10_marks, M-6 — WP-15, B-7).
 */
import { sql } from "drizzle-orm";
import { SEASON_RULES, prorate, pvpWeekCuts } from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { confirmedCrowds } from "../integrity/crowds";
import { listSeasons, weekBounds, weekDateOf, type SeasonInfo } from "./config";
import { digestOf, digestTotals, weekRows, type DigestRow } from "./digest";
import { guildCalcs, rankBoard } from "./board";
import { holdersAt } from "./holders";
import { markTop10 } from "../guild/members";
import { seasonLocks } from "../integrity/season-clock";
import { lockSeasonWeeks, voidTargets, writeCompensation, type VoidTarget } from "./marks";

const DAY_MS = 86_400_000;

const left = (t: VoidTarget) => t.points + t.voided;

/** P-11 for linked accounts (module doc, step 1). Returns the points taken. */
async function linkedCaps(tx: Tx, season: SeasonInfo, week: string, now: Date): Promise<number> {
  const rows = await voidTargets(tx, sql`p.season_id = ${season.pointsId} and p.week = ${week}::date and p.points > 0`);
  if (rows.length === 0) return 0;
  const byUser = new Map<string, VoidTarget[]>();
  for (const r of rows) {
    const u = (r.origUserId ?? r.userId).toLowerCase();
    byUser.set(u, [...(byUser.get(u) ?? []), r]);
  }
  const users = [...byUser.keys()];
  const l = await tx.execute<{ lo: string; hi: string }>(sql`
    select user_lo::text as lo, user_hi::text as hi from account_links
    where linked and user_lo = any(${`{${users.join(",")}}`}::uuid[]) and user_hi = any(${`{${users.join(",")}}`}::uuid[])
    order by user_lo, user_hi`);
  const groups: string[][] = l.rows.map((x) => [x.lo.toLowerCase(), x.hi.toLowerCase()]);
  for (const c of await confirmedCrowds(tx, season.pointsId)) {
    const g = [...new Set(c.map((x) => x.toLowerCase()))].filter((u) => byUser.has(u)).sort();
    if (g.length > 1) groups.push(g);
  }
  let taken = 0;
  for (const g of groups) {
    const key = g.join("+");
    const mine = g.flatMap((u) => byUser.get(u) ?? []).sort((a, b) => a.at - b.at || a.id - b.id);
    // One verified daily bonus a UTC day for the group (the first counted one stays).
    const seenDay = new Set<number>();
    for (const r of mine) {
      if (r.source !== "verified_daily" || left(r) <= 0) continue;
      const day = Math.floor(r.at / DAY_MS);
      if (seenDay.has(day)) taken += await writeCompensation(tx, r, left(r), { rule: "P-11", key: `P-11:p8:${key}`, now });
      seenDay.add(day);
    }
    // One weekly limit for the group, in time order.
    let room = SEASON_RULES.ACCOUNT_WEEK_MAX;
    for (const r of mine) {
      const have = left(r);
      if (have <= 0) continue;
      const keep = Math.min(have, room);
      room -= keep;
      if (have > keep) taken += await writeCompensation(tx, r, have - keep, { rule: "P-11", key: `P-11:${key}`, reason: "account_week_max", now });
    }
  }
  return taken;
}

/** P-12 (module doc, step 2). Returns the points taken. */
async function pvpCuts(tx: Tx, season: SeasonInfo, week: string, now: Date): Promise<number> {
  const rows = await voidTargets(tx, sql`p.season_id = ${season.pointsId} and p.week = ${week}::date and p.guild_id is not null and p.points > 0`);
  const nonPvp = new Map<string, number>();
  const pvp = new Map<string, Array<VoidTarget & { victim: string | null }>>();
  const victimOf = new Map<number, string | null>();
  if (rows.some((r) => r.source === "pvp")) {
    const v = await tx.execute<{ id: number; victim_guild_id: string | null }>(sql`
      select id, victim_guild_id::text as victim_guild_id from season_points
      where season_id = ${season.pointsId} and week = ${week}::date and source = 'pvp' and voids_id is null`);
    for (const x of v.rows) victimOf.set(Number(x.id), x.victim_guild_id ? x.victim_guild_id.toLowerCase() : null);
  }
  for (const r of rows) {
    const g = r.guildId!.toLowerCase();
    if (r.source === "pvp") pvp.set(g, [...(pvp.get(g) ?? []), { ...r, victim: victimOf.get(r.id) ?? null }]);
    else nonPvp.set(g, (nonPvp.get(g) ?? 0) + left(r));
  }
  let taken = 0;
  for (const [g, list] of [...pvp].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const byVictim = new Map<string, Array<VoidTarget & { victim: string | null }>>();
    for (const r of list) if (r.victim) byVictim.set(r.victim, [...(byVictim.get(r.victim) ?? []), r]);
    const cuts = pvpWeekCuts({
      nonPvp: nonPvp.get(g) ?? 0,
      byVictim: [...byVictim].map(([victimGuildId, rs]) => ({ victimGuildId, pvp: rs.reduce((n, r) => n + left(r), 0), victimNonPvp: nonPvp.get(victimGuildId) ?? 0 })),
    });
    for (const vc of cuts.victimCuts) {
      const rs = byVictim.get(vc.victimGuildId)!;
      const parts = prorate(rs.map(left), vc.cut);
      for (const [k, r] of rs.entries()) {
        if (parts[k]! > 0) taken += await writeCompensation(tx, r, parts[k]!, { rule: "P-12", key: "P-12a", reason: "pvp_victim_share", now });
      }
    }
    if (cuts.shareCut > 0) {
      const parts = prorate(list.map(left), cuts.shareCut);
      for (const [k, r] of list.entries()) {
        if (parts[k]! > 0) taken += await writeCompensation(tx, r, parts[k]!, { rule: "P-12", key: "P-12b", reason: "pvp_share", now });
      }
    }
  }
  return taken;
}

/**
 * Writes season_guild_weeks for `week` from the journal (board.ts guildCalcs); `closed` marks a closed week. `rows` —
 * the week's digest rows if the caller has them.
 */
export async function refreshGuildWeeks(tx: Pick<Tx, "execute">, season: SeasonInfo, week: string, at: number, closed: boolean, rows?: readonly DigestRow[]): Promise<number> {
  const holders = await holdersAt(tx, season, at);
  const calcs = await guildCalcs(tx, season, holders);
  // The week's rows by guild, once (not one pass over every row of the week per guild).
  const byGuild = new Map<string, DigestRow[]>();
  for (const r of rows ?? (await weekRows(tx, season.pointsId, week))) {
    if (!r.guildId) continue;
    const g = r.guildId.toLowerCase();
    const list = byGuild.get(g);
    if (list) list.push(r);
    else byGuild.set(g, [r]);
  }
  let n = 0;
  for (const c of calcs.values()) {
    const wk = c.weeks.get(week);
    if (!wk) continue;
    const own = byGuild.get(c.guildId) ?? [];
    const digest = own.length > 0 ? digestOf(own) : null;
    await tx.execute(sql`
      insert into season_guild_weeks (season_id, guild_id, week, points, bonus, raw, w, closed, reached_at, digest, updated_at)
      values (${season.pointsId}, ${c.guildId}::uuid, ${week}::date, ${Math.max(0, wk.s - wk.bonus)}, ${Math.max(0, wk.bonus)}, ${wk.raw}, ${wk.w},
        ${closed}, ${wk.lastAt === null ? null : new Date(wk.lastAt)}, ${digest}, ${new Date(at)})
      on conflict (season_id, guild_id, week) do update set points = excluded.points, bonus = excluded.bonus, raw = excluded.raw,
        w = excluded.w, closed = season_guild_weeks.closed or excluded.closed, reached_at = excluded.reached_at, digest = excluded.digest,
        updated_at = excluded.updated_at`);
    n++;
  }
  return n;
}

export interface WeekCloseResult {
  seasonId: string;
  week: string;
  weekNo: number;
  status: "closed" | "already";
  /** Steps 1–2 ran (false: a week before the season's v1 engine, engineFromWeek). */
  cuts: boolean;
  p11: number;
  p12: number;
  guilds: number;
  sha256: string | null;
}

/**
 * The first week of the season the v1 week close cuts (module doc, GS §0.3): the season's changelog line `engine`
 * → v1 (its effective_week), else 1.
 */
export async function engineFromWeek(q: Pick<Tx, "execute">, seasonId: string): Promise<number> {
  const r = await q.execute<{ w: number | null }>(sql`
    select min(effective_week)::int as w from season_rules_changelog
    where season_id = ${seasonId} and param = 'engine' and new_value = '"v1"'::jsonb`);
  return Number(r.rows[0]?.w ?? 1) || 1;
}

/** Close season week `weekNo` (module doc). Idempotent. */
export async function closeWeek(db: Db, season: SeasonInfo, weekNo: number, now: Date = new Date()): Promise<WeekCloseResult> {
  const bounds = weekBounds(season, weekNo);
  const week = weekDateOf(season, bounds.start);
  const base = { seasonId: season.pointsId, week, weekNo, cuts: false, p11: 0, p12: 0, guilds: 0, sha256: null };
  return db.transaction(async (tx) => {
    await lockSeasonWeeks(tx, [{ seasonId: season.pointsId, week }]);
    const had = await tx.execute(sql`select 1 from season_week_digests where season_id = ${season.pointsId} and week = ${week}::date`);
    if (had.rows.length > 0) return { ...base, status: "already" as const };
    const cuts = weekNo >= (await engineFromWeek(tx, season.pointsId));
    const p11 = cuts ? await linkedCaps(tx, season, week, now) : 0;
    const p12 = cuts ? await pvpCuts(tx, season, week, now) : 0;
    const rows = await weekRows(tx, season.pointsId, week);
    const guilds = await refreshGuildWeeks(tx, season, week, now.getTime(), true, rows);
    const sha256 = digestOf(rows);
    await tx.execute(sql`
      insert into season_week_digests (season_id, week, week_no, sha256, row_count, totals, closed_at)
      values (${season.pointsId}, ${week}::date, ${weekNo}, ${sha256}, ${rows.length}, ${JSON.stringify(digestTotals(rows))}::jsonb, ${now})`);
    return { ...base, status: "closed" as const, cuts, p11, p12, guilds, sha256 };
  });
}

/** The effective end of each season: its ends_at, else the start of the next season row. */
function effectiveEnd(seasons: readonly SeasonInfo[], s: SeasonInfo): number | null {
  if (s.endsAt !== null) return s.endsAt;
  const next = seasons.filter((x) => x.startsAt !== null && s.startsAt !== null && x.startsAt > s.startsAt).sort((a, b) => a.startsAt! - b.startsAt!)[0];
  return next?.startsAt ?? null;
}

/** Close every week that is due in every season not yet final (module doc). */
export async function closeDueWeeks(db: Db, now: Date = new Date()): Promise<WeekCloseResult[]> {
  const out: WeekCloseResult[] = [];
  const seasons = await listSeasons(db);
  for (const s0 of seasons) {
    if (s0.startsAt === null || s0.status === "final") continue;
    const s: SeasonInfo = { ...s0, endsAt: effectiveEnd(seasons, s0) };
    for (let no = 1; ; no++) {
      const b = weekBounds(s, no);
      if (s.endsAt !== null && b.start >= s.endsAt) break;
      if (b.end + SEASON_RULES.WEEK_CLOSE_AFTER_MS > now.getTime()) break;
      const done = await db.execute(sql`select 1 from season_week_digests where season_id = ${s.pointsId} and week = ${weekDateOf(s, b.start)}::date`);
      if (done.rows.length > 0) continue;
      out.push(await closeWeek(db, s, no, now));
    }
  }
  return out;
}

/** Advisory lock namespace of one day's board snapshot (`<season>:<day>`). */
const DAY_SNAPSHOT_LOCK_NS = 727_106;

/**
 * The day's board snapshot (season_board_daily; once a day, written whole in one transaction — a re-run, or a
 * second cron run at the same time, finds the day and writes nothing, so the cron's `season_top3` lines go out
 * once) — GS §6.6 «Daily standings» (GET /api/season/board/daily) and the trend arrows: the season place and score,
 * and the place on the board of the week holding `now` (week, week_pos — the This week tab's trend). The snapshot's
 * first SEASON_RULES.TOP_PLACES go on record in guild_top10_marks (markTop10; M-6 «ever in the top 10» bars
 * disbanding) in the same transaction — only in a season with an end and before it ends, as the guild-pending cron's
 * topPlacesSweep (the preseason has no top-10 consequences). Returns rows written.
 */
export async function snapshotBoardDaily(db: Db, season: SeasonInfo, now: Date = new Date()): Promise<number> {
  const day = new Date(Math.floor(now.getTime() / DAY_MS) * DAY_MS).toISOString().slice(0, 10);
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${DAY_SNAPSHOT_LOCK_NS}, hashtext(${`${season.pointsId}:${day}`}))`);
    const had = await tx.execute(sql`select 1 from season_board_daily where season_id = ${season.pointsId} and day = ${day}::date limit 1`);
    if (had.rows.length > 0) return 0;
    const b = await rankBoard(tx, season, { at: now.getTime() });
    const wk = await rankBoard(tx, season, { at: now.getTime(), scope: "week", holders: b.holders });
    const weekPos = new Map(wk.ranked.map((r) => [r.calc.guildId, r.pos] as const));
    let n = 0;
    for (const r of b.ranked) {
      const ins = await tx.execute(sql`
        insert into season_board_daily (season_id, day, guild_id, pos, score, week_counted, week, week_pos)
        values (${season.pointsId}, ${day}::date, ${r.calc.guildId}::uuid, ${r.pos}, ${r.calc.score}, ${r.week?.w ?? 0}, ${wk.weekDate}::date,
          ${weekPos.get(r.calc.guildId) ?? null})
        on conflict do nothing returning guild_id`);
      n += ins.rows.length;
    }
    const locks = seasonLocks(season);
    if (locks && now.getTime() < locks.endsAt) {
      for (const r of b.ranked.slice(0, SEASON_RULES.TOP_PLACES)) await markTop10(tx, season.pointsId, r.calc.guildId, r.pos, now.getTime());
    }
    return n;
  });
}
