/**
 * The guild board v1 (WP-11, GS §3, §6.1, §6.8): computed from the journal (season_points), never from a
 * counter — `S(g, w)` is the sum of the counted rows (compensations included, held rows excluded) of g's
 * score holders (holders.ts, M-8) with guild_id = g; W = guildWeek(S) (P-13), the season score the best
 * BEST_WEEKS W (P-14); the order is compareGuilds (P-15: score ↓, reached_at ↑, donation points ↓, founded ↑,
 * id). season_guild_weeks is the cache the week close writes from the same functions (week-close.ts), and
 * the nightly invariant compares the two.
 *
 * Exports for the older callers: seasonLeaderboard / guildSeasonStanding (the /api/season DTO of the lobby's
 * Season tab and /season) and boardTopGuildIds (the top-10 checks of the guild actions and account merges).
 */
import { sql } from "drizzle-orm";
import {
  SEASON_RULES,
  compareGuilds,
  fmtOrdinal,
  guildWeek,
  seasonPhaseAt,
  seasonScore,
  tieLabel,
  tieStep,
  worldServerName,
  type GuildStanding,
  type TieStep,
} from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { verifiedSql } from "./verified";
import { lockAtOf, weekBounds, weekDateOf, weekNoOf, weekNoOfDate, type SeasonInfo, type SeasonKeys } from "./config";
import { holdersAt, lockOf, type HolderView } from "./holders";
import { adminVoidSql } from "./marks";
import type { BoardDto, BoardPoolDto, BoardRowDto, SeasonGuildRowDto, SeasonMemberDto } from "./types";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

const DAY_MS = 86_400_000;
/** compareGuilds' tie steps, shallow to deep (P-15). */
const TIE_DEPTH: readonly TieStep[] = ["reached_at", "donate", "founded", "guild_id"];
const uuidArray = (ids: readonly string[]) => `{${ids.join(",")}}`;

/** A board read's season: the table's SeasonInfo (older callers may pass less; the rest defaults). */
export type BoardSeason = SeasonKeys & Partial<Omit<SeasonInfo, "id" | "pointsId">>;

function full(s: BoardSeason): SeasonInfo {
  return {
    id: s.id,
    pointsId: s.pointsId,
    name: s.name ?? s.pointsId,
    startsAt: s.startsAt ?? null,
    endsAt: s.endsAt ?? null,
    preseason: s.preseason ?? false,
    rosterLockAt: s.rosterLockAt ?? (s.preseason ? null : lockAtOf(s.startsAt ?? null, s.endsAt ?? null)),
    status: s.status ?? (s.preseason ? "preseason" : "live"),
    rulesVersion: s.rulesVersion ?? "",
    rulesSha256: s.rulesSha256 ?? null,
  };
}

/** One guild week from the journal. */
export interface GuildWeek {
  week: string;
  /** S: counted points of the score holders (compensations included). */
  s: number;
  /** The verified part of S. */
  bonus: number;
  /** Raw points of the original rows (what they would have been). */
  raw: number;
  /** W = guildWeek(S). */
  w: number;
  /** Counted donation (+ trophy) points. */
  donate: number;
  /** Time of the latest row that moved S. */
  lastAt: number | null;
  bySource: Record<string, number>;
  /** Not counted, by reason: zero_reason codes, `rule:<N>` compensations, `held`, `left` (M-4), `joined_after_lock`, `knee`. */
  notCounted: Record<string, number>;
}

/** A guild's standing from the journal. */
export interface GuildCalc {
  guildId: string;
  weeks: Map<string, GuildWeek>;
  score: number;
  donate: number;
  reachedAt: number | null;
}

const bump = (m: Record<string, number>, k: string, v: number) => {
  if (v !== 0) m[k] = (m[k] ?? 0) + v;
};

function weekOf(m: Map<string, GuildWeek>, week: string): GuildWeek {
  let w = m.get(week);
  if (!w) {
    w = { week, s: 0, bonus: 0, raw: 0, w: 0, donate: 0, lastAt: null, bySource: {}, notCounted: {} };
    m.set(week, w);
  }
  return w;
}

/** Holder pairs as the SQL unnests them. */
function pairs(h: HolderView, only: ReadonlySet<string> | null = null): { g: string; u: string } {
  const gs: string[] = [];
  const us: string[] = [];
  for (const [g, users] of h.score) {
    if (only && !only.has(g)) continue;
    for (const u of users) {
      gs.push(g);
      us.push(u);
    }
  }
  return { g: uuidArray(gs), u: uuidArray(us) };
}

/**
 * The latest mark of each marked row. Every read joins it on `coalesce(p.voids_id, p.id)`: a compensating row goes
 * with the row it voids (marks are only ever written on original rows) — while that row is held, both count nowhere;
 * once released, both count. Joined on its own id, a void (or a P-11 / P-12 cut of the week close) of a held row
 * would be subtracted from S while the row itself is not added: the guild would lose the points twice.
 */
const HELD = sql`(select distinct on (point_id) point_id, kind from season_point_marks order by point_id, at desc, id desc)`;

/**
 * The account a journal row (alias `p`) is matched to the score holders by (GS §5.7, M-8): its user_id, or — when an
 * account merge re-pointed it after the season's roster lock — the account the T−21 roster names (lock_user_id,
 * kept by the journal's trigger, migration 037). A merge never moves a frozen score: before the lock the holders
 * follow the merge (membership and history move to the primary), from the lock on the roster does not.
 */
export const HOLDER_KEY = sql`coalesce(p.lock_user_id, p.user_id)`;

/**
 * Every guild's weeks from the journal (module doc). `only` narrows to some guilds. Rows of non-holders with
 * guild_id = g are not counted: written before the roster lock — `left` (M-4: «Points of members who left are not
 * counted», only leaves before the lock), from the lock on — `joined_after_lock` (a member who is not in the T−21
 * roster brings the guild no points, GS §5.5).
 */
export async function guildCalcs(
  q: Q,
  season: SeasonInfo,
  holders: HolderView,
  only: ReadonlySet<string> | null = null,
  opts: { beforeAdmin?: boolean } = {},
): Promise<Map<string, GuildCalc>> {
  const p = pairs(holders, only);
  const one = only ? sql`and p.guild_id = any(${uuidArray([...only])}::uuid[])` : sql``;
  // GS §8.7 «a voided member does not give up the place»: the review's reference board reads the journal before
  // any admin hold or void (the week close's P-11 / P-12 cuts stay — they are the rules, not a sanction).
  const admin = opts.beforeAdmin ? sql`and not ${adminVoidSql("p")}` : sql``;
  const heldExpr = opts.beforeAdmin ? sql`false` : sql`coalesce(held.kind = 'hold', false)`;
  const lockAt = season.preseason || season.rosterLockAt === null ? null : lockOf(season);
  // A compensating row goes with the row it voids (a P-11 cut at the close of a week before the lock stays `left`).
  const late = lockAt === null
    ? sql`false`
    : sql`(h.user_id is null and coalesce((select o.at from season_points o where o.id = p.voids_id), p.at) >= ${new Date(lockAt)})`;
  const r = await q.execute<{
    guild_id: string; week: string; source: string; holder: boolean; held: boolean; comp: boolean; reason: string | null; rule: string | null;
    late: boolean; points: number; raw: number; last_at: Date | string | null;
  }>(sql`
    with h as (select * from unnest(${p.g}::uuid[], ${p.u}::uuid[]) as h(guild_id, user_id)),
    held as ${HELD}
    select p.guild_id::text as guild_id, to_char(p.week, 'YYYY-MM-DD') as week, p.source,
      (h.user_id is not null) as holder, ${heldExpr} as held, (p.voids_id is not null) as comp,
      p.zero_reason as reason, p.rule, ${late} as late,
      coalesce(sum(p.points), 0)::bigint as points,
      coalesce(sum(p.raw_points), 0)::bigint as raw,
      max(p.at) filter (where p.points <> 0) as last_at
    from season_points p
    left join h on h.guild_id = p.guild_id and h.user_id = ${HOLDER_KEY}
    left join held on held.point_id = coalesce(p.voids_id, p.id)
    where p.season_id = ${season.pointsId} and p.guild_id is not null ${one} ${admin}
    group by 1, 2, 3, 4, 5, 6, 7, 8, 9`);
  const out = new Map<string, GuildCalc>();
  for (const x of r.rows) {
    const g = x.guild_id.toLowerCase();
    let c = out.get(g);
    if (!c) {
      c = { guildId: g, weeks: new Map(), score: 0, donate: 0, reachedAt: null };
      out.set(g, c);
    }
    const wk = weekOf(c.weeks, x.week);
    const points = Number(x.points);
    const raw = Number(x.raw);
    if (!x.holder) {
      bump(wk.notCounted, x.late ? "joined_after_lock" : "left", points);
      continue;
    }
    if (x.held) {
      bump(wk.notCounted, "held", points);
      continue;
    }
    wk.s += points;
    if (x.source === "verified_daily") wk.bonus += points;
    if (x.source === "donate" || x.source === "trophy") wk.donate += points;
    bump(wk.bySource, x.source, points);
    if (x.comp) bump(wk.notCounted, `rule:${x.rule ?? "?"}`, -points);
    else {
      wk.raw += raw;
      if (x.reason && raw > points) bump(wk.notCounted, x.reason, raw - points);
    }
    const at = x.last_at ? new Date(x.last_at).getTime() : null;
    if (at !== null && (wk.lastAt === null || at > wk.lastAt)) wk.lastAt = at;
  }
  for (const c of out.values()) {
    for (const wk of c.weeks.values()) {
      wk.s = Math.max(0, wk.s);
      wk.w = guildWeek(wk.s);
      bump(wk.notCounted, "knee", wk.s - wk.w);
      c.donate += wk.donate;
    }
    c.score = seasonScore([...c.weeks.values()].map((w) => w.w));
    c.reachedAt = [...c.weeks.values()].reduce<number | null>((a, w) => (w.lastAt !== null && (a === null || w.lastAt > a) ? w.lastAt : a), null);
  }
  return out;
}

/**
 * P-15 reached_at, exact (for guilds tied on score): the time of the row after which the season score never
 * changed — the guild's holder rows replayed in time order through the knee and the best weeks.
 */
export async function reachedAtOf(q: Q, season: SeasonInfo, holders: HolderView, guildId: string): Promise<number | null> {
  const users = [...(holders.score.get(guildId) ?? [])];
  if (users.length === 0) return null;
  const r = await q.execute<{ week: string; points: number; at: Date | string }>(sql`
    with held as ${HELD}
    select to_char(p.week, 'YYYY-MM-DD') as week, p.points, p.at from season_points p
    left join held on held.point_id = coalesce(p.voids_id, p.id)
    where p.season_id = ${season.pointsId} and p.guild_id = ${guildId}::uuid and ${HOLDER_KEY} = any(${uuidArray(users)}::uuid[])
      and coalesce(held.kind, 'release') <> 'hold' and p.points <> 0
    order by p.at, p.id`);
  const s = new Map<string, number>();
  let score = 0;
  let reached: number | null = null;
  for (const x of r.rows) {
    s.set(x.week, (s.get(x.week) ?? 0) + Number(x.points));
    const next = seasonScore([...s.values()].map((v) => guildWeek(Math.max(0, v))));
    if (next !== score) {
      score = next;
      reached = new Date(x.at).getTime();
    }
  }
  return reached;
}

interface GuildMeta {
  guildId: string;
  tag: string;
  name: string;
  foundedAt: number;
  disbanded: boolean;
  members: number;
  verified: number;
  staff: boolean;
  /** Base level (WP-12 guild_bases; a guild without its row is L1, lib/guild/base.ts). */
  baseLevel: number;
  /** Home server id (WP-7 guilds.home_server_id, lib/world/home-server.ts: `eu1`), null until set. */
  homeServerId: string | null;
}

async function guildMeta(q: Q, season: SeasonKeys, ids: readonly string[]): Promise<Map<string, GuildMeta>> {
  const out = new Map<string, GuildMeta>();
  if (ids.length === 0) return out;
  const r = await q.execute<{ id: string; tag: string; name: string; created_at: Date | string; disbanded: boolean; members: number; verified: number; staff: boolean; base_level: number | null; home_server_id: string | null }>(sql`
    with staff as (select id from users where role = 'admin' union select actor_id from analytics_exclude)
    select g.id::text as id, g.tag, g.name, g.created_at, (g.disbanded_at is not null) as disbanded,
      (select count(*)::int from guild_members m where m.guild_id = g.id) as members,
      (select count(*)::int from guild_members m where m.guild_id = g.id and ${verifiedSql(sql`m.user_id`, season.id)}) as verified,
      exists (select 1 from guild_members m where m.guild_id = g.id and (m.user_id in (select id from staff)
        or exists (select 1 from account_links l where l.linked and ((l.user_lo = m.user_id and l.user_hi in (select id from staff))
          or (l.user_hi = m.user_id and l.user_lo in (select id from staff)))))) as staff,
      (select b.level from guild_bases b where b.guild_id = g.id) as base_level, g.home_server_id
    from guilds g where g.id = any(${uuidArray(ids)}::uuid[])`);
  for (const x of r.rows) {
    out.set(x.id.toLowerCase(), {
      guildId: x.id.toLowerCase(),
      tag: x.tag,
      name: x.name,
      foundedAt: new Date(x.created_at).getTime(),
      disbanded: Boolean(x.disbanded),
      members: Number(x.members),
      verified: Number(x.verified),
      staff: Boolean(x.staff),
      baseLevel: x.base_level === null || x.base_level === undefined ? 1 : Number(x.base_level),
      homeServerId: x.home_server_id ? x.home_server_id : null,
    });
  }
  return out;
}

export type BoardScope = "season" | "week";

/** One ranked guild of a board read. */
export interface RankedGuild {
  pos: number;
  calc: GuildCalc;
  meta: GuildMeta;
  standing: GuildStanding;
  tie: TieStep | null;
  /** The scope's week (week scope) or the current week (season scope). */
  week: GuildWeek | null;
}

/**
 * The season state of GS §6.5 at `at`: the rules book's seasonPhaseAt over the row's dates — the preseason (open end)
 * and a season before its start run `live`; the schedule's `final` stays `provisional` until the admin's Final
 * (status `final`).
 */
export function seasonState(season: Pick<SeasonInfo, "startsAt" | "endsAt" | "preseason" | "status">, at: number): "live" | "closing" | "review" | "provisional" | "final" {
  if (season.status === "final") return "final";
  if (season.preseason || season.endsAt === null) return "live";
  const phase = seasonPhaseAt(season.startsAt ?? season.endsAt, at, season.endsAt);
  return phase === "upcoming" ? "live" : phase === "final" ? "provisional" : phase;
}

/**
 * The board of `season` at `at`, ranked (P-15): scope `season` by the season score, `week` by W of the week
 * (`weekDate`, default the week of `at`). Guilds with nothing counted in the scope are left out.
 */
export async function rankBoard(
  q: Q,
  seasonIn: BoardSeason,
  opts: { at: number; scope?: BoardScope; weekDate?: string; holders?: HolderView } = { at: Date.now() },
): Promise<{ season: SeasonInfo; holders: HolderView; ranked: RankedGuild[]; weekDate: string }> {
  const season = full(seasonIn);
  const scope = opts.scope ?? "season";
  const holders = opts.holders ?? (await holdersAt(q, season, opts.at));
  const calcs = await guildCalcs(q, season, holders);
  const weekDate = opts.weekDate ?? weekDateOf(season, opts.at);
  const meta = await guildMeta(q, season, [...calcs.keys()]);
  const items: Array<{ calc: GuildCalc; meta: GuildMeta; standing: GuildStanding; week: GuildWeek | null }> = [];
  for (const c of calcs.values()) {
    const m = meta.get(c.guildId);
    if (!m) continue;
    const wk = c.weeks.get(weekDate) ?? null;
    const score = scope === "season" ? c.score : (wk?.w ?? 0);
    if (score <= 0) continue;
    items.push({
      calc: c,
      meta: m,
      week: wk,
      standing: {
        guildId: c.guildId,
        score,
        reachedAt: scope === "season" ? c.reachedAt : (wk?.lastAt ?? null),
        donatePoints: scope === "season" ? c.donate : (wk?.donate ?? 0),
        foundedAt: m.foundedAt,
      },
    });
  }
  // Exact reached_at only where it decides (equal scores, season scope).
  if (scope === "season") {
    const byScore = new Map<number, typeof items>();
    for (const it of items) byScore.set(it.standing.score, [...(byScore.get(it.standing.score) ?? []), it]);
    for (const group of byScore.values()) {
      if (group.length < 2) continue;
      for (const it of group) it.standing.reachedAt = await reachedAtOf(q, season, holders, it.calc.guildId);
    }
  }
  items.sort((a, b) => compareGuilds(a.standing, b.standing));
  // The tie hint names the deepest step that placed the guild among its equal-score neighbours.
  const depth = (t: TieStep | null) => (t === null ? -1 : TIE_DEPTH.indexOf(t));
  const ranked = items.map((it, k) => {
    const prev = items[k - 1];
    const next = items[k + 1];
    const a = prev ? tieStep(prev.standing, it.standing) : null;
    const b = next ? tieStep(it.standing, next.standing) : null;
    const tie = depth(a) >= depth(b) ? a : b;
    return { pos: k + 1, ...it, tie };
  });
  return { season, holders, ranked, weekDate };
}

/** The board's first `n` guild ids (lower-case) at `at`: the top-10 checks (guild actions, account merges). */
export async function boardTopGuildIds(q: Q, season: BoardSeason, n: number, at: number = Date.now()): Promise<string[]> {
  const b = await rankBoard(q, season, { at });
  return b.ranked.slice(0, Math.max(0, n)).map((r) => r.calc.guildId);
}

/** Prize column of the board (GS §6.1): `1st` / `2nd` / `3rd` / `4–10`, or why not. */
export function prizeStatusLabel(i: { prizeRank: number | null; staff: boolean; disbanded: boolean; removedRule: string | null; recipients: number | null }): string | null {
  if (i.removedRule) return `Removed: rule ${i.removedRule}`;
  if (i.disbanded) return "Disbanded";
  if (i.staff) return "Staff guild — no prize";
  if (i.prizeRank === null || i.prizeRank > SEASON_RULES.TOP_PLACES) return null;
  if (i.recipients === 0) return "No prize recipients";
  const [from, to] = SEASON_RULES.PRIZE.COSMETIC_PLACES;
  return i.prizeRank < from ? fmtOrdinal(i.prizeRank) : `${from}–${to}`;
}

/** Guilds removed at the review (season_results, `Removed: rule N`): guild id → rule. */
async function removedRules(q: Q, season: SeasonKeys): Promise<Map<string, string>> {
  const removed = await q.execute<{ guild_id: string; rule: string | null }>(sql`
    select guild_id::text as guild_id, rule from season_results where season_id = ${season.pointsId} and status = 'removed'`);
  return new Map(removed.rows.map((x) => [x.guild_id.toLowerCase(), x.rule ?? "?"] as const));
}

/**
 * Prize places (GS §7.2) of a ranked board: guild id → place 1, 2, … in board order, skipping staff, disbanded
 * and removed guilds; none in the preseason. `removed` — removedRules, if the caller has it.
 */
export async function prizePlaces(q: Q, season: SeasonInfo, ranked: readonly RankedGuild[], removed?: Map<string, string>): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (season.preseason) return out;
  const rm = removed ?? (await removedRules(q, season));
  let n = 0;
  for (const r of ranked) if (!r.meta.staff && !r.meta.disbanded && !rm.has(r.calc.guildId)) out.set(r.calc.guildId, ++n);
  return out;
}

/** The guilds of the SPOILS / NFT places (1…PRIZE.POOL_BPS.length): the only ones whose holders block by Z-7. */
export function nftPlaceGuilds(places: ReadonlyMap<string, number>): string[] {
  return [...places].filter(([, p]) => p <= SEASON_RULES.PRIZE.POOL_BPS.length).map(([g]) => g);
}

/**
 * The public board DTO (GS §6.8). `eligible` — prize-eligible members per guild (claims.ts), computed by the
 * caller for the rows it shows (null where not computed); it gets the prize places too (Z-7 blocking). `limit`
 * rows from the top, plus the rows of `include` guilds below it (GS §6.1: the player's own row at the bottom).
 * `board` — the same rankBoard read if the caller has it; `honor: false` skips last week's honour read.
 * `week: "prev"` in the season's first week has no week to show: `weekNo` 0 and no rows (`No guild scored last week.`),
 * never week 1's live rows under the `Last week` tab.
 */
export async function boardDto(
  q: Q,
  seasonIn: BoardSeason,
  opts: {
    at: number;
    scope: BoardScope;
    week: "current" | "prev";
    limit?: number;
    include?: readonly string[];
    honor?: boolean;
    board?: Awaited<ReturnType<typeof rankBoard>>;
    /**
     * The season board (scope `season`) at `at`, for a week scope's prize column: prizes are decided by the season
     * board only (GS §6.1, §7.2), so `This week` / `Last week` print each guild's season place, never its place in
     * the week. Read here when not given; ignored on the season scope (`board` is the season board there).
     */
    seasonBoard?: Awaited<ReturnType<typeof rankBoard>>;
    eligible?: (guildIds: string[], b: Awaited<ReturnType<typeof rankBoard>>, places: Map<string, number>) => Promise<Map<string, number>>;
    /** The header's live prize pool (views.ts reads it; the board itself never touches the chain). */
    pool?: BoardPoolDto | null;
  },
): Promise<BoardDto> {
  const season = full(seasonIn);
  const curNo = weekNoOf(season, opts.at);
  const weekNo = opts.scope === "week" && opts.week === "prev" ? curNo - 1 : curNo;
  const head = {
    season: { id: season.pointsId, name: season.name, startsAt: season.startsAt, endsAt: season.endsAt, preseason: season.preseason },
    rulesVersion: season.rulesVersion,
    scope: opts.scope,
    state: seasonState(season, opts.at),
    rosterLocked: !season.preseason && season.rosterLockAt !== null && opts.at >= season.rosterLockAt,
    pool: opts.pool ?? null,
    updatedAt: opts.at,
  };
  // Week 1 has no last week (module doc above): an empty tab, not the current week relabelled.
  if (weekNo < 1) return { ...head, honor: [], weekNo: 0, weekStart: weekBounds(season, 1).start, weekClosed: false, rows: [] };
  const weekStart = weekBounds(season, weekNo).start;
  const weekDate = weekDateOf(season, weekStart);
  const b = opts.board && opts.board.weekDate === weekDate ? opts.board : await rankBoard(q, season, { at: opts.at, scope: opts.scope, weekDate });
  const limit = Math.max(0, opts.limit ?? SEASON_RULES.BOARD.TOP);
  const include = new Set((opts.include ?? []).map((g) => g.toLowerCase()));
  const shown = [...b.ranked.slice(0, limit), ...b.ranked.slice(limit).filter((r) => include.has(r.calc.guildId))];
  const removedRule = await removedRules(q, season);
  // The prize column is the season's (GS §7.2): on a week tab the places come from the season board, not the week's
  // order — the week's leader is not `1st` unless it leads the season (and Z-7 blocks by the season's NFT places).
  const seasonRanked =
    opts.scope === "season" ? b.ranked : (opts.seasonBoard ?? (await rankBoard(q, season, { at: opts.at, scope: "season", holders: b.holders }))).ranked;
  const places = await prizePlaces(q, season, seasonRanked, removedRule);
  // GS §2.8: PvP stays provisional until its week is closed (P-12 cuts at the close; the digest row is the mark).
  const closedRows = await q.execute<{ week: string }>(sql`
    select to_char(week, 'YYYY-MM-DD') as week from season_week_digests where season_id = ${season.pointsId}`);
  const closedWeeks = new Set(closedRows.rows.map((x) => x.week));
  const eligible = opts.eligible ? await opts.eligible(shown.map((r) => r.calc.guildId), b, places) : new Map<string, number>();
  // The trend arrow against yesterday's snapshot: the season place, or — on the This week tab — the place on the same
  // week's board (a snapshot of an earlier week compares nothing); the closed week (`prev`) has no daily movement.
  const yesterday = new Date(Math.floor(opts.at / DAY_MS) * DAY_MS - DAY_MS).toISOString().slice(0, 10);
  const prev =
    opts.scope === "season"
      ? await q.execute<{ guild_id: string; pos: number }>(sql`
          select guild_id::text as guild_id, pos from season_board_daily where season_id = ${season.pointsId} and day = ${yesterday}::date`)
      : opts.week === "current"
        ? await q.execute<{ guild_id: string; pos: number }>(sql`
            select guild_id::text as guild_id, week_pos as pos from season_board_daily
            where season_id = ${season.pointsId} and day = ${yesterday}::date and week = ${weekDate}::date and week_pos is not null`)
        : { rows: [] as Array<{ guild_id: string; pos: number }> };
  const prevPos = new Map(prev.rows.map((x) => [x.guild_id.toLowerCase(), Number(x.pos)] as const));
  const contributors = await topContributors(q, season, b.holders, new Map(b.ranked.map((r) => [r.calc.guildId, r.calc] as const)), shown.map((r) => r.calc.guildId), {
    week: opts.scope === "week" ? weekDate : null,
  });
  const rows: BoardRowDto[] = shown.map((r) => {
    const g = r.calc.guildId;
    const rule = removedRule.get(g) ?? null;
    const rank = places.get(g) ?? null;
    const wk = r.week;
    const seasonNot: Record<string, number> = {};
    const seasonBy: Record<string, number> = {};
    let rawS = 0;
    let pvpOpen = 0;
    for (const w of r.calc.weeks.values()) {
      for (const [k, v] of Object.entries(w.notCounted)) bump(seasonNot, k, v);
      for (const [k, v] of Object.entries(w.bySource)) bump(seasonBy, k, v);
      rawS += w.s;
      if (!closedWeeks.has(w.week)) pvpOpen += w.bySource.pvp ?? 0;
    }
    if (opts.scope === "season") {
      const counted = r.calc.score;
      const weeksSum = [...r.calc.weeks.values()].reduce((n, w) => n + w.w, 0);
      bump(seasonNot, "best_weeks", weeksSum - counted);
    }
    const eligibleN = eligible.get(g);
    return {
      pos: r.pos,
      guildId: g,
      tag: r.meta.tag,
      // B-7: the tag's colour and frame — views.ts fills it with one guildLooks read for the page.
      look: null,
      name: r.meta.name,
      disbanded: r.meta.disbanded,
      staff: r.meta.staff,
      baseLevel: r.meta.baseLevel,
      members: r.meta.members,
      verified: r.meta.verified,
      // GS §6.1 `Home EU-1`: WP-7's home server by its display name (worldServerName), none until the guild has one.
      homeServer: r.meta.homeServerId ? worldServerName(r.meta.homeServerId) : null,
      prizeEligible: eligibleN ?? null,
      prizeRank: rank !== null && rank <= SEASON_RULES.TOP_PLACES ? rank : null,
      prizeStatus: season.preseason
        ? null
        : prizeStatusLabel({ prizeRank: rank, staff: r.meta.staff, disbanded: r.meta.disbanded, removedRule: rule, recipients: eligibleN ?? null }),
      counted: opts.scope === "season" ? r.calc.score : (wk?.w ?? 0),
      raw: opts.scope === "season" ? rawS : (wk?.s ?? 0),
      w: wk?.w ?? 0,
      s: wk?.s ?? 0,
      bySource: opts.scope === "season" ? seasonBy : { ...(wk?.bySource ?? {}) },
      pvpProvisional: Math.max(0, opts.scope === "season" ? pvpOpen : closedWeeks.has(weekDate) ? 0 : (wk?.bySource.pvp ?? 0)),
      notCounted: opts.scope === "season" ? seasonNot : { ...(wk?.notCounted ?? {}) },
      trend: prevPos.has(g) ? prevPos.get(g)! - r.pos : null,
      tie: r.tie,
      tieLabel: r.tie ? tieLabel(r.tie) : null,
      topContributors: contributors.get(g) ?? [],
    };
  });
  // Honour of the week (GS §6.1): the top HONOR_PLACES of last week wear `Week N · #k` for HONOR_DAYS (no SPOILS).
  const honor: BoardDto["honor"] = [];
  if (curNo > 1 && opts.honor !== false) {
    const prevNo = curNo - 1;
    const prevEnd = weekBounds(season, prevNo).end;
    if (opts.at < prevEnd + SEASON_RULES.BOARD.HONOR_DAYS * DAY_MS) {
      const last = await rankBoard(q, season, { at: opts.at, scope: "week", weekDate: weekDateOf(season, weekBounds(season, prevNo).start), holders: b.holders });
      for (const r of last.ranked.slice(0, SEASON_RULES.BOARD.HONOR_PLACES)) {
        honor.push({ guildId: r.calc.guildId, tag: r.meta.tag, place: r.pos, weekNo: prevNo, label: `Week ${prevNo} · #${r.pos}` });
      }
    }
  }
  return { ...head, honor, weekNo, weekStart, weekClosed: closedWeeks.has(weekDate), rows };
}

/**
 * GS §6.1: each guild's top `n` contributors, public (the full list is for members — guildSeasonStanding): the score
 * holders' counted rows (held out) by week, each week's c × W / S rounded down as in guildSeasonStanding, summed; only
 * positive, by points ↓ then nickname. `calcs` — the board's GuildCalc of these guilds (their S and W); `week` — only
 * that week (the week tabs), else the season.
 */
export async function topContributors(
  q: Q,
  season: SeasonInfo,
  holders: HolderView,
  calcs: ReadonlyMap<string, GuildCalc>,
  guildIds: readonly string[],
  opts: { week?: string | null; n?: number } = {},
): Promise<Map<string, Array<{ nickname: string; points: number }>>> {
  const n = opts.n ?? SEASON_RULES.BOARD.TOP_CONTRIBUTORS_PUBLIC;
  const oneWeek = opts.week ? sql`and p.week = ${opts.week}::date` : sql``;
  const out = new Map<string, Array<{ nickname: string; points: number }>>();
  const ids = [...new Set(guildIds.map((g) => g.toLowerCase()))].filter((g) => calcs.has(g));
  if (ids.length === 0 || n <= 0) return out;
  const p = pairs(holders, new Set(ids));
  const r = await q.execute<{ guild_id: string; user_id: string; week: string; c: number }>(sql`
    with h as (select * from unnest(${p.g}::uuid[], ${p.u}::uuid[]) as h(guild_id, user_id)),
    held as ${HELD}
    select p.guild_id::text as guild_id, ${HOLDER_KEY}::text as user_id, to_char(p.week, 'YYYY-MM-DD') as week, sum(p.points)::bigint as c
    from season_points p
    join h on h.guild_id = p.guild_id and h.user_id = ${HOLDER_KEY}
    left join held on held.point_id = coalesce(p.voids_id, p.id)
    where p.season_id = ${season.pointsId} and p.guild_id = any(${uuidArray(ids)}::uuid[]) and coalesce(held.kind, 'release') <> 'hold' ${oneWeek}
    group by 1, 2, 3`);
  const per = new Map<string, Map<string, number>>();
  for (const x of r.rows) {
    const g = x.guild_id.toLowerCase();
    const u = x.user_id.toLowerCase();
    const w = calcs.get(g)?.weeks.get(x.week);
    const c = Number(x.c);
    const v = w && w.s > 0 && w.w < w.s ? Math.floor((c * w.w) / w.s) : c;
    const m = per.get(g) ?? new Map<string, number>();
    m.set(u, (m.get(u) ?? 0) + v);
    per.set(g, m);
  }
  const users = [...new Set([...per.values()].flatMap((m) => [...m.keys()]))];
  const nick = new Map<string, string>();
  if (users.length > 0) {
    const nr = await q.execute<{ id: string; nickname: string }>(sql`select id::text as id, nickname from users where id = any(${uuidArray(users)}::uuid[])`);
    for (const x of nr.rows) nick.set(x.id.toLowerCase(), x.nickname);
  }
  for (const [g, m] of per) {
    const list = [...m]
      .filter(([, v]) => v > 0)
      .map(([u, v]) => ({ nickname: nick.get(u) ?? "", points: v }))
      .sort((a, b) => b.points - a.points || (a.nickname < b.nickname ? -1 : a.nickname > b.nickname ? 1 : 0))
      .slice(0, n);
    out.set(g, list);
  }
  return out;
}

/** One guild of the review's reference top (reviewWeekTop). */
export interface ReviewTopGuild {
  guildId: string;
  tag: string;
  pos: number;
  /** S and W of the week before any admin hold or void (P-11 / P-12 cuts applied). */
  s: number;
  w: number;
  /** Counted points by source (the score mix of GS §7.4 p. 4). */
  bySource: Record<string, number>;
}

/**
 * GS §7.4 p. 4 and §8.7 «a voided member does not give up the place»: the week's top `n` (SEASON_RULES.REVIEW_MEDIAN_TOP)
 * whose median score mix the review compares a guild with — ranked (compareGuilds over the week's W) from the journal
 * before any admin hold or void, so voiding or holding a guild neither drops it from the reference set nor lets another
 * guild in. The week close's P-11 / P-12 cuts stay (they are the rules). WP-16's review reads it for every week of the
 * season (`pre.calcs` — the before-admin calcs it already read, so the journal is read once, not once per week).
 */
export async function reviewWeekTop(
  q: Q,
  seasonIn: BoardSeason,
  weekDate: string,
  at: number,
  n: number = SEASON_RULES.REVIEW_MEDIAN_TOP,
  pre?: { calcs: ReadonlyMap<string, GuildCalc> },
): Promise<ReviewTopGuild[]> {
  const season = full(seasonIn);
  const calcs = pre?.calcs ?? (await guildCalcs(q, season, await holdersAt(q, season, at), null, { beforeAdmin: true }));
  const meta = await guildMeta(q, season, [...calcs.keys()]);
  const items: Array<{ c: GuildCalc; m: GuildMeta; wk: GuildWeek; standing: GuildStanding }> = [];
  for (const c of calcs.values()) {
    const wk = c.weeks.get(weekDate);
    const m = meta.get(c.guildId);
    if (!wk || !m || wk.w <= 0) continue;
    items.push({ c, m, wk, standing: { guildId: c.guildId, score: wk.w, reachedAt: wk.lastAt, donatePoints: wk.donate, foundedAt: m.foundedAt } });
  }
  items.sort((a, b) => compareGuilds(a.standing, b.standing));
  return items.slice(0, Math.max(0, n)).map((x, k) => ({ guildId: x.c.guildId, tag: x.m.tag, pos: k + 1, s: x.wk.s, w: x.wk.w, bySource: { ...x.wk.bySource } }));
}

// ---------------------------------------------------------------------------- the /api/season DTO (lobby, /season)

/**
 * The top of the board (legacy DTO) and the caller's guild row. `board` — a season-scope rankBoard read the caller
 * already has (the lobby's polls pass the memoized one, views.ts sharedSeasonBoard).
 */
export async function seasonLeaderboard(
  q: Q,
  season: BoardSeason,
  me: string | null,
  limit: number = SEASON_RULES.BOARD.TOP,
  at: number = Date.now(),
  board?: Awaited<ReturnType<typeof rankBoard>>,
): Promise<{ rows: SeasonGuildRowDto[]; mine: SeasonGuildRowDto | null }> {
  const b = board ?? (await rankBoard(q, season, { at }));
  const toRow = (r: RankedGuild): SeasonGuildRowDto => ({
    rank: r.pos,
    tag: r.meta.tag,
    name: r.meta.name,
    points: r.calc.score,
    members: r.meta.members,
    verified: r.meta.verified,
    tie: r.tie,
    tieLabel: r.tie ? tieLabel(r.tie) : null,
  });
  const live = b.ranked.filter((r) => !r.meta.disbanded);
  const rows = live.slice(0, limit).map(toRow);
  let mine: SeasonGuildRowDto | null = null;
  if (me) {
    const g = await q.execute<{ guild_id: string; tag: string; name: string; members: number; verified: number }>(sql`
      select g.id::text as guild_id, g.tag, g.name,
        (select count(*)::int from guild_members m where m.guild_id = g.id) as members,
        (select count(*)::int from guild_members m where m.guild_id = g.id and ${verifiedSql(sql`m.user_id`, season.id)}) as verified
      from guild_members gm join guilds g on g.id = gm.guild_id and g.disbanded_at is null where gm.user_id = ${me}::uuid`);
    const x = g.rows[0];
    if (x) {
      const r = live.find((y) => y.calc.guildId === x.guild_id.toLowerCase());
      mine = r ? toRow(r) : { rank: null, tag: x.tag, name: x.name, points: 0, members: Number(x.members), verified: Number(x.verified), tie: null, tieLabel: null };
    }
  }
  return { rows, mine };
}

/**
 * A guild's standing for its members (legacy DTO): the season score, this week's raid points, the verified
 * bonus and W, each member's contribution — their share of each counted week, Σ c × W / S (rounded down; GS
 * «Вклад участника» without the Z-1 pass filter of the prize split). Former members whose rows still count
 * (kicked, or after the roster lock) are listed too. `given.holders` — the score holders if the caller has them.
 */
export async function guildSeasonStanding(
  q: Q,
  seasonIn: BoardSeason,
  guildId: string,
  me: string,
  now: number,
  given?: { holders?: HolderView },
): Promise<{ points: number; weekPoints: number; weekBonus: number; weekCounted: number; weekStart: number; weekEnd: number; members: SeasonMemberDto[]; mine: number }> {
  const season = full(seasonIn);
  const g = guildId.toLowerCase();
  const holders = given?.holders ?? (await holdersAt(q, season, now));
  const calc = (await guildCalcs(q, season, holders, new Set([g]))).get(g) ?? null;
  const weekDate = weekDateOf(season, now);
  const wk = calc?.weeks.get(weekDate) ?? null;
  const holderIds = [...(holders.score.get(g) ?? [])];
  const m = await q.execute<{ user_id: string; nickname: string; week: string | null; c: number | null; verified: boolean; member: boolean }>(sql`
    with people as (
      select user_id from guild_members where guild_id = ${g}::uuid
      union select unnest(${uuidArray(holderIds)}::uuid[])
    ), held as ${HELD}, mine as (
      select ${HOLDER_KEY} as user_id, to_char(p.week, 'YYYY-MM-DD') as week, sum(p.points)::bigint as c from season_points p
      left join held on held.point_id = coalesce(p.voids_id, p.id)
      where p.season_id = ${season.pointsId} and p.guild_id = ${g}::uuid and coalesce(held.kind, 'release') <> 'hold'
        and ${HOLDER_KEY} = any(${uuidArray(holderIds)}::uuid[])
      group by 1, 2
    )
    select u.id::text as user_id, u.nickname, mine.week, mine.c, ${verifiedSql(sql`u.id`, season.id)} as verified,
      exists (select 1 from guild_members gm where gm.user_id = u.id and gm.guild_id = ${g}::uuid) as member
    from people p join users u on u.id = p.user_id left join mine on mine.user_id = p.user_id`);
  const per = new Map<string, { nickname: string; points: number; verified: boolean; member: boolean }>();
  for (const x of m.rows) {
    const u = x.user_id.toLowerCase();
    const cur = per.get(u) ?? { nickname: x.nickname, points: 0, verified: Boolean(x.verified), member: Boolean(x.member) };
    if (x.week && x.c !== null) {
      const w = calc?.weeks.get(x.week);
      const c = Number(x.c);
      cur.points += w && w.s > 0 && w.w < w.s ? Math.floor((c * w.w) / w.s) : c;
    }
    per.set(u, cur);
  }
  const self = me.toLowerCase();
  const members: SeasonMemberDto[] = [...per.entries()]
    .map(([u, v]) => ({ nickname: v.nickname, points: v.points, verified: v.verified, member: v.member, you: u === self }))
    .sort((a, b) => b.points - a.points || (a.nickname < b.nickname ? -1 : a.nickname > b.nickname ? 1 : 0));
  const bounds = weekBounds(season, weekNoOfDate(season, weekDate));
  return {
    points: calc?.score ?? 0,
    weekPoints: wk ? wk.s - wk.bonus : 0,
    weekBonus: wk?.bonus ?? 0,
    weekCounted: wk?.w ?? 0,
    weekStart: bounds.start,
    weekEnd: bounds.end,
    members,
    mine: members.find((x) => x.you)?.points ?? 0,
  };
}
